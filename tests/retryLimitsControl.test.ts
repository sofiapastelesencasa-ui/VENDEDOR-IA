import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type AISalesTurnInput,
  type ConversationRecord,
  type CustomerRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductSheet,
} from '../shared/types.ts';
import {
  BACKGROUND_RECOVERY_DELAYS_MS,
  getBackgroundRecoveryDelayMs,
} from '../server/ai/geminiRecovery.ts';
import {
  clearGeminiModelVerificationCache,
  probeGeminiAvailability,
} from '../server/ai/modelResolver.ts';
import {
  createMemoryRecoveryStorage,
  createRecoveryStore,
  RECOVERY_QUEUE_SETTINGS_KEY,
  type AiRecoveryJobRecord,
} from '../server/ai/recoveryStore.ts';
import { generateValidatedSalesReply, type GeminiRuntimeHooks } from '../server/ai/salesEngine.ts';
import {
  buildSimulatorRecoveryStatus,
  enqueueSilentRecoveryForAiFailure,
  logTransientRecoveredTurnIfNeeded,
  processDueAiRecoveryJobs,
  recoverFailedJobsWhenGeminiAvailable,
  triggerAdminRecoveryNow,
  type RecoveryExecutionDeps,
} from '../server/ai/silentRecoveryCoordinator.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const TEST_PRODUCT: ProductSheet = {
  id: 'prod-retry-ctrl',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender a preparar postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Ideal para emprender desde casa'],
  features: ['Más de 40 clases paso a paso', 'Acceso inmediato y de por vida'],
  courseContent: 'Más de 40 clases paso a paso + clase semanal por Zoom.',
  modules: ['Módulo 1: Bases y cremas', 'Módulo 2: Postres fríos'],
  bonuses: ['Recetario de coberturas'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Emprendedores principiantes',
  faq: ['Acceso inmediato'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://pay.hotmart.com/RETRYCTRL',
  extraInfo: '',
};

const TEST_SETTINGS: PlatformSettings = {
  activeProductId: TEST_PRODUCT.id,
  debounceSeconds: 5,
  introDelayMinutes: 5,
  followup1Hours: 6,
  followup2Hours: 23,
  maxFollowups: 2,
  quietHoursStart: '23:00',
  quietHoursEnd: '07:00',
  quietHoursTimezone: 'America/Lima',
  primaryGeminiModel: 'gemini-3.1-flash-lite',
  fallbackGeminiModel: '',
  maxAttemptsPerModel: 3,
  maxRecoveryCycles: 4,
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: '¡Hola! ¿Cuál es tu nombre y ciudad?',
  autoReplyNonTextMessage: 'Por ahora solo leo texto.',
  sellerName: 'María',
  styleGuide: DEFAULT_STYLE_GUIDE,
  priceFlow: 'ask_first',
};

function makeHttpError(
  status: number,
  message: string,
  headers?: Record<string, string>,
) {
  const err = new Error(message) as Error & {
    status?: number;
    headers?: Record<string, string>;
  };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

function makeValidReplyJson(
  replyText = '¡Con gusto! El *curso de postres en vaso* incluye más de 40 clases paso a paso grabadas para ver a tu ritmo y una clase semanal en vivo por Zoom. ¿Te gustaría conocer los detalles? 😊',
) {
  return JSON.stringify({
    replyText,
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
    reasoning: 'Respuesta de prueba válida.',
  });
}

function createFakeWhatsApp(): {
  provider: WhatsAppProvider;
  sentTexts: Array<{ to: string; text: string }>;
} {
  const sentTexts: Array<{ to: string; text: string }> = [];
  const provider: WhatsAppProvider = {
    providerName: 'fake-wa-retry-ctrl',
    isConfigured: () => true,
    getMissingCredentials: () => [],
    verifyWebhookSignature: () => ({ valid: true }),
    sendTextMessage: async (to, text) => {
      sentTexts.push({ to, text });
      return { sent: true, messageId: `wamid.ctrl.${sentTexts.length}` };
    },
    sendImageMessage: async () => ({ sent: true, messageId: 'wamid.ctrl.img' }),
    sendCtaUrlMessage: async () => ({ sent: true, messageId: 'wamid.ctrl.cta' }),
  };
  return { provider, sentTexts };
}

function createConversationFixtures(idSuffix: string) {
  const conv: ConversationRecord = {
    id: `conv-rc-${idSuffix}`,
    customerId: `cust-rc-${idSuffix}`,
    phone: `57300100${idSuffix}`,
    customerName: 'Laura',
    customerCity: 'Bogotá',
    customerCountry: 'CO',
    productId: TEST_PRODUCT.id,
    commercialStatus: 'interesado',
    lifecycleState: 'activa',
    aiActive: true,
    optOut: false,
    linkSent: false,
    welcomeSent: true,
    waitNoticeSent: false,
    priceFlow: 'ask_first',
    needsHuman: false,
    humanReason: '',
    lastCustomerMessageAt: new Date(Date.now() - 15_000).toISOString(),
    lastMessagePreview: '¿Cómo son las clases?',
    isSimulator: false,
    updatedAt: new Date().toISOString(),
  };

  const customer: CustomerRecord = {
    id: conv.customerId,
    phone: conv.phone,
    name: conv.customerName,
    city: conv.customerCity,
    country: conv.customerCountry,
    commercialStatus: conv.commercialStatus,
    interestedProductId: TEST_PRODUCT.id,
    aiActive: true,
    optOut: false,
    internalNotes: '',
    source: 'whatsapp',
    lastMessageAt: conv.lastCustomerMessageAt,
  };

  const inboundMsg: MessageRecord = {
    id: `m-in-${idSuffix}`,
    conversationId: conv.id,
    customerId: customer.id,
    direction: 'entrante',
    body: '¿Cómo son las clases y qué incluyen?',
    sender: 'cliente',
    status: 'received',
    createdAt: new Date(Date.now() - 10_000).toISOString(),
  };

  const messages: MessageRecord[] = [
    {
      id: `m-wlc-${idSuffix}`,
      conversationId: conv.id,
      customerId: customer.id,
      direction: 'saliente',
      body: TEST_SETTINGS.welcomeMessage,
      sender: 'ia',
      status: 'welcome_message',
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    },
    inboundMsg,
  ];

  return { conv, customer, inboundMsg, messages };
}

function makeDeps(params: {
  store: ReturnType<typeof createRecoveryStore>;
  wa: ReturnType<typeof createFakeWhatsApp>;
  conv: ConversationRecord;
  customer: CustomerRecord;
  messages: MessageRecord[];
  settings?: PlatformSettings;
  generateSalesReply: RecoveryExecutionDeps['generateSalesReply'];
  probeGeminiAvailability?: () => Promise<boolean>;
}): RecoveryExecutionDeps {
  const { store, wa, conv, customer, messages, generateSalesReply } = params;
  const activeSettings = params.settings || TEST_SETTINGS;

  return {
    store,
    probeGeminiAvailability: params.probeGeminiAvailability,
    async loadConversationContext() {
      return {
        activeProduct: TEST_PRODUCT,
        allProducts: [TEST_PRODUCT],
        activeCatalog: [TEST_PRODUCT],
        allPrices: [],
        productPrices: [],
        settings: activeSettings,
        conv: { ...conv },
        customer: { ...customer },
        recentMessages: [...messages],
        eligibleMedia: [],
        linkButtonMedia: null,
        maxMediaForTurn: 0,
      };
    },
    generateSalesReply,
    async dispatchWhatsAppReply({ conv: targetConv, aiResult }) {
      const sendRes = await wa.provider.sendTextMessage(targetConv.phone, aiResult.replyText);
      const savedReply: MessageRecord = {
        id: `m-out-${messages.length + 1}`,
        conversationId: targetConv.id,
        customerId: targetConv.customerId,
        direction: 'saliente',
        body: aiResult.replyText,
        waMessageId: sendRes.messageId,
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
    async markHumanAttention({ commercialStatus, needsHuman, humanReason }) {
      conv.needsHuman = needsHuman;
      conv.humanReason = humanReason;
      conv.commercialStatus = commercialStatus;
    },
    async clearHumanAttentionIfRecovery() {
      if (conv.needsHuman && /Recuperaci[oó]n Gemini|Error Gemini/i.test(conv.humanReason || '')) {
        conv.needsHuman = false;
        conv.humanReason = '';
      }
    },
  };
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

  // Escenario 1: Modelo exclusivo devuelve HTTP 503 (máx 3 intentos, respeta Retry-After, sin cambiar a alternativo)
  await test('Escenario 1: gemini-3.1-flash-lite devuelve 503 -> máx 3 intentos, respeta Retry-After, sin fallback y conserva pendiente', async () => {
    clearGeminiModelVerificationCache();
    const sleeps: number[] = [];
    const callsByModel: Record<string, number> = {};
    const { conv, inboundMsg } = createConversationFixtures('01');

    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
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
            callsByModel[args.model] = (callsByModel[args.model] || 0) + 1;
            if (args.model === 'gemini-3.1-flash-lite' && callsByModel[args.model] === 1) {
              throw makeHttpError(503, '503 UNAVAILABLE', { 'Retry-After': '4' });
            }
            if (args.model === 'gemini-3.1-flash-lite' && callsByModel[args.model] === 3) {
              throw makeHttpError(503, '503 UNAVAILABLE', { 'Retry-After': '25' });
            }
            throw makeHttpError(503, '503 UNAVAILABLE');
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: [inboundMsg.body],
        primaryModel: TEST_SETTINGS.primaryGeminiModel,
        fallbackModel: 'gemini-4-hydrogen',
        maxAttemptsPerModel: 3,
      },
      hooks,
    );

    assert.equal(res.aiUnavailable, true);
    assert.equal(callsByModel['gemini-3.1-flash-lite'], 3);
    assert.equal(callsByModel['gemini-4-hydrogen'], undefined);
    assert.equal(res.primaryAttempts, 3);
    assert.equal(res.fallbackAttempts, 0);
    assert.equal(res.attemptsLog.length, 3);
    assert.equal(sleeps[0], 4000); // Respetó Retry-After: 4s > 1s
    assert.equal(res.retryAfterMs, 15_000); // Tope inmediato seguro MAX_RETRY_AFTER_MS = 15s

    const store = createRecoveryStore(createMemoryRecoveryStorage());
    const beforeEnqueue = Date.now();
    await enqueueSilentRecoveryForAiFailure({
      store,
      conv,
      source: 'whatsapp',
      aiResult: { ...res, retryAfterMs: 45_000 },
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      pendingMessages: [
        { id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! },
      ],
      primaryModel: TEST_SETTINGS.primaryGeminiModel,
      fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
      maxAttemptsPerModel: 3,
      maxRecoveryCycles: 4,
    });

    const state = await store.getConversationRecoveryState(conv.id);
    assert.ok(state.job);
    assert.ok(state.alert);
    assert.equal(state.job.primaryAttempts, 3);
    assert.equal(state.job.fallbackAttempts, 0);
    assert.equal(state.job.totalAttempts, 3);
    assert.equal(state.job.maxAttemptsPerModel, 3);
    assert.equal(state.job.maxAttempts, 4);
    assert.equal(state.alert.hasPendingMessage, true);
    assert.equal(state.alert.messageState, 'en_recuperacion');
    // Retry-After 45s > primer ciclo base 15s -> respetado en segundo plano
    assert.ok(Date.parse(state.job.nextRunAt) - beforeEnqueue >= 44_000);

    // Backoff progresivo estándar de ciclos
    assert.deepEqual([...BACKGROUND_RECOVERY_DELAYS_MS], [15_000, 30_000, 60_000, 120_000]);
    assert.equal(getBackgroundRecoveryDelayMs(0, undefined, () => 0), 15_000);
    assert.equal(getBackgroundRecoveryDelayMs(1, undefined, () => 0), 30_000);
    assert.equal(getBackgroundRecoveryDelayMs(2, undefined, () => 0), 60_000);
    assert.equal(getBackgroundRecoveryDelayMs(3, undefined, () => 0), 120_000);
  });

  // Escenario 2: gemini-3.1-flash-lite reintenta 503 y se recupera en el 3er intento sin usar modelo alternativo
  await test('Escenario 2: Reintenta 503 en gemini-3.1-flash-lite y se recupera en el 3er intento -> 1 entrega y 0 fallback', async () => {
    clearGeminiModelVerificationCache();
    const { conv, inboundMsg } = createConversationFixtures('02');
    const callOrder: string[] = [];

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
            callOrder.push(args.model);
            if (callOrder.length <= 2) {
              throw makeHttpError(503, '503 UNAVAILABLE');
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: [inboundMsg.body],
        primaryModel: TEST_SETTINGS.primaryGeminiModel,
        fallbackModel: 'gemini-4-hydrogen',
        maxAttemptsPerModel: 3,
      },
      hooks,
    );

    assert.equal(res.aiUnavailable, false);
    assert.equal(res.fallbackTriggered, false);
    assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
    assert.deepEqual(callOrder, [
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
    assert.equal(res.primaryAttempts, 3);
    assert.equal(res.fallbackAttempts, 0);

    const store = createRecoveryStore(createMemoryRecoveryStorage());
    await logTransientRecoveredTurnIfNeeded({
      store,
      conv,
      source: 'whatsapp',
      aiResult: res,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      primaryModel: TEST_SETTINGS.primaryGeminiModel,
      fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
      maxAttemptsPerModel: 3,
      maxRecoveryCycles: 4,
    });

    const alerts = await store.listErrorAlerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recoveryStatus, 'recovered');
    assert.equal(alerts[0].messageState, 'entregado');
    assert.equal(alerts[0].primaryAttempts, 3);
    assert.equal(alerts[0].fallbackAttempts, 0);
    assert.equal(alerts[0].totalAttempts, 3);
    assert.equal(alerts[0].deliveryAttempts, 1);
  });

  // Escenario 3: Reinicio del servidor con mensajes pendientes
  await test('Escenario 3: Reinicio del servidor conserva contadores, respeta backoff, no duplica jobs y recupera una sola vez', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, inboundMsg, messages } = createConversationFixtures('03');
    const futureBackoffIso = new Date(Date.now() + 45_000).toISOString();
    const oldProcessingIso = new Date(Date.now() - 10_000).toISOString();

    const sharedAdapter = createMemoryRecoveryStorage({
      jobs: [
        {
          id: 'rec-persist-03',
          alertId: 'gerr-persist-03',
          conversationId: conv.id,
          customerId: customer.id,
          customerLabel: 'Laura',
          isSimulator: false,
          source: 'whatsapp',
          attempts: 2,
          maxAttempts: 4,
          primaryAttempts: 9,
          fallbackAttempts: 9,
          totalAttempts: 18,
          maxAttemptsPerModel: 3,
          deliveryAttempts: 0,
          status: 'processing', // Estaba corriendo en instancia anterior que se reinició
          nextRunAt: futureBackoffIso,
          lastErrorCode: 503,
          lastErrorType: 'SERVICE_UNAVAILABLE',
          lastErrorMessage: '503 UNAVAILABLE',
          modelUsed: TEST_SETTINGS.primaryGeminiModel,
          primaryModel: TEST_SETTINGS.primaryGeminiModel,
          fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
          attemptedModels: [TEST_SETTINGS.primaryGeminiModel, TEST_SETTINGS.fallbackGeminiModel],
          inboundMessageIds: [inboundMsg.id],
          pendingMessages: [
            { id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! },
          ],
          pendingMessagePreview: inboundMsg.body,
          processingStartedAt: oldProcessingIso,
          processingInstanceId: 'srv-old-crash-01',
          createdAt: new Date(Date.now() - 90_000).toISOString(),
          updatedAt: oldProcessingIso,
        },
      ],
      alerts: [
        {
          id: 'gerr-persist-03',
          conversationId: conv.id,
          customerId: customer.id,
          customerLabel: 'Laura',
          isSimulator: false,
          source: 'whatsapp',
          taskType: 'normal',
          errorCode: 503,
          errorType: 'SERVICE_UNAVAILABLE',
          errorMessage: '503 UNAVAILABLE',
          modelUsed: TEST_SETTINGS.primaryGeminiModel,
          primaryModel: TEST_SETTINGS.primaryGeminiModel,
          fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
          attemptedModels: [TEST_SETTINGS.primaryGeminiModel, TEST_SETTINGS.fallbackGeminiModel],
          retryCount: 18,
          totalAttempts: 18,
          primaryAttempts: 9,
          fallbackAttempts: 9,
          recoveryCycles: 2,
          maxRecoveryCycles: 4,
          maxAttemptsPerModel: 3,
          deliveryAttempts: 0,
          messageState: 'en_recuperacion',
          maxBackgroundRetries: 4,
          recoveryStatus: 'retrying',
          hasPendingMessage: true,
          pendingMessagePreview: inboundMsg.body,
          nextRetryAt: futureBackoffIso,
          createdAt: new Date(Date.now() - 90_000).toISOString(),
          updatedAt: oldProcessingIso,
        },
      ],
    });

    // Nueva instancia tras reinicio del servidor
    const restartedStore = createRecoveryStore(sharedAdapter, { instanceId: 'srv-restarted-02' });
    await restartedStore.reclaimStaleAndDetectStalledJobs(Date.now());

    const jobsAfterBoot = await restartedStore.listRecoveryJobs();
    assert.equal(jobsAfterBoot.length, 1);
    assert.equal(jobsAfterBoot[0].status, 'pending');
    // No reinició contadores ni adelantó el backoff futuro
    assert.equal(jobsAfterBoot[0].attempts, 2);
    assert.equal(jobsAfterBoot[0].primaryAttempts, 9);
    assert.equal(jobsAfterBoot[0].fallbackAttempts, 9);
    assert.equal(jobsAfterBoot[0].totalAttempts, 18);
    assert.equal(jobsAfterBoot[0].nextRunAt, futureBackoffIso);

    // Re-encolar el mismo mensaje no crea job duplicado ni reinicia el contador
    await restartedStore.enqueueFailureForRecovery({
      conversationId: conv.id,
      customerId: customer.id,
      customerLabel: 'Laura',
      isSimulator: false,
      source: 'whatsapp',
      errorCode: 503,
      errorType: 'SERVICE_UNAVAILABLE',
      errorMessage: '503 UNAVAILABLE',
      modelUsed: TEST_SETTINGS.primaryGeminiModel,
      primaryModel: TEST_SETTINGS.primaryGeminiModel,
      fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
      initialRetriesCount: 1,
      primaryAttemptsCount: 1,
      fallbackAttemptsCount: 0,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      isTemporary: true,
    });
    const jobsNoDup = await restartedStore.listRecoveryJobs();
    assert.equal(jobsNoDup.length, 1);
    assert.equal(jobsNoDup[0].attempts, 2);
    assert.equal(jobsNoDup[0].totalAttempts, 19);

    const wa = createFakeWhatsApp();
    let geminiCalls = 0;
    const deps = makeDeps({
      store: restartedStore,
      wa,
      conv,
      customer,
      messages,
      generateSalesReply: async (input) => {
        geminiCalls += 1;
        return generateValidatedSalesReply(input, {
          skipModelListCache: true,
          sleepFn: async () => undefined,
          aiClientOverride: {
            models: {
              list: async () => ({
                page: [{ name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] }],
              }),
              generateContent: async () => ({ text: makeValidReplyJson() }) as never,
            } as never,
          },
        });
      },
    });

    // Mientras nextRunAt siga en el futuro, processDueAiRecoveryJobs no dispara antes de tiempo
    const earlyCount = await processDueAiRecoveryJobs(wa.provider, deps);
    assert.equal(earlyCount, 0);
    assert.equal(geminiCalls, 0);

    // Al vencer el backoff, recupera exactamente 1 vez conservando historial de intentos previos
    const rawJobs = (await sharedAdapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    rawJobs[0].nextRunAt = new Date(Date.now() - 1000).toISOString();
    await sharedAdapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, rawJobs);

    const recovered = await processDueAiRecoveryJobs(wa.provider, deps);
    assert.equal(recovered, 1);
    assert.equal(geminiCalls, 1);
    assert.equal(wa.sentTexts.length, 1);

    const finalState = await restartedStore.getConversationRecoveryState(conv.id);
    assert.equal(finalState.job?.status, 'completed');
    assert.equal(finalState.job?.deliveryAttempts, 1);
    assert.equal(finalState.job?.totalAttempts, 20);
    assert.equal(finalState.alert?.recoveryStatus, 'recovered');
    assert.equal(finalState.alert?.messageState, 'entregado');
  });

  // Escenario 4: Dos ejecuciones concurrentes intentan procesar el mismo mensaje simultáneamente
  await test('Escenario 4: Dos ejecuciones concurrentes (scheduler + recovery/admin) se serializan sin duplicar entregas', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, inboundMsg, messages } = createConversationFixtures('04');
    const adapter = createMemoryRecoveryStorage();
    const store = createRecoveryStore(adapter, { instanceId: 'srv-conc-04' });
    const wa = createFakeWhatsApp();

    await store.enqueueFailureForRecovery({
      conversationId: conv.id,
      customerId: customer.id,
      customerLabel: 'Laura',
      isSimulator: false,
      source: 'whatsapp',
      errorCode: 503,
      errorType: 'SERVICE_UNAVAILABLE',
      errorMessage: '503 UNAVAILABLE',
      modelUsed: TEST_SETTINGS.primaryGeminiModel,
      primaryModel: TEST_SETTINGS.primaryGeminiModel,
      fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
      initialRetriesCount: 6,
      primaryAttemptsCount: 3,
      fallbackAttemptsCount: 3,
      maxAttemptsPerModel: 3,
      maxRecoveryCycles: 4,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      pendingMessages: [{ id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! }],
      isTemporary: true,
      immediate: true,
    });

    let geminiCalls = 0;
    const deps = makeDeps({
      store,
      wa,
      conv,
      customer,
      messages,
      generateSalesReply: async (input) => {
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
                await new Promise((r) => setTimeout(r, 25));
                return { text: makeValidReplyJson() } as never;
              },
            } as never,
          },
        });
      },
    });

    const [batchA, batchB, adminRes] = await Promise.all([
      processDueAiRecoveryJobs(wa.provider, deps),
      processDueAiRecoveryJobs(wa.provider, deps),
      triggerAdminRecoveryNow(conv.id, wa.provider, deps),
    ]);

    assert.equal(batchA, batchB); // Single-flight comparte resultado del mismo batch
    assert.equal(geminiCalls, 1);
    assert.equal(wa.sentTexts.length, 1);
    assert.equal(adminRes.recovered, true);

    const finalState = await store.getConversationRecoveryState(conv.id);
    assert.equal(finalState.job?.status, 'completed');
    assert.equal(finalState.job?.deliveryAttempts, 1);
    assert.equal(finalState.alert?.messageState, 'entregado');
  });

  // Escenario 5: Saturación prolongada -> límite de ciclos -> detección de disponibilidad + entrega única + reintento manual
  await test('Escenario 5: Saturación prolongada detiene el loop, conserva pendiente, detecta disponibilidad de Gemini y entrega una sola vez', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, inboundMsg, messages } = createConversationFixtures('05');
    const adapter = createMemoryRecoveryStorage();
    const store = createRecoveryStore(adapter, { instanceId: 'srv-exhaust-05' });
    const wa = createFakeWhatsApp();

    const shortSettings: PlatformSettings = {
      ...TEST_SETTINGS,
      maxAttemptsPerModel: 2,
      maxRecoveryCycles: 2,
    };

    let geminiDown = true;
    let probeShouldPass = false;
    let probeCalls = 0;
    let generateCalls = 0;

    // Verificar probeGeminiAvailability real con models.list simulado
    const probeFailRes = await probeGeminiAvailability({
      models: {
        list: async () => {
          throw makeHttpError(503, '503 UNAVAILABLE');
        },
      },
    } as never);
    assert.equal(probeFailRes.available, false);
    const probePassRes = await probeGeminiAvailability({
      models: {
        list: async () => ({
          page: [{ name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] }],
        }),
      },
    } as never);
    assert.equal(probePassRes.available, true);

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
            generateCalls += 1;
            if (geminiDown) {
              throw makeHttpError(503, '503 UNAVAILABLE');
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const deps = makeDeps({
      store,
      wa,
      conv,
      customer,
      messages,
      settings: shortSettings,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
      probeGeminiAvailability: async () => {
        probeCalls += 1;
        return probeShouldPass;
      },
    });

    // Turno inicial falla con máx 2 intentos en modelo único -> 2 intentos totales
    const initialTurn = await deps.generateSalesReply({
      product: TEST_PRODUCT,
      productPrices: [],
      history: [],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: [inboundMsg.body],
      primaryModel: shortSettings.primaryGeminiModel,
      fallbackModel: shortSettings.fallbackGeminiModel,
      maxAttemptsPerModel: shortSettings.maxAttemptsPerModel,
    });
    assert.equal(initialTurn.aiUnavailable, true);
    assert.equal(initialTurn.primaryAttempts, 2);
    assert.equal(initialTurn.fallbackAttempts, 0);
    assert.equal(generateCalls, 2);

    await enqueueSilentRecoveryForAiFailure({
      store,
      conv,
      source: 'whatsapp',
      aiResult: initialTurn,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      pendingMessages: [{ id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! }],
      primaryModel: shortSettings.primaryGeminiModel,
      fallbackModel: shortSettings.fallbackGeminiModel,
      maxAttemptsPerModel: shortSettings.maxAttemptsPerModel,
      maxRecoveryCycles: shortSettings.maxRecoveryCycles,
    });

    // Ejecutar los 2 ciclos de recuperación mientras Gemini sigue saturado
    for (let cycle = 1; cycle <= 2; cycle++) {
      const jobsNow = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
      jobsNow[0].nextRunAt = new Date(Date.now() - 1000).toISOString();
      await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, jobsNow);

      await processDueAiRecoveryJobs(wa.provider, deps);
    }

    // Total controlado: 1 turno inicial (2) + 2 ciclos (2+2) = 6 intentos (exclusivamente gemini-3.1-flash-lite)
    assert.equal(generateCalls, 6);
    assert.equal(wa.sentTexts.length, 0);

    const afterExhaustion = await store.getConversationRecoveryState(conv.id);
    assert.equal(afterExhaustion.job?.status, 'failed');
    assert.equal(afterExhaustion.job?.attempts, 2);
    assert.equal(afterExhaustion.job?.primaryAttempts, 6);
    assert.equal(afterExhaustion.job?.fallbackAttempts, 0);
    assert.equal(afterExhaustion.job?.totalAttempts, 6);
    assert.equal(afterExhaustion.alert?.recoveryStatus, 'failed');
    assert.equal(afterExhaustion.alert?.messageState, 'fallido_en_espera');
    assert.equal(afterExhaustion.alert?.hasPendingMessage, true);
    assert.equal(conv.needsHuman, true);

    const simFailedStatus = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: afterExhaustion.job,
      alert: afterExhaustion.alert,
      inboundMessageId: inboundMsg.id,
    });
    assert.equal(simFailedStatus.recoveryStatus, 'failed');
    assert.equal(simFailedStatus.primaryAttempts, 6);
    assert.equal(simFailedStatus.fallbackAttempts, 0);
    assert.equal(simFailedStatus.totalAttempts, 6);
    assert.equal(simFailedStatus.recoveryCycles, 2);
    assert.equal(simFailedStatus.maxRecoveryCycles, 2);

    // No entra a getDuePendingRecoveryJobs (detuvo los reintentos ciegos)
    const dueJobs = await store.getDuePendingRecoveryJobs(Date.now() + 999_999);
    assert.equal(dueJobs.length, 0);

    // Hacemos vencer el cooldown del probe de disponibilidad mientras Gemini sigue caído
    const jobsBeforeProbeFail = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    jobsBeforeProbeFail[0].nextAvailabilityCheckAt = new Date(Date.now() - 1000).toISOString();
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, jobsBeforeProbeFail);

    const probeFailRecovered = await recoverFailedJobsWhenGeminiAvailable(wa.provider, deps);
    assert.equal(probeFailRecovered, 0);
    assert.equal(probeCalls, 1);
    assert.equal(generateCalls, 6); // NO llamó generateContent mientras probe dio false

    // Ahora Gemini vuelve a estar disponible y vence el nuevo cooldown del probe
    geminiDown = false;
    probeShouldPass = true;
    const jobsBeforeProbePass = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    jobsBeforeProbePass[0].nextAvailabilityCheckAt = new Date(Date.now() - 1000).toISOString();
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, jobsBeforeProbePass);

    const probeSuccessRecovered = await processDueAiRecoveryJobs(wa.provider, deps);
    assert.equal(probeSuccessRecovered, 1);
    assert.equal(probeCalls, 2);
    assert.equal(wa.sentTexts.length, 1);
    assert.equal(conv.needsHuman, false);

    const finalState = await store.getConversationRecoveryState(conv.id);
    assert.equal(finalState.job?.status, 'completed');
    assert.equal(finalState.job?.deliveryAttempts, 1);
    assert.equal(finalState.alert?.recoveryStatus, 'recovered');
    assert.equal(finalState.alert?.messageState, 'entregado');

    // Verificación extra: reintento manual directo sobre un job en estado 'failed'
    const manualFx = createConversationFixtures('05b');
    const manualAdapter = createMemoryRecoveryStorage();
    const manualStore = createRecoveryStore(manualAdapter, { instanceId: 'srv-manual-05b' });
    const manualWa = createFakeWhatsApp();
    await manualStore.enqueueFailureForRecovery({
      conversationId: manualFx.conv.id,
      customerId: manualFx.customer.id,
      customerLabel: 'Laura',
      isSimulator: false,
      source: 'whatsapp',
      errorCode: 503,
      errorType: 'SERVICE_UNAVAILABLE',
      errorMessage: '503',
      modelUsed: TEST_SETTINGS.primaryGeminiModel,
      primaryModel: TEST_SETTINGS.primaryGeminiModel,
      fallbackModel: TEST_SETTINGS.fallbackGeminiModel,
      initialRetriesCount: 4,
      primaryAttemptsCount: 2,
      fallbackAttemptsCount: 2,
      maxAttemptsPerModel: 2,
      maxRecoveryCycles: 1,
      pendingMessagePreview: manualFx.inboundMsg.body,
      inboundMessageIds: [manualFx.inboundMsg.id],
      isTemporary: true,
      immediate: true,
    });
    const manualRaw = (await manualAdapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    manualRaw[0].status = 'failed';
    manualRaw[0].attempts = 1;
    await manualAdapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, manualRaw);

    const manualDeps = makeDeps({
      store: manualStore,
      wa: manualWa,
      conv: manualFx.conv,
      customer: manualFx.customer,
      messages: manualFx.messages,
      settings: shortSettings,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
    });
    const manualOutcome = await triggerAdminRecoveryNow(
      manualFx.conv.id,
      manualWa.provider,
      manualDeps,
    );
    assert.equal(manualOutcome.recovered, true);
    assert.equal(manualWa.sentTexts.length, 1);
    const manualFinal = await manualStore.getConversationRecoveryState(manualFx.conv.id);
    assert.equal(manualFinal.job?.status, 'completed');
    assert.equal(manualFinal.job?.deliveryAttempts, 1);
    assert.equal(manualFinal.alert?.recoveryStatus, 'recovered');
  });

  console.log(`\nALL ${passed} RETRY LIMITS CONTROL TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
