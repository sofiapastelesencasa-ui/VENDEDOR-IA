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
  BACKGROUND_RECOVERY_DELAYS_MS,
  getBackgroundRecoveryDelayMs,
  MAX_BACKGROUND_RECOVERY_ATTEMPTS,
} from '../server/ai/geminiRecovery.ts';
import {
  createMemoryRecoveryStorage,
  createRecoveryStore,
} from '../server/ai/recoveryStore.ts';
import { generateValidatedSalesReply, type GeminiRuntimeHooks } from '../server/ai/salesEngine.ts';
import {
  enqueueSilentRecoveryForAiFailure,
  executeSingleRecoveryForConversation,
  processDueAiRecoveryJobs,
  triggerAdminRecoveryNow,
  type RecoveryExecutionDeps,
} from '../server/ai/silentRecoveryCoordinator.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const TEST_PRODUCT: ProductSheet = {
  id: 'prod-1',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender a preparar postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Ideal para emprender desde casa'],
  features: ['Más de 40 clases paso a paso', 'Acceso inmediato'],
  courseContent: 'Más de 40 clases paso a paso grabadas más una clase semanal en vivo por Zoom.',
  modules: ['Módulo 1: Bases y cremas', 'Módulo 2: Postres fríos en vaso'],
  bonuses: ['Recetario de coberturas', 'Guía de costos y precios'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Personas que quieren emprender desde casa',
  faq: ['Acceso de por vida'],
  objections: ['No tengo experiencia previa'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://pay.hotmart.com/TEST123',
  extraInfo: '',
};

const TEST_SETTINGS: PlatformSettings = {
  activeProductId: TEST_PRODUCT.id,
  debounceSeconds: 6,
  introDelayMinutes: 5,
  followup1Hours: 3,
  followup2Hours: 20,
  maxFollowups: 2,
  quietHoursStart: '21:00',
  quietHoursEnd: '08:00',
  quietHoursTimezone: 'America/Lima',
  primaryGeminiModel: 'gemini-3.1-flash-lite',
  fallbackGeminiModel: 'gemini-4-hydrogen',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: '¡Hola! ¿Cuál es tu nombre y ciudad?',
  autoReplyNonTextMessage: 'Por ahora solo leo texto.',
  sellerName: 'María',
  styleGuide: '',
  priceFlow: 'ask_first',
};

function makeHttpError(status: number, message: string, headers?: Record<string, string>) {
  const err = new Error(message) as Error & {
    status?: number;
    headers?: Record<string, string>;
  };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

function makeValidReplyJson(
  replyText = '¡Sí! El *curso de postres en vaso* incluye más de 40 clases paso a paso. ¿Te gustaría que te cuente los detalles? 😊',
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

function createFakeWhatsAppProvider(): {
  provider: WhatsAppProvider;
  sentTexts: Array<{ to: string; text: string }>;
  sentImages: Array<{ to: string; imageUrl: string; caption?: string }>;
  sentCta: Array<{ to: string; bodyText: string }>;
} {
  const sentTexts: Array<{ to: string; text: string }> = [];
  const sentImages: Array<{ to: string; imageUrl: string; caption?: string }> = [];
  const sentCta: Array<{ to: string; bodyText: string }> = [];
  const provider: WhatsAppProvider = {
    providerName: 'fake-whatsapp-test',
    isConfigured: () => true,
    getMissingCredentials: () => [],
    verifyWebhookSignature: () => ({ valid: true }),
    sendTextMessage: async (to, text) => {
      sentTexts.push({ to, text });
      return { sent: true, messageId: `wamid.txt.${sentTexts.length}` };
    },
    sendImageMessage: async (to, imageUrl, caption) => {
      sentImages.push({ to, imageUrl, caption });
      return { sent: true, messageId: `wamid.img.${sentImages.length}` };
    },
    sendCtaUrlMessage: async (payload) => {
      sentCta.push({ to: payload.to, bodyText: payload.bodyText });
      return { sent: true, messageId: `wamid.cta.${sentCta.length}` };
    },
  };
  return { provider, sentTexts, sentImages, sentCta };
}

function createHarness(params?: {
  geminiBehavior?: (input: AISalesTurnInput) => ReturnType<typeof generateValidatedSalesReply>;
  initialMessages?: MessageRecord[];
  initialStatus?: ConversationRecord['commercialStatus'];
}) {
  const storage = createMemoryRecoveryStorage();
  const store = createRecoveryStore(storage);
  const wa = createFakeWhatsAppProvider();

  const conv: ConversationRecord = {
    id: 'conv-silent-1',
    customerId: 'cust-silent-1',
    phone: '573001112233',
    customerName: 'Laura',
    customerCity: 'Bogotá',
    customerCountry: 'CO',
    productId: TEST_PRODUCT.id,
    commercialStatus: params?.initialStatus || 'interesado',
    aiActive: true,
    optOut: false,
    linkSent: false,
    welcomeSent: true,
    waitNoticeSent: false,
    priceFlow: 'ask_first',
    needsHuman: false,
    humanReason: '',
    lastCustomerMessageAt: new Date().toISOString(),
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

  const messages: MessageRecord[] = params?.initialMessages
    ? [...params.initialMessages]
    : [
        {
          id: 'm1',
          conversationId: conv.id,
          customerId: customer.id,
          direction: 'entrante',
          body: 'Hola',
          sender: 'cliente',
          status: 'received',
          createdAt: new Date(Date.now() - 120_000).toISOString(),
        },
        {
          id: 'm2',
          conversationId: conv.id,
          customerId: customer.id,
          direction: 'saliente',
          body: '¡Hola Laura! El *curso de postres en vaso* incluye ✅ Más de 40 clases paso a paso ✅ Acceso de por vida.',
          sender: 'ia',
          status: 'intro_info',
          createdAt: new Date(Date.now() - 100_000).toISOString(),
        },
        {
          id: 'm3',
          conversationId: conv.id,
          customerId: customer.id,
          direction: 'entrante',
          body: '¿Sirve si no tengo experiencia?',
          sender: 'cliente',
          status: 'received',
          createdAt: new Date(Date.now() - 30_000).toISOString(),
        },
      ];

  const humanEscalations: Array<{
    commercialStatus: ConversationRecord['commercialStatus'];
    needsHuman: boolean;
    humanReason: string;
  }> = [];

  const deps: RecoveryExecutionDeps = {
    store,
    async loadConversationContext() {
      return {
        activeProduct: TEST_PRODUCT,
        productPrices: [],
        settings: TEST_SETTINGS,
        conv: { ...conv },
        customer: { ...customer },
        recentMessages: [...messages],
        eligibleMedia: [],
        linkButtonMedia: null,
        maxMediaForTurn: 0,
      };
    },
    async generateSalesReply(input) {
      if (params?.geminiBehavior) {
        return params.geminiBehavior(input);
      }
      return generateValidatedSalesReply(input);
    },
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
      conv.commercialStatus = aiResult.suggestedStatus;
      return { sent: true, savedReply };
    },
    async persistSimulatorReply({ aiResult, conversation, customer: simCustomer }) {
      const savedReply: MessageRecord = {
        id: `m-sim-${messages.length + 1}`,
        conversationId: conversation.id,
        customerId: simCustomer.id,
        direction: 'saliente',
        body: aiResult.replyText,
        sender: 'ia',
        status: 'simulated',
        createdAt: new Date().toISOString(),
      };
      messages.push(savedReply);
      return savedReply;
    },
    async markHumanAttention({ commercialStatus, needsHuman, humanReason }) {
      conv.needsHuman = needsHuman;
      conv.humanReason = humanReason;
      conv.commercialStatus = commercialStatus;
      humanEscalations.push({ commercialStatus, needsHuman, humanReason });
    },
    async clearHumanAttentionIfRecovery() {
      if (conv.needsHuman && /Recuperaci[oó]n Gemini|Error Gemini/i.test(conv.humanReason || '')) {
        conv.needsHuman = false;
        conv.humanReason = '';
      }
    },
  };

  return { store, wa, conv, customer, messages, humanEscalations, deps };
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

  // Caso A: Simular error 503 de Gemini -> 0 mensajes de error al cliente
  await test('Caso A: Error 503 de Gemini produce 0 mensajes de error ni avisos visibles al cliente', async () => {
    const harness = createHarness();
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async () => undefined,
      jitterFn: () => 0,
      onErrorLogged: () => undefined,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            throw makeHttpError(503, '503 UNAVAILABLE: high demand');
          },
        } as never,
      },
    };

    const aiRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cómo son las clases?'],
        primaryModel: 'gemini-3.1-flash-lite',
        fallbackModel: '',
      },
      hooks,
    );

    assert.equal(aiRes.aiUnavailable, true);
    assert.equal(aiRes.replyText, '');
    assert.equal(aiRes.friendlyErrorMessage, undefined);

    await enqueueSilentRecoveryForAiFailure({
      store: harness.store,
      conv: harness.conv,
      source: 'whatsapp',
      aiResult: aiRes,
      pendingMessagePreview: '¿Cómo son las clases?',
    });

    assert.equal(harness.wa.sentTexts.length, 0);
    assert.equal(harness.wa.sentImages.length, 0);
    assert.equal(harness.wa.sentCta.length, 0);
    assert.equal(
      harness.messages.some((m) => m.direction === 'saliente' && /problema|segundito|inténtalo|error/i.test(m.body)),
      false,
    );
  });

  // Caso B: Reintentos automáticos inmediatos por modelo (máx. 3 intentos: 1s, 2s) y progresivos en segundo plano (15s, 30s, 60s, 120s)
  await test('Caso B: Reintentos automáticos inmediatos (1s, 2s) y progresivos (15s, 30s, 60s, 120s)', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      jitterFn: () => 0,
      onErrorLogged: () => undefined,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            throw makeHttpError(503, '503 UNAVAILABLE');
          },
        } as never,
      },
    };

    const aiRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Hola'],
        primaryModel: 'gemini-3.1-flash-lite',
        fallbackModel: '',
      },
      hooks,
    );

    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(aiRes.errorHttpStatus, 503);

    // Verificar escalado progresivo de reintentos en segundo plano
    assert.deepEqual([...BACKGROUND_RECOVERY_DELAYS_MS], [15_000, 30_000, 60_000, 120_000]);
    assert.equal(getBackgroundRecoveryDelayMs(0, undefined, () => 0), 15_000);
    assert.equal(getBackgroundRecoveryDelayMs(1, undefined, () => 0), 30_000);
    assert.equal(getBackgroundRecoveryDelayMs(2, undefined, () => 0), 60_000);
    assert.equal(getBackgroundRecoveryDelayMs(3, undefined, () => 0), 120_000);
  });

  // Caso C: Recuperación silenciosa en segundo plano entrega respuesta al cliente automáticamente
  await test('Caso C: Cuando Gemini se recupera tras fallo 503, el cliente recibe automáticamente la respuesta real', async () => {
    let shouldFailGemini = true;
    const harness = createHarness({
      geminiBehavior: async (input) =>
        generateValidatedSalesReply(input, {
          sleepFn: async () => undefined,
          jitterFn: () => 0,
          onErrorLogged: () => undefined,
          aiClientOverride: {
            models: {
              generateContent: async () => {
                if (shouldFailGemini) {
                  throw makeHttpError(503, '503 UNAVAILABLE');
                }
                return { text: makeValidReplyJson() } as never;
              },
            } as never,
          },
        }),
    });

    // Turno inicial falla con 503 -> se encola silenciosamente
    const firstTurnFail = await harness.deps.generateSalesReply({
      product: TEST_PRODUCT,
      productPrices: [],
      history: [],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['Soy Laura de Bogotá, ¿cómo son las clases?'],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: '',
    });
    assert.equal(firstTurnFail.aiUnavailable, true);

    await enqueueSilentRecoveryForAiFailure({
      store: harness.store,
      conv: harness.conv,
      source: 'whatsapp',
      aiResult: firstTurnFail,
      pendingMessagePreview: 'Soy Laura de Bogotá, ¿cómo son las clases?',
    });

    assert.equal(harness.wa.sentTexts.length, 0);
    let alerts = await harness.store.listErrorAlerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recoveryStatus, 'retrying');
    assert.equal(alerts[0].errorCode, 503);

    // Ahora Gemini vuelve a estar disponible y se dispara el job pendiente
    shouldFailGemini = false;
    const jobs = await harness.store.listRecoveryJobs();
    assert.equal(jobs.length, 1);
    const claimed = await harness.store.claimRecoveryJob(jobs[0].id);
    assert.ok(claimed);

    const outcome = await executeSingleRecoveryForConversation({
      conversationId: harness.conv.id,
      job: claimed,
      deps: harness.deps,
    });

    assert.equal(outcome.recovered, true);
    assert.equal(outcome.alreadyAnswered, false);
    assert.equal(harness.wa.sentTexts.length, 1);
    assert.ok(harness.wa.sentTexts[0].text.includes('curso de postres en vaso'));

    alerts = await harness.store.listErrorAlerts();
    assert.equal(alerts[0].recoveryStatus, 'recovered');
    assert.ok(alerts[0].recoveredAt);
  });

  // Caso D: El mensaje original del cliente y el historial nunca se pierden
  await test('Caso D: El mensaje original y mensajes posteriores se conservan íntegros hasta la recuperación', async () => {
    const capturedInputs: AISalesTurnInput[] = [];
    const harness = createHarness({
      geminiBehavior: async (input) => {
        capturedInputs.push(input);
        return generateValidatedSalesReply(input, {
          sleepFn: async () => undefined,
          aiClientOverride: {
            models: {
              generateContent: async () => ({ text: makeValidReplyJson() }) as never,
            } as never,
          },
        });
      },
    });

    // Cliente envía un segundo mensaje mientras el primero estaba pendiente de recuperación
    harness.messages.push({
      id: 'm4',
      conversationId: harness.conv.id,
      customerId: harness.customer.id,
      direction: 'entrante',
      body: '¿Y cuánto dura el acceso?',
      sender: 'cliente',
      status: 'received',
      createdAt: new Date().toISOString(),
    });

    const outcome = await triggerAdminRecoveryNow(harness.conv.id, harness.wa.provider, harness.deps);
    assert.equal(outcome.recovered, true);
    assert.equal(capturedInputs.length, 1);
    assert.deepEqual(capturedInputs[0].latestCustomerMessages, [
      '¿Sirve si no tengo experiencia?',
      '¿Y cuánto dura el acceso?',
    ]);
    assert.equal(capturedInputs[0].history.length, 2);
    assert.equal(harness.wa.sentTexts.length, 1);
  });

  // Caso E: No hay mensajes duplicados bajo concurrencia ni reintentos posteriores
  await test('Caso E: Cero respuestas duplicadas aunque concurran ejecuciones o reintentos posteriores', async () => {
    const harness = createHarness({
      geminiBehavior: async (input) =>
        generateValidatedSalesReply(input, {
          sleepFn: async () => undefined,
          aiClientOverride: {
            models: {
              generateContent: async () => {
                await new Promise((r) => setTimeout(r, 15));
                return { text: makeValidReplyJson() } as never;
              },
            } as never,
          },
        }),
    });

    const [out1, out2] = await Promise.all([
      triggerAdminRecoveryNow(harness.conv.id, harness.wa.provider, harness.deps),
      triggerAdminRecoveryNow(harness.conv.id, harness.wa.provider, harness.deps),
    ]);

    assert.equal(harness.wa.sentTexts.length, 1);
    assert.equal(out1.recovered, true);
    assert.equal(out2.recovered, true);
    assert.equal(out2.alreadyAnswered, true);

    // Un job vencido disparado después tampoco duplica
    const dueProcessed = await processDueAiRecoveryJobs(harness.wa.provider, harness.deps);
    assert.equal(dueProcessed, 0);
    assert.equal(harness.wa.sentTexts.length, 1);
  });

  // Caso F: Si Gemini sigue fallando tras agotar los reintentos, alerta al administrador y conserva recuperabilidad
  await test('Caso F: Si Gemini sigue fallando, se detiene tras el límite, alerta al admin y permite recuperación posterior', async () => {
    let keepFailing = true;
    const harness = createHarness({
      initialStatus: 'interesado',
      geminiBehavior: async (input) =>
        generateValidatedSalesReply(input, {
          sleepFn: async () => undefined,
          jitterFn: () => 0,
          onErrorLogged: () => undefined,
          aiClientOverride: {
            models: {
              generateContent: async () => {
                if (keepFailing) {
                  throw makeHttpError(503, '503 UNAVAILABLE');
                }
                return { text: makeValidReplyJson() } as never;
              },
            } as never,
          },
        }),
    });

    const initialFail = await harness.deps.generateSalesReply({
      product: TEST_PRODUCT,
      productPrices: [],
      history: [],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['¿Cómo son las clases?'],
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: '',
    });

    await enqueueSilentRecoveryForAiFailure({
      store: harness.store,
      conv: harness.conv,
      source: 'whatsapp',
      aiResult: initialFail,
      pendingMessagePreview: '¿Cómo son las clases?',
    });

    // Ejecutar los MAX_BACKGROUND_RECOVERY_ATTEMPTS (4) ciclos fallidos
    for (let attempt = 1; attempt <= MAX_BACKGROUND_RECOVERY_ATTEMPTS; attempt++) {
      const jobs = await harness.store.listRecoveryJobs();
      const job = jobs[0];
      assert.equal(job.status, 'pending');
      const claimed = await harness.store.claimRecoveryJob(job.id);
      assert.ok(claimed);

      const res = await executeSingleRecoveryForConversation({
        conversationId: harness.conv.id,
        job: claimed,
        deps: harness.deps,
      });
      assert.equal(res.recovered, false);
      assert.equal(res.exhausted, attempt === MAX_BACKGROUND_RECOVERY_ATTEMPTS);
    }

    // Nunca se envió nada al cliente
    assert.equal(harness.wa.sentTexts.length, 0);

    // No quedan jobs pendientes (evita bucles infinitos)
    const dueAfterExhaustion = await harness.store.getDuePendingRecoveryJobs(Date.now() + 999_999);
    assert.equal(dueAfterExhaustion.length, 0);

    // Alerta administrativa creada con código, timestamp, conversación, reintentos y estado failed
    const alerts = await harness.store.listErrorAlerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recoveryStatus, 'failed');
    assert.equal(alerts[0].errorCode, 503);
    assert.equal(alerts[0].conversationId, harness.conv.id);
    assert.ok(alerts[0].retryCount > MAX_BACKGROUND_RECOVERY_ATTEMPTS);
    assert.ok(alerts[0].createdAt);

    // Se marcó atención humana preservando commercialStatus ('interesado')
    assert.equal(harness.conv.needsHuman, true);
    assert.equal(harness.conv.commercialStatus, 'interesado');
    assert.equal(harness.humanEscalations.length, 1);
    assert.equal(harness.humanEscalations[0].commercialStatus, 'interesado');

    // Luego Gemini se restablece y el admin ejecuta reintento manual -> se recupera y limpia atención humana
    keepFailing = false;
    const manualOutcome = await triggerAdminRecoveryNow(
      harness.conv.id,
      harness.wa.provider,
      harness.deps,
    );
    assert.equal(manualOutcome.recovered, true);
    assert.equal(harness.wa.sentTexts.length, 1);
    assert.equal(harness.conv.needsHuman, false);

    const finalAlerts = await harness.store.listErrorAlerts();
    assert.equal(finalAlerts[0].recoveryStatus, 'recovered');
  });

  console.log(`\nALL ${passed} SILENT RECOVERY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
