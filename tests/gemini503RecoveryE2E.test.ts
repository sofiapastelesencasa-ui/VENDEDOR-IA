import assert from 'node:assert/strict';
import type {
  AISalesTurnInput,
  ConversationRecord,
  CustomerRecord,
  MessageRecord,
  PlatformSettings,
  ProductSheet,
} from '../shared/types.ts';
import {
  extractRetryAfterMsFromError,
  getBackgroundRecoveryDelayMs,
  MAX_PENDING_STALL_AGE_MS,
  STALE_PROCESSING_LOCK_MS,
} from '../server/ai/geminiRecovery.ts';
import {
  clearGeminiModelVerificationCache,
  isModelCompatibleForSalesChat,
  resolveModelCandidateChain,
} from '../server/ai/modelResolver.ts';
import {
  createMemoryRecoveryStorage,
  createRecoveryStore,
} from '../server/ai/recoveryStore.ts';
import { generateValidatedSalesReply, type GeminiRuntimeHooks } from '../server/ai/salesEngine.ts';
import {
  enqueueSilentRecoveryForAiFailure,
  executeSingleRecoveryForConversation,
  logTransientRecoveredTurnIfNeeded,
  processDueAiRecoveryJobs,
  triggerAdminRecoveryNow,
  type RecoveryExecutionDeps,
} from '../server/ai/silentRecoveryCoordinator.ts';
import { persistSimulatorAiReply } from '../server/ai/simulatorReplyPersistence.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';
import { dispatchAndPersistWhatsAppReply } from '../server/whatsapp/replyDispatcher.ts';

const PRODUCT: ProductSheet = {
  id: 'prod-e2e-1',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para emprender preparando postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Ideal para generar ingresos desde casa'],
  features: ['Más de 40 clases en video', 'Acceso inmediato y de por vida'],
  courseContent: 'Más de 40 clases paso a paso + clase semanal por Zoom.',
  modules: ['Módulo 1: Bases y cremas', 'Módulo 2: Postres fríos'],
  bonuses: ['Recetario de coberturas'],
  guarantee: 'Garantía de satisfacción de 7 días',
  targetAudience: 'Emprendedores principiantes',
  faq: ['Acceso de por vida'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Precio especial por lanzamiento',
  affiliateLink: 'https://pay.hotmart.com/TESTE2E',
  extraInfo: '',
};

const SETTINGS: PlatformSettings = {
  activeProductId: PRODUCT.id,
  debounceSeconds: 6,
  introDelayMinutes: 5,
  followup1Hours: 3,
  followup2Hours: 20,
  maxFollowups: 2,
  quietHoursStart: '21:00',
  quietHoursEnd: '08:00',
  quietHoursTimezone: 'America/Lima',
  primaryGeminiModel: 'gemini-3.1-flash-lite',
  fallbackGeminiModel: '',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: '¡Hola! ¿Cuál es tu nombre y ciudad?',
  autoReplyNonTextMessage: 'Por ahora solo leo mensajes de texto.',
  sellerName: 'María',
  styleGuide: '',
  priceFlow: 'ask_first',
};

function makeHttpError(
  status: number,
  message: string,
  extra?: { headers?: Record<string, string>; details?: unknown[] },
) {
  const err = new Error(message) as Error & {
    status?: number;
    headers?: Record<string, string>;
    details?: unknown[];
  };
  err.status = status;
  if (extra?.headers) err.headers = extra.headers;
  if (extra?.details) err.details = extra.details;
  return err;
}

function makeValidJson(text: string) {
  return JSON.stringify({
    replyText: text,
    isThreePartPresentation: false,
    presentationMessage1: '',
    presentationMessage2: '',
    presentationMessage3: '',
    suggestedStatus: 'interesado',
    optOutDetected: false,
    linkIncluded: false,
    linkUrl: '',
    needsHumanReview: false,
    extractedCustomerName: '',
    extractedCustomerCity: '',
    extractedCustomerCountryCode: '',
    cityCountryAmbiguous: false,
    selectedMediaIds: [],
    reasoning: 'Respuesta comercial válida.',
  });
}

function makeFakeProvider(): {
  provider: WhatsAppProvider;
  sent: Array<{ to: string; text: string }>;
} {
  const sent: Array<{ to: string; text: string }> = [];
  const provider: WhatsAppProvider = {
    providerName: 'fake-wa-e2e',
    isConfigured: () => true,
    getMissingCredentials: () => [],
    verifyWebhookSignature: () => ({ valid: true }),
    sendTextMessage: async (to, text) => {
      sent.push({ to, text });
      return { sent: true, messageId: `wamid.${sent.length}` };
    },
    sendImageMessage: async () => ({ sent: true, messageId: 'wamid.img' }),
    sendCtaUrlMessage: async () => ({ sent: true, messageId: 'wamid.cta' }),
  };
  return { provider, sent };
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name}`);
      throw err;
    }
  }

  // Test 1: Error 503 + Retry-After + recuperación en modelo principal
  await test('Test 1: Error 503 con Retry-After, backoff inteligente y recuperación en modelo principal', async () => {
    clearGeminiModelVerificationCache();
    const sleeps: number[] = [];
    const modelsCalled: string[] = [];

    assert.equal(
      extractRetryAfterMsFromError(
        makeHttpError(503, '503 UNAVAILABLE', {
          details: [{ retryDelay: '3s' }],
        }),
      ),
      3000,
    );
    assert.equal(
      extractRetryAfterMsFromError(
        makeHttpError(429, '429', {
          details: [{ retryDelay: { seconds: 2, nanos: 500_000_000 } }],
        }),
      ),
      2500,
    );
    assert.equal(getBackgroundRecoveryDelayMs(0, 45_000, () => 0), 45_000);
    assert.equal(getBackgroundRecoveryDelayMs(0, 180_000, () => 0), 60_000);

    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async (args: { model: string }) => {
            modelsCalled.push(args.model);
            if (modelsCalled.length === 1) {
              throw makeHttpError(503, '503 UNAVAILABLE', { headers: { 'Retry-After': '2' } });
            }
            if (modelsCalled.length === 2) {
              throw makeHttpError(503, '503 UNAVAILABLE');
            }
            return {
              text: makeValidJson(
                '¡Claro! Con el curso de postres en vaso aprendes paso a paso desde cero. 😊',
              ),
            } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      {
        product: PRODUCT,
        productPrices: [],
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola' }],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Sirve para principiantes?'],
        primaryModel: 'gemini-3.1-flash-lite',
        fallbackModel: 'gemini-4-hydrogen',
      },
      hooks,
    );

    assert.equal(res.aiUnavailable, false);
    assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
    assert.equal(res.fallbackTriggered, false);
    assert.deepEqual(res.attemptedModels, ['gemini-3.1-flash-lite']);
    assert.deepEqual(modelsCalled, [
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
    assert.deepEqual(sleeps, [2000, 2000]);

    const store = createRecoveryStore(createMemoryRecoveryStorage());
    await logTransientRecoveredTurnIfNeeded({
      store,
      conv: {
        id: 'conv-t1',
        customerId: 'cust-t1',
        phone: '51999999999',
        customerName: 'Ana',
        customerCity: 'Lima',
        customerCountry: 'PE',
        productId: PRODUCT.id,
        commercialStatus: 'interesado',
        aiActive: true,
        optOut: false,
        linkSent: false,
        welcomeSent: true,
        waitNoticeSent: false,
        priceFlow: 'ask_first',
        needsHuman: false,
        humanReason: '',
        lastMessagePreview: '¿Sirve para principiantes?',
        isSimulator: false,
        updatedAt: new Date().toISOString(),
      },
      source: 'whatsapp',
      aiResult: res,
      pendingMessagePreview: '¿Sirve para principiantes?',
      inboundMessageIds: ['msg-t1'],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
    });

    const alerts = await store.listErrorAlerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recoveryStatus, 'recovered');
    assert.equal(alerts[0].modelUsed, 'gemini-3.1-flash-lite');
    assert.equal(alerts[0].hasPendingMessage, false);
    assert.equal(alerts[0].errorCode, 503);
    assert.equal(alerts[0].retryCount, 2);
    assert.equal(alerts[0].totalAttempts, 3);
  });

  // Test 2: Bloqueo de modelos alternativos (exclusivamente gemini-3.1-flash-lite) y sin sustitución silenciosa
  await test('Test 2: Bloquea cambios automáticos a otros modelos y usa exclusivamente gemini-3.1-flash-lite', async () => {
    clearGeminiModelVerificationCache();

    assert.equal(isModelCompatibleForSalesChat('gemini-1.5-flash').compatible, false);
    assert.equal(isModelCompatibleForSalesChat('gemini-2.0-flash').compatible, false);
    assert.equal(isModelCompatibleForSalesChat('gemini-embedding-001').compatible, false);
    assert.equal(isModelCompatibleForSalesChat('gemini-3.1-flash-lite').compatible, true);
    assert.equal(isModelCompatibleForSalesChat('gemini-4-hydrogen').compatible, true);

    const chainCheck = await resolveModelCandidateChain({
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-invented-99',
      envFallbackModels: 'gemini-1.5-pro,gemini-embedding-001,gemini-4-hydrogen',
      skipModelListCache: true,
      ai: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
              { name: 'models/gemini-1.5-pro', supportedActions: ['generateContent'] },
              { name: 'models/gemini-embedding-001', supportedActions: ['embedContent'] },
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
        },
      } as never,
    });
    assert.equal(chainCheck.apiCheckOk, true);
    assert.deepEqual(chainCheck.candidates, ['gemini-3.1-flash-lite']);
    assert.ok(chainCheck.skippedModels.some((s) => s.model === 'gemini-4-hydrogen'));

    // Si gemini-3.1-flash-lite no está disponible, falla informando el problema sin sustituirlo por gemini-4-hydrogen
    const missingClientHooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      onErrorLogged: () => undefined,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [{ name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] }],
          }),
          generateContent: async () => {
            throw new Error('No debe intentar generar con gemini-4-hydrogen');
          },
        } as never,
      },
    };
    const unavailableRes = await generateValidatedSalesReply(
      {
        product: PRODUCT,
        productPrices: [],
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola' }],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cuándo recibo el acceso?'],
        primaryModel: 'gemini-3.1-flash-lite',
        fallbackModel: 'gemini-4-hydrogen',
      },
      missingClientHooks,
    );
    assert.equal(unavailableRes.aiUnavailable, true);
    assert.equal(unavailableRes.errorHttpStatus, 404);
    assert.equal(unavailableRes.modelUsed, 'gemini-3.1-flash-lite');

    // Ante 503 repetidos en gemini-3.1-flash-lite, nunca cambia a gemini-4-hydrogen
    const attemptedOrder: string[] = [];
    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      onErrorLogged: () => undefined,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async (args: { model: string }) => {
            attemptedOrder.push(args.model);
            throw makeHttpError(503, '503 UNAVAILABLE on primary');
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      {
        product: PRODUCT,
        productPrices: [],
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola' }],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cuándo recibo el acceso?'],
        primaryModel: 'gemini-3.1-flash-lite',
        fallbackModel: 'gemini-4-hydrogen',
      },
      hooks,
    );

    assert.equal(res.aiUnavailable, true);
    assert.equal(res.fallbackTriggered, false);
    assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
    assert.deepEqual(res.attemptedModels, ['gemini-3.1-flash-lite']);
    assert.deepEqual(attemptedOrder, [
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
  });

  // Test 3: Fallo de respaldo -> cola persistente + 0 errores al cliente + orden cronológico + detección de bloqueo
  await test('Test 3: Si fallback también falla, protege al cliente, encola ordenadamente, detecta bloqueo y recupera en orden cronológico', async () => {
    clearGeminiModelVerificationCache();
    const storage = createMemoryRecoveryStorage();
    const store = createRecoveryStore(storage);
    const wa = makeFakeProvider();
    let allModelsDown = true;

    const olderTs = new Date(Date.now() - 10 * 60_000).toISOString();
    const newerTs = new Date(Date.now() - 5 * 60_000).toISOString();

    const convOlder: ConversationRecord = {
      id: 'conv-older',
      customerId: 'cust-older',
      phone: '573001111111',
      customerName: 'Camila',
      customerCity: 'Medellín',
      customerCountry: 'CO',
      productId: PRODUCT.id,
      commercialStatus: 'interesado',
      aiActive: true,
      optOut: false,
      linkSent: false,
      welcomeSent: true,
      waitNoticeSent: false,
      priceFlow: 'ask_first',
      needsHuman: false,
      humanReason: '',
      lastCustomerMessageAt: olderTs,
      lastMessagePreview: 'Hola Camila por aquí, ¿qué precio tiene?',
      isSimulator: false,
      updatedAt: olderTs,
    };

    const convNewer: ConversationRecord = {
      ...convOlder,
      id: 'conv-newer',
      customerId: 'cust-newer',
      phone: '51988888888',
      customerName: 'Sofía',
      customerCity: 'Lima',
      customerCountry: 'PE',
      lastCustomerMessageAt: newerTs,
      lastMessagePreview: 'Hola Sofía por aquí, ¿cómo me inscribo?',
      updatedAt: newerTs,
    };

    const messagesByConv: Record<string, MessageRecord[]> = {
      [convOlder.id]: [
        {
          id: 'm-old-1',
          conversationId: convOlder.id,
          customerId: convOlder.customerId,
          direction: 'entrante',
          body: 'Hola Camila por aquí, ¿qué precio tiene?',
          sender: 'cliente',
          createdAt: olderTs,
        },
      ],
      [convNewer.id]: [
        {
          id: 'm-new-1',
          conversationId: convNewer.id,
          customerId: convNewer.customerId,
          direction: 'entrante',
          body: 'Hola Sofía por aquí, ¿cómo me inscribo?',
          sender: 'cliente',
          createdAt: newerTs,
        },
      ],
    };

    const dispatchOrder: string[] = [];
    const escalations: string[] = [];

    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      onErrorLogged: () => undefined,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async () => {
            if (allModelsDown) {
              throw makeHttpError(503, '503 ALL MODELS UNAVAILABLE');
            }
            return {
              text: makeValidJson(
                '¡Hola! Te comparto los detalles completos para comenzar hoy mismo. 😊',
              ),
            } as never;
          },
        } as never,
      },
    };

    const turnInput = (text: string): AISalesTurnInput => ({
      product: PRODUCT,
      productPrices: [],
      history: [],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: [text],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
    });

    const failNewer = await generateValidatedSalesReply(
      turnInput('Hola Sofía por aquí, ¿cómo me inscribo?'),
      hooks,
    );
    const failOlder = await generateValidatedSalesReply(
      turnInput('Hola Camila por aquí, ¿qué precio tiene?'),
      hooks,
    );

    assert.equal(failOlder.aiUnavailable, true);
    assert.equal(failOlder.replyText, '');
    assert.deepEqual(failOlder.attemptedModels, ['gemini-3.1-flash-lite']);

    const waBlocked = await dispatchAndPersistWhatsAppReply({
      provider: wa.provider,
      conv: convOlder,
      aiResult: failOlder,
      settings: SETTINGS,
      within24hWindow: true,
      maxMediaForTurn: 0,
      debounceMs: 0,
      dbReadMs: 0,
    });
    assert.equal(waBlocked.sent, false);
    assert.equal(waBlocked.savedReply, null);

    const simBlocked = await persistSimulatorAiReply({
      aiResult: failOlder,
      conversation: { ...convOlder, isSimulator: true },
      customer: {
        id: convOlder.customerId,
        phone: convOlder.phone,
        name: convOlder.customerName,
        city: convOlder.customerCity,
        country: convOlder.customerCountry,
        commercialStatus: 'interesado',
        interestedProductId: PRODUCT.id,
        aiActive: true,
        optOut: false,
        internalNotes: '',
        source: 'simulator',
      },
      settings: SETTINGS,
      maxMediaForTurn: 0,
    });
    assert.equal(simBlocked, null);
    assert.equal(wa.sent.length, 0);

    await enqueueSilentRecoveryForAiFailure({
      store,
      conv: convNewer,
      source: 'whatsapp',
      aiResult: failNewer,
      pendingMessagePreview: 'Hola Sofía por aquí, ¿cómo me inscribo?',
      inboundMessageIds: ['m-new-1'],
      pendingMessages: [
        {
          id: 'm-new-1',
          body: 'Hola Sofía por aquí, ¿cómo me inscribo?',
          createdAt: newerTs,
        },
      ],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
    });
    await enqueueSilentRecoveryForAiFailure({
      store,
      conv: convOlder,
      source: 'whatsapp',
      aiResult: failOlder,
      pendingMessagePreview: 'Hola Camila por aquí, ¿qué precio tiene?',
      inboundMessageIds: ['m-old-1'],
      pendingMessages: [
        {
          id: 'm-old-1',
          body: 'Hola Camila por aquí, ¿qué precio tiene?',
          createdAt: olderTs,
        },
      ],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
    });

    const alertsBeforeRecovery = await store.listErrorAlerts();
    assert.equal(alertsBeforeRecovery.length, 2);
    assert.equal(alertsBeforeRecovery[0].hasPendingMessage, true);
    assert.deepEqual(alertsBeforeRecovery[0].attemptedModels, [
      'gemini-3.1-flash-lite',
    ]);
    assert.equal(alertsBeforeRecovery[0].errorCode, 503);

    const stalledAlerts = await store.reclaimStaleAndDetectStalledJobs(
      Date.now() + MAX_PENDING_STALL_AGE_MS + 5_000,
    );
    assert.equal(stalledAlerts.length, 2);
    assert.equal(stalledAlerts[0].job.isStalled, true);

    const convMap: Record<string, ConversationRecord> = {
      [convOlder.id]: convOlder,
      [convNewer.id]: convNewer,
    };

    const deps: RecoveryExecutionDeps = {
      store,
      async loadConversationContext(conversationId) {
        const target = convMap[conversationId] || null;
        return {
          activeProduct: PRODUCT,
          productPrices: [],
          settings: SETTINGS,
          conv: target ? { ...target } : null,
          customer: target
            ? ({
                id: target.customerId,
                phone: target.phone,
                name: target.customerName,
                city: target.customerCity,
                country: target.customerCountry,
                commercialStatus: target.commercialStatus,
                interestedProductId: PRODUCT.id,
                aiActive: true,
                optOut: false,
                internalNotes: '',
                source: 'whatsapp',
              } as CustomerRecord)
            : null,
          recentMessages: [...(messagesByConv[conversationId] || [])],
          eligibleMedia: [],
          linkButtonMedia: null,
          maxMediaForTurn: 0,
        };
      },
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
      async dispatchWhatsAppReply({ conv, aiResult }) {
        dispatchOrder.push(conv.id);
        await wa.provider.sendTextMessage(conv.phone, aiResult.replyText);
        const savedReply: MessageRecord = {
          id: `out-${conv.id}`,
          conversationId: conv.id,
          customerId: conv.customerId,
          direction: 'saliente',
          body: aiResult.replyText,
          sender: 'ia',
          status: 'sent',
          createdAt: new Date().toISOString(),
        };
        messagesByConv[conv.id].push(savedReply);
        return { sent: true, savedReply };
      },
      async persistSimulatorReply() {
        return null;
      },
      async markHumanAttention({ conversationId, needsHuman }) {
        if (needsHuman) escalations.push(conversationId);
      },
      async clearHumanAttentionIfRecovery() {
        return undefined;
      },
    };

    allModelsDown = false;
    const jobsBefore = await store.listRecoveryJobs();
    const olderJob = jobsBefore.find((j) => j.conversationId === convOlder.id);
    assert.ok(olderJob);
    const futureNow = Date.parse(olderJob.nextRunAt) + STALE_PROCESSING_LOCK_MS + 10_000;
    const dueSorted = await store.getDuePendingRecoveryJobs(futureNow);
    assert.deepEqual(
      dueSorted.map((j) => j.conversationId),
      [convOlder.id, convNewer.id],
    );

    // Simulamos en almacenamiento persistente que venció la espera y que convNewer quedó con lock 'processing' abandonado (>90s)
    const pastIso = new Date(Date.now() - 1_000).toISOString();
    const staleLockIso = new Date(Date.now() - STALE_PROCESSING_LOCK_MS - 5_000).toISOString();
    await storage.writeSettingJson(
      'ai_recovery_queue',
      jobsBefore.map((j) =>
        j.conversationId === convNewer.id
          ? {
              ...j,
              status: 'processing' as const,
              processingStartedAt: staleLockIso,
              updatedAt: staleLockIso,
              nextRunAt: pastIso,
            }
          : { ...j, nextRunAt: pastIso },
      ),
    );

    const processedCount = await processDueAiRecoveryJobs(wa.provider, deps);
    assert.equal(processedCount, 2);
    assert.deepEqual(dispatchOrder, [convOlder.id, convNewer.id]);
    assert.equal(wa.sent.length, 2);

    const finalAlerts = await store.listErrorAlerts();
    for (const a of finalAlerts) {
      assert.equal(a.recoveryStatus, 'recovered');
      assert.equal(a.hasPendingMessage, false);
    }
  });

  // Test 4: Control estricto de duplicados por ID único entrante + concurrencia
  await test('Test 4: Prevención estricta de respuestas duplicadas por ID único y concurrencia', async () => {
    const store = createRecoveryStore(createMemoryRecoveryStorage());
    const wa = makeFakeProvider();
    let geminiCalls = 0;

    const conv: ConversationRecord = {
      id: 'conv-dup-1',
      customerId: 'cust-dup-1',
      phone: '5215512345678',
      customerName: 'Elena',
      customerCity: 'CDMX',
      customerCountry: 'MX',
      productId: PRODUCT.id,
      commercialStatus: 'interesado',
      aiActive: true,
      optOut: false,
      linkSent: false,
      welcomeSent: true,
      waitNoticeSent: false,
      priceFlow: 'ask_first',
      needsHuman: false,
      humanReason: '',
      lastMessagePreview: '¿Tienen pago en OXXO?',
      isSimulator: false,
      updatedAt: new Date().toISOString(),
    };

    const createdAtIso = new Date(Date.now() - 10_000).toISOString();
    const messages: MessageRecord[] = [
      {
        id: 'wamid-unique-001',
        conversationId: conv.id,
        customerId: conv.customerId,
        direction: 'entrante',
        body: '¿Tienen pago en OXXO?',
        waMessageId: 'wamid.dup.001',
        sender: 'cliente',
        createdAt: createdAtIso,
      },
    ];

    const deps: RecoveryExecutionDeps = {
      store,
      async loadConversationContext() {
        return {
          activeProduct: PRODUCT,
          productPrices: [],
          settings: SETTINGS,
          conv: { ...conv },
          customer: {
            id: conv.customerId,
            phone: conv.phone,
            name: conv.customerName,
            city: conv.customerCity,
            country: conv.customerCountry,
            commercialStatus: conv.commercialStatus,
            interestedProductId: PRODUCT.id,
            aiActive: true,
            optOut: false,
            internalNotes: '',
            source: 'whatsapp',
          },
          recentMessages: [...messages],
          eligibleMedia: [],
          linkButtonMedia: null,
          maxMediaForTurn: 0,
        };
      },
      async generateSalesReply(input) {
        geminiCalls += 1;
        return generateValidatedSalesReply(input, {
          skipModelListCache: true,
          sleepFn: async () => undefined,
          aiClientOverride: {
            models: {
              list: async () => ({
                page: [{ name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] }],
              }),
              generateContent: async () => {
                await new Promise((r) => setTimeout(r, 20));
                return {
                  text: makeValidJson(
                    '¡Sí Elena! En México puedes pagar en efectivo en OXXO, con tarjeta o transferencia. 😊',
                  ),
                } as never;
              },
            } as never,
          },
        });
      },
      async dispatchWhatsAppReply({ conv: target, aiResult }) {
        await wa.provider.sendTextMessage(target.phone, aiResult.replyText);
        const savedReply: MessageRecord = {
          id: `out-${messages.length + 1}`,
          conversationId: target.id,
          customerId: target.customerId,
          direction: 'saliente',
          body: aiResult.replyText,
          sender: 'ia',
          status: 'sent',
          createdAt: new Date().toISOString(),
        };
        messages.push(savedReply);
        return { sent: true, savedReply };
      },
      async persistSimulatorReply() {
        return null;
      },
      async markHumanAttention() {
        return undefined;
      },
      async clearHumanAttentionIfRecovery() {
        return undefined;
      },
    };

    await enqueueSilentRecoveryForAiFailure({
      store,
      conv,
      source: 'whatsapp',
      aiResult: {
        replyText: '',
        suggestedStatus: 'interesado',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: true,
        attemptsLog: [{ model: 'gemini-3.1-flash-lite', attempt: 1, ok: false, statusCode: 503 }],
        validatorPassed: false,
        validatorReasons: [],
        regenerated: false,
        reasoning: '503',
        errorHttpStatus: 503,
        errorType: 'SERVICE_UNAVAILABLE',
        isTemporaryError: true,
      },
      pendingMessagePreview: '¿Tienen pago en OXXO?',
      inboundMessageIds: ['wamid-unique-001'],
      pendingMessages: [
        {
          id: 'wamid-unique-001',
          body: '¿Tienen pago en OXXO?',
          createdAt: createdAtIso,
        },
      ],
    });

    const jobs = await store.listRecoveryJobs();
    const job = jobs[0];

    const [r1, r2] = await Promise.all([
      executeSingleRecoveryForConversation({ conversationId: conv.id, job, deps }),
      triggerAdminRecoveryNow(conv.id, wa.provider, deps),
    ]);

    assert.equal(wa.sent.length, 1);
    assert.equal(geminiCalls, 1);
    assert.equal(r1.recovered, true);
    assert.equal(r2.recovered, true);
    assert.equal(r2.alreadyAnswered, true);

    const alreadyDone = await store.hasCompletedJobForInboundId(conv.id, 'wamid-unique-001');
    assert.equal(alreadyDone, true);
    messages.pop();
    const r3 = await triggerAdminRecoveryNow(conv.id, wa.provider, deps);
    assert.equal(r3.alreadyAnswered, true);
    assert.equal(wa.sent.length, 1);
    assert.equal(geminiCalls, 1);
  });

  console.log(`\nALL ${passed} E2E 503 RECOVERY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
