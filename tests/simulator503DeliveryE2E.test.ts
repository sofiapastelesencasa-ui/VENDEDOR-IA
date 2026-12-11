import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type AISalesTurnResult,
  type ConversationRecord,
  type CustomerRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductSheet,
} from '../shared/types.ts';
import { resolveSimulatorMessageOutcome } from '../src/lib/simulatorResponse.ts';
import { clearGeminiModelVerificationCache } from '../server/ai/modelResolver.ts';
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
  executeSingleRecoveryForConversation,
  processDueAiRecoveryJobs,
  reconcileOrphanedSimulatorInboundOnBoot,
  type RecoveryExecutionDeps,
} from '../server/ai/silentRecoveryCoordinator.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const PRODUCT: ProductSheet = {
  id: 'prod-sim-e2e',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender a preparar y vender postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Ideal para generar ingresos desde casa'],
  features: ['Más de 40 clases paso a paso', 'Acceso de por vida'],
  courseContent: 'Más de 40 clases paso a paso + clase semanal por Zoom.',
  modules: ['Módulo 1: Cremas y bases', 'Módulo 2: Decoración y venta'],
  bonuses: ['Recetario de coberturas gourmet'],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
  targetAudience: 'Emprendedores y principiantes',
  faq: ['Acceso inmediato desde cualquier país'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/SIM503E2E',
  extraInfo: '',
};

const SETTINGS: PlatformSettings = {
  activeProductId: PRODUCT.id,
  debounceSeconds: 4,
  introDelayMinutes: 5,
  followup1Hours: 6,
  followup2Hours: 23,
  maxFollowups: 2,
  quietHoursStart: '23:00',
  quietHoursEnd: '07:00',
  quietHoursTimezone: 'America/Lima',
  primaryGeminiModel: 'gemini-3.1-flash-lite',
  fallbackGeminiModel: '',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: 'HOLA 👋🏻, GRACIAS POR COMUNICARTE. 💕\n\n¿Cuál es tu nombre?\n¿Desde qué ciudad nos escribes?',
  autoReplyNonTextMessage: 'Por ahora solo respondo mensajes de texto.',
  sellerName: 'María',
  styleGuide: DEFAULT_STYLE_GUIDE,
  priceFlow: 'ask_first',
};

const DUMMY_PROVIDER: WhatsAppProvider = {
  providerName: 'simulator-noop',
  isConfigured: () => true,
  getMissingCredentials: () => [],
  verifyWebhookSignature: () => ({ valid: true }),
  async sendTextMessage() {
    throw new Error('El simulador no debe enviar mensajes a WhatsApp Cloud API');
  },
  async sendImageMessage() {
    throw new Error('El simulador no debe enviar imágenes a WhatsApp Cloud API');
  },
  async sendCtaUrlMessage() {
    throw new Error('El simulador no debe enviar CTA a WhatsApp Cloud API');
  },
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

function makeValidGeminiJson(replyText: string): string {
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
    reasoning: 'Respuesta comercial válida tras recuperación.',
  });
}

function makeSimulatorState(params?: {
  conversationId?: string;
  customerId?: string;
  initialMessages?: MessageRecord[];
}) {
  const conversationId = params?.conversationId || 'conv-sim-503';
  const customerId = params?.customerId || 'cust-sim-503';
  const conv: ConversationRecord = {
    id: conversationId,
    customerId,
    phone: 'SIMULADOR',
    customerName: 'Laura',
    customerCity: 'Bogotá',
    customerCountry: 'CO',
    productId: PRODUCT.id,
    commercialStatus: 'en_conversacion',
    lifecycleState: 'activa',
    aiActive: true,
    optOut: false,
    linkSent: false,
    needsHuman: false,
    humanReason: '',
    waitNoticeSent: false,
    welcomeSent: true,
    priceFlow: 'ask_first',
    lastMessagePreview: '',
    isSimulator: true,
    lastCustomerMessageAt: new Date().toISOString(),
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
  };

  const customer: CustomerRecord = {
    id: customerId,
    phone: 'SIMULADOR',
    name: 'Laura',
    city: 'Bogotá',
    country: 'CO',
    commercialStatus: 'en_conversacion',
    interestedProductId: PRODUCT.id,
    aiActive: true,
    optOut: false,
    internalNotes: '',
    source: 'simulator',
  };

  const messages: MessageRecord[] = params?.initialMessages
    ? [...params.initialMessages]
    : [
        {
          id: 'msg-welcome-in-0',
          conversationId,
          customerId,
          direction: 'entrante',
          sender: 'cliente',
          body: 'Soy Laura de Bogotá',
          createdAt: '2026-12-08T10:00:00.000Z',
        },
        {
          id: 'msg-welcome-out-0',
          conversationId,
          customerId,
          direction: 'saliente',
          sender: 'ia',
          status: 'welcome_message',
          body: SETTINGS.welcomeMessage,
          createdAt: '2026-12-08T10:00:01.000Z',
        },
      ];

  return { conv, customer, messages };
}

function buildExecutionDeps(params: {
  store: ReturnType<typeof createRecoveryStore>;
  conv: ConversationRecord;
  customer: CustomerRecord;
  messages: MessageRecord[];
  generateSalesReply: RecoveryExecutionDeps['generateSalesReply'];
  persistOverride?: RecoveryExecutionDeps['persistSimulatorReply'];
}): RecoveryExecutionDeps {
  const { store, conv, customer, messages, generateSalesReply, persistOverride } = params;
  return {
    store,
    async loadConversationContext(conversationId) {
      assert.equal(conversationId, conv.id);
      return {
        activeProduct: PRODUCT,
        allProducts: [PRODUCT],
        activeCatalog: [PRODUCT],
        allPrices: [],
        productPrices: [],
        settings: SETTINGS,
        conv,
        customer,
        recentMessages: [...messages],
        eligibleMedia: [],
        guaranteeResendMedia: null,
        linkButtonMedia: null,
        maxMediaForTurn: 0,
      };
    },
    generateSalesReply,
    async dispatchWhatsAppReply() {
      throw new Error('Simulador no debe usar dispatchWhatsAppReply');
    },
    persistSimulatorReply:
      persistOverride ||
      (async ({ aiResult, lastInboundCreatedAt }) => {
        const createdAt = new Date(
          Math.max(
            Date.now(),
            lastInboundCreatedAt ? Date.parse(lastInboundCreatedAt) + 5 : 0,
          ),
        ).toISOString();
        const saved: MessageRecord = {
          id: `msg-sim-out-${messages.length + 1}`,
          conversationId: conv.id,
          customerId: customer.id,
          direction: 'saliente',
          sender: 'ia',
          body: aiResult.replyText,
          status: 'sent',
          createdAt,
        };
        messages.push(saved);
        return saved;
      }),
    async markHumanAttention({ needsHuman, humanReason }) {
      conv.needsHuman = needsHuman;
      conv.humanReason = humanReason;
    },
    async clearHumanAttentionIfRecovery() {
      if (conv.needsHuman && /Recuperaci[oó]n Gemini|Error Gemini/i.test(conv.humanReason)) {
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

  // Escenario 1: HTTP 503 en principal + respaldo -> cola -> recuperación -> entrega única al simulador
  await test('Escenario 1 (HTTP 503): encola sin mostrar error técnico, recupera respuesta una sola vez en orden cronológico y libera estado recovering', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, messages } = makeSimulatorState({
      conversationId: 'conv-sim-503-s1',
      customerId: 'cust-sim-503-s1',
    });

    const inboundMsg: MessageRecord = {
      id: 'msg-in-503-1',
      conversationId: conv.id,
      customerId: customer.id,
      direction: 'entrante',
      sender: 'cliente',
      body: 'Hola, quiero información sobre el curso',
      waMessageId: 'sim_req:req-503-1',
      createdAt: '2026-12-08T10:01:00.000Z',
    };
    messages.push(inboundMsg);

    let geminiAvailable = false;
    let geminiSuccessCalls = 0;

    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async () => {
            if (!geminiAvailable) {
              throw makeHttpError(503, '503 UNAVAILABLE');
            }
            geminiSuccessCalls += 1;
            return {
              text: makeValidGeminiJson(
                '¡Con gusto, Laura! 💕 Nuestro *curso de postres en vaso* es 100 % online con más de 40 clases paso a paso. ¿Ya has preparado postres antes o te gustaría empezar desde cero? 😊',
              ),
            } as never;
          },
        } as never,
      },
    };

    const firstTurnResult = await generateValidatedSalesReply(
      {
        product: PRODUCT,
        productPrices: [],
        history: messages
          .slice(0, 2)
          .map((m) => ({ direction: m.direction, sender: m.sender, body: m.body, status: m.status })),
        customerName: conv.customerName,
        customerCity: conv.customerCity,
        customerCountry: conv.customerCountry,
        currentStatus: conv.commercialStatus,
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        latestCustomerMessages: [inboundMsg.body],
        primaryModel: SETTINGS.primaryGeminiModel,
        fallbackModel: SETTINGS.fallbackGeminiModel,
      },
      hooks,
    );

    assert.equal(firstTurnResult.aiUnavailable, true);
    assert.equal(firstTurnResult.errorHttpStatus, 503);

    const adapter = createMemoryRecoveryStorage();
    const store = createRecoveryStore(adapter, { instanceId: 'srv-sim-503' });

    await enqueueSilentRecoveryForAiFailure({
      store,
      conv,
      source: 'simulator',
      aiResult: firstTurnResult,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id, inboundMsg.waMessageId!],
      pendingMessages: [
        {
          id: inboundMsg.id,
          body: inboundMsg.body,
          createdAt: inboundMsg.createdAt!,
          requestId: inboundMsg.waMessageId,
        },
      ],
      primaryModel: SETTINGS.primaryGeminiModel,
      fallbackModel: SETTINGS.fallbackGeminiModel,
    });

    // Verifica que la UI entra en 'recovering' y NO muestra errores técnicos (ni 503 ni stack)
    const uiOutcome = resolveSimulatorMessageOutcome({
      aiResult: firstTurnResult,
      conversationId: conv.id,
      savedReply: null,
      recoveryQueued: true,
      failedInboundMessageId: inboundMsg.id,
    });
    assert.equal(uiOutcome.nextChatStatus, 'recovering');
    assert.equal(uiOutcome.technicalError, null);
    assert.equal(uiOutcome.recoveryQueued, true);
    assert.equal(uiOutcome.failedInboundMessageId, inboundMsg.id);
    assert.equal(uiOutcome.clearInput, true);

    // Verifica que /api/simulator/status reporta 'pending' mientras Gemini sigue caído
    const initialState = await store.getConversationRecoveryState(conv.id);
    const pendingStatus = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: initialState.job,
      alert: initialState.alert,
      inboundMessageId: inboundMsg.id,
    });
    assert.equal(pendingStatus.recoveryStatus, 'pending');
    assert.equal(pendingStatus.pendingInbound, true);
    assert.equal(pendingStatus.answeredForInboundId, false);
    assert.equal(pendingStatus.recoveredReply, null);

    // Simula persistencia fallida temporal: NO debe marcar la recuperación como completada
    geminiAvailable = true;
    const jobsBeforeDue = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    jobsBeforeDue[0].nextRunAt = new Date(Date.now() - 1000).toISOString();
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, jobsBeforeDue);

    const failingSaveDeps = buildExecutionDeps({
      store,
      conv,
      customer,
      messages,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
      persistOverride: async () => null,
    });
    const failedSaveCount = await processDueAiRecoveryJobs(DUMMY_PROVIDER, failingSaveDeps);
    assert.equal(failedSaveCount, 0);
    const afterFailedSaveState = await store.getConversationRecoveryState(conv.id);
    assert.equal(afterFailedSaveState.job?.status, 'pending');

    // Ahora Gemini y DB están sanos: la recuperación debe guardar UNA sola respuesta
    const jobsReady = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    jobsReady[0].nextRunAt = new Date(Date.now() - 1000).toISOString();
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, jobsReady);

    const workingDeps = buildExecutionDeps({
      store,
      conv,
      customer,
      messages,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
    });
    const recoveredCount = await processDueAiRecoveryJobs(DUMMY_PROVIDER, workingDeps);
    assert.equal(recoveredCount, 1);

    // Segunda ejecución de recovery NO debe duplicar la respuesta
    const duplicateRunCount = await processDueAiRecoveryJobs(DUMMY_PROVIDER, workingDeps);
    assert.equal(duplicateRunCount, 0);
    const directRepeat = await executeSingleRecoveryForConversation({
      conversationId: conv.id,
      deps: workingDeps,
    });
    assert.equal(directRepeat.alreadyAnswered, true);

    const inboundIdx = messages.findIndex((m) => m.id === inboundMsg.id);
    assert.ok(inboundIdx >= 0, 'Debe conservar el mensaje entrante original');
    const outboundAfterInbound = messages
      .slice(inboundIdx + 1)
      .filter((m) => m.direction === 'saliente');
    assert.equal(outboundAfterInbound.length, 1, 'Debe haber exactamente 1 respuesta visible');
    assert.equal(geminiSuccessCalls, 2); // 1 del intento con fallo de guardado + 1 del guardado exitoso

    // Estado final de /api/simulator/status libera 'recovering' -> 'success'
    const finalState = await store.getConversationRecoveryState(conv.id);
    const recoveredStatus = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: finalState.job,
      alert: finalState.alert,
      inboundMessageId: inboundMsg.id,
    });
    assert.equal(recoveredStatus.recoveryStatus, 'recovered');
    assert.equal(recoveredStatus.pendingInbound, false);
    assert.equal(recoveredStatus.answeredForInboundId, true);
    assert.equal(recoveredStatus.recoveredReply?.id, outboundAfterInbound[0].id);
  });

  // Escenario 2: HTTP 429 (RESOURCE_EXHAUSTED + Retry-After) -> recuperación y entrega única
  await test('Escenario 2 (HTTP 429 RESOURCE_EXHAUSTED + Retry-After): respeta Retry-After, recupera respuesta única y actualiza estado del simulador', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, messages } = makeSimulatorState({
      conversationId: 'conv-sim-429-s2',
      customerId: 'cust-sim-429-s2',
    });

    const inboundMsg: MessageRecord = {
      id: 'msg-in-429-1',
      conversationId: conv.id,
      customerId: customer.id,
      direction: 'entrante',
      sender: 'cliente',
      body: 'Hola, quiero información sobre el curso',
      waMessageId: 'sim_req:req-429-1',
      createdAt: '2026-12-08T10:05:00.000Z',
    };
    messages.push(inboundMsg);

    let geminiAvailable = false;
    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async () => {
            if (!geminiAvailable) {
              throw makeHttpError(429, '429 RESOURCE_EXHAUSTED', {
                headers: { 'Retry-After': '2' },
              });
            }
            return {
              text: makeValidGeminiJson(
                '¡Hola Laura! 💕 En nuestro *curso de postres en vaso* aprendes más de 40 recetas paso a paso. ¿Ya tienes experiencia o empezarías desde cero? 😊',
              ),
            } as never;
          },
        } as never,
      },
    };

    const fail429Result = await generateValidatedSalesReply(
      {
        product: PRODUCT,
        productPrices: [],
        history: messages
          .slice(0, 2)
          .map((m) => ({ direction: m.direction, sender: m.sender, body: m.body, status: m.status })),
        customerName: conv.customerName,
        customerCity: conv.customerCity,
        customerCountry: conv.customerCountry,
        currentStatus: conv.commercialStatus,
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        latestCustomerMessages: [inboundMsg.body],
        primaryModel: SETTINGS.primaryGeminiModel,
        fallbackModel: SETTINGS.fallbackGeminiModel,
      },
      hooks,
    );

    assert.equal(fail429Result.aiUnavailable, true);
    assert.equal(fail429Result.errorHttpStatus, 429);

    const adapter = createMemoryRecoveryStorage();
    const store = createRecoveryStore(adapter, { instanceId: 'srv-sim-429' });
    await enqueueSilentRecoveryForAiFailure({
      store,
      conv,
      source: 'simulator',
      aiResult: fail429Result,
      pendingMessagePreview: inboundMsg.body,
      inboundMessageIds: [inboundMsg.id],
      pendingMessages: [
        { id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! },
      ],
      primaryModel: SETTINGS.primaryGeminiModel,
      fallbackModel: SETTINGS.fallbackGeminiModel,
    });

    const outcome = resolveSimulatorMessageOutcome({
      aiResult: fail429Result,
      conversationId: conv.id,
      savedReply: null,
      recoveryQueued: true,
      failedInboundMessageId: inboundMsg.id,
    });
    assert.equal(outcome.nextChatStatus, 'recovering');
    assert.equal(outcome.technicalError, null);

    const stateQueued = await store.getConversationRecoveryState(conv.id);
    assert.equal(stateQueued.alert?.errorCode, 429);
    assert.ok(stateQueued.job && Date.parse(stateQueued.job.nextRunAt) >= Date.now());

    // Recupera cuando 429 desaparece
    geminiAvailable = true;
    const rawJobs = (await adapter.readSettingJson<AiRecoveryJobRecord[]>(RECOVERY_QUEUE_SETTINGS_KEY))!;
    rawJobs[0].nextRunAt = new Date(Date.now() - 1000).toISOString();
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, rawJobs);

    const deps = buildExecutionDeps({
      store,
      conv,
      customer,
      messages,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
    });
    const recoveredCount = await processDueAiRecoveryJobs(DUMMY_PROVIDER, deps);
    assert.equal(recoveredCount, 1);

    const stateAfter = await store.getConversationRecoveryState(conv.id);
    const statusAfter = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: stateAfter.job,
      alert: stateAfter.alert,
      inboundMessageId: inboundMsg.id,
    });
    assert.equal(statusAfter.recoveryStatus, 'recovered');
    assert.equal(statusAfter.pendingInbound, false);
    assert.equal(statusAfter.answeredForInboundId, true);
    assert.ok(statusAfter.recoveredReply);
    assert.equal(messages.filter((m) => m.id === inboundMsg.id).length, 1);
    assert.equal(
      messages.slice(messages.findIndex((m) => m.id === inboundMsg.id) + 1).length,
      1,
    );
  });

  // Escenario 3A: Reinicio del servidor con job bloqueado en 'processing' por instancia previa
  await test('Escenario 3A (Reinicio con job en processing): nueva instancia reclama de inmediato sin esperar 90s y entrega 1 respuesta', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, messages } = makeSimulatorState({
      conversationId: 'conv-sim-restart-3a',
      customerId: 'cust-sim-restart-3a',
    });

    const inboundMsg: MessageRecord = {
      id: 'msg-in-restart-3a',
      conversationId: conv.id,
      customerId: customer.id,
      direction: 'entrante',
      sender: 'cliente',
      body: 'Hola, quiero información sobre el curso',
      createdAt: '2026-12-08T10:10:00.000Z',
    };
    messages.push(inboundMsg);

    const nowIso = new Date().toISOString();
    const sharedAdapter = createMemoryRecoveryStorage({
      jobs: [
        {
          id: 'rec-crashed-old-srv',
          alertId: 'gerr-crashed-old-srv',
          conversationId: conv.id,
          customerId: customer.id,
          customerLabel: 'Laura',
          isSimulator: true,
          source: 'simulator',
          attempts: 1,
          maxAttempts: 5,
          status: 'processing',
          nextRunAt: nowIso,
          lastErrorCode: 503,
          lastErrorType: 'HTTP_503',
          lastErrorMessage: '503 UNAVAILABLE',
          modelUsed: SETTINGS.primaryGeminiModel,
          primaryModel: SETTINGS.primaryGeminiModel,
          fallbackModel: SETTINGS.fallbackGeminiModel,
          inboundMessageIds: [inboundMsg.id],
          pendingMessages: [
            { id: inboundMsg.id, body: inboundMsg.body, createdAt: inboundMsg.createdAt! },
          ],
          pendingMessagePreview: inboundMsg.body,
          processingStartedAt: nowIso, // Reciente (< 90s), pero de otra instancia
          processingInstanceId: 'srv-old-crashed',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });

    // Nueva instancia arranca tras reinicio con un instanceId distinto
    const newServerStore = createRecoveryStore(sharedAdapter, { instanceId: 'srv-new-boot' });
    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async () => ({
            text: makeValidGeminiJson(
              '¡Hola Laura! 💕 Claro que sí, te cuento sobre nuestro *curso de postres en vaso*. ¿Ya tienes experiencia o empezarías desde cero? 😊',
            ),
          }) as never,
        } as never,
      },
    };

    const deps = buildExecutionDeps({
      store: newServerStore,
      conv,
      customer,
      messages,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
    });

    const recoveredCount = await processDueAiRecoveryJobs(DUMMY_PROVIDER, deps);
    assert.equal(recoveredCount, 1);

    const stateAfter = await newServerStore.getConversationRecoveryState(conv.id);
    const statusAfter = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: stateAfter.job,
      alert: stateAfter.alert,
      inboundMessageId: inboundMsg.id,
    });
    assert.equal(statusAfter.recoveryStatus, 'recovered');
    assert.equal(statusAfter.answeredForInboundId, true);
    assert.equal(messages.filter((m) => m.direction === 'saliente').length, 2); // welcome + 1 recuperada
  });

  // Escenario 3B: Reinicio del servidor con mensaje entrante huérfano (antes de encolar)
  await test('Escenario 3B (Reinicio con mensaje huérfano sin job): reconcileOrphanedSimulatorInboundOnBoot encola, recupera y evita duplicados', async () => {
    clearGeminiModelVerificationCache();
    const { conv, customer, messages } = makeSimulatorState({
      conversationId: 'conv-sim-orphan-3b',
      customerId: 'cust-sim-orphan-3b',
    });

    const orphanInbound: MessageRecord = {
      id: 'msg-in-orphan-3b',
      conversationId: conv.id,
      customerId: customer.id,
      direction: 'entrante',
      sender: 'cliente',
      body: 'Hola, quiero información sobre el curso',
      createdAt: '2026-12-08T10:15:00.000Z',
    };
    messages.push(orphanInbound);

    const sharedAdapter = createMemoryRecoveryStorage();
    const newServerStore = createRecoveryStore(sharedAdapter, { instanceId: 'srv-new-orphan' });

    const hooks: GeminiRuntimeHooks = {
      skipModelListCache: true,
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
            ],
          }),
          generateContent: async () => ({
            text: makeValidGeminiJson(
              '¡Hola Laura! 💕 Qué alegría saludarte. Cuéntame, ¿ya has preparado postres antes o te gustaría aprender desde cero? 😊',
            ),
          }) as never,
        } as never,
      },
    };

    const executionDeps = buildExecutionDeps({
      store: newServerStore,
      conv,
      customer,
      messages,
      generateSalesReply: (input) => generateValidatedSalesReply(input, hooks),
    });

    const bootResult = await reconcileOrphanedSimulatorInboundOnBoot(DUMMY_PROVIDER, {
      executionDeps,
      getSimulatorConversation: async () => conv,
    });
    assert.equal(bootResult.reconciled, true);
    assert.equal(bootResult.recovered, true);

    // Una segunda llamada en arranque o scheduler NO debe duplicar
    const secondBoot = await reconcileOrphanedSimulatorInboundOnBoot(DUMMY_PROVIDER, {
      executionDeps,
      getSimulatorConversation: async () => conv,
    });
    assert.equal(secondBoot.reconciled, false);
    const dupJobs = await processDueAiRecoveryJobs(DUMMY_PROVIDER, executionDeps);
    assert.equal(dupJobs, 0);

    const orphanIdx = messages.findIndex((m) => m.id === orphanInbound.id);
    assert.ok(orphanIdx >= 0);
    const repliesAfter = messages.slice(orphanIdx + 1).filter((m) => m.direction === 'saliente');
    assert.equal(repliesAfter.length, 1);

    const stateAfter = await newServerStore.getConversationRecoveryState(conv.id);
    const statusAfter = buildSimulatorRecoveryStatus({
      conversationId: conv.id,
      recentMessages: messages,
      job: stateAfter.job,
      alert: stateAfter.alert,
      inboundMessageId: orphanInbound.id,
    });
    assert.equal(statusAfter.recoveryStatus, 'recovered');
    assert.equal(statusAfter.answeredForInboundId, true);
    assert.equal(statusAfter.recoveredReply?.id, repliesAfter[0].id);
  });

  console.log(`\nALL ${passed} SIMULATOR 503/429/RESTART E2E TESTS PASSED!`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
