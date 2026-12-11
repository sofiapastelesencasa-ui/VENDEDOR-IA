import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_STYLE_GUIDE,
  type AISalesTurnResult,
  type ConversationRecord,
  type CustomerRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductSheet,
  type ScheduledTaskRecord,
} from '../shared/types.ts';
import { resolveSimulatorMessageOutcome } from '../src/lib/simulatorResponse.ts';
import { validateSalesReply } from '../server/ai/validator.ts';
import { deriveCustomerMemoryFromConversation } from '../server/ai/customerMemory.ts';
import { dispatchAndPersistWhatsAppReply } from '../server/whatsapp/replyDispatcher.ts';
import { createMemoryRecoveryStorage, createRecoveryStore } from '../server/ai/recoveryStore.ts';
import { processSingleScheduledTask } from '../server/tasks/scheduler.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const PRODUCT_MANICURA: ProductSheet = {
  id: 'prod-manicura',
  name: 'Manicura Rusa y Esculpido Profesional',
  isActive: true,
  description: 'Curso práctico para dominar manicura rusa, esmaltado semipermanente y uñas acrílicas.',
  price: 29,
  previousPrice: 69,
  currency: 'USD',
  benefits: ['Domina técnicas limpias de salón', 'Atrae clientas recurrentes'],
  features: ['32 lecciones prácticas', 'Certificado incluido'],
  courseContent: '32 lecciones grabadas en alta definición sobre preparación de cutícula y estructura.',
  modules: ['Módulo 1: Bioseguridad y fresa', 'Módulo 2: Esmaltado y nivelación'],
  bonuses: ['Guía de insumos profesionales', 'Plantilla de agenda para clientas'],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
  targetAudience: 'Principiantes y manicuristas',
  faq: ['Acceso inmediato desde cualquier país'],
  objections: ['No tengo torno profesional aún'],
  testimonials: [],
  activePromotions: 'Descuento especial vigente',
  affiliateLink: 'https://go.hotmart.com/MANICURA999',
  extraInfo: '',
};

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para preparar y vender postres en vaso desde casa.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Recetas rentables para vender', 'Decoración de postres fríos'],
  features: ['Más de 40 clases paso a paso', 'Acceso de por vida'],
  courseContent: 'Más de 40 clases paso a paso sobre repostería rentable.',
  modules: ['Módulo 1: Cremas base y rellenos', 'Módulo 2: Empaque y conservación'],
  bonuses: ['Recetario de coberturas gourmet', 'Plantilla de costos de repostería'],
  guarantee: 'Garantía extendida de 30 días de satisfacción total',
  targetAudience: 'Emprendedores de repostería',
  faq: ['Acceso inmediato'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/POSTRES123',
  extraInfo: '',
};

const TEST_SETTINGS: PlatformSettings = {
  debounceSeconds: 4,
  introDelayMinutes: 5,
  followup1Hours: 6,
  followup2Hours: 23,
  maxFollowups: 2,
  quietHoursStart: '23:55',
  quietHoursEnd: '23:56',
  quietHoursTimezone: 'America/Lima',
  activeProductId: PRODUCT_MANICURA.id,
  autoReplyNonTextMessage: '',
  primaryGeminiModel: 'gemini-2.5-flash',
  fallbackGeminiModel: 'gemini-2.5-flash-lite',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: '¡Hola! 😊 ¿Cómo te llamas y desde qué ciudad nos escribes?',
  sellerName: 'María',
  styleGuide: DEFAULT_STYLE_GUIDE,
  priceFlow: 'ask_first',
};

function makeSuccessAiTurn(overrides: Partial<AISalesTurnResult> = {}): AISalesTurnResult {
  return {
    replyText: 'Respuesta de prueba.',
    suggestedStatus: 'en_conversacion',
    optOutDetected: false,
    linkIncluded: false,
    needsHumanReview: false,
    aiUnavailable: false,
    extractedCustomerName: undefined,
    extractedCustomerCity: undefined,
    extractedCustomerCountry: undefined,
    selectedMedia: null,
    selectedMediaItems: [],
    validatorPassed: true,
    validatorReasons: [],
    regenerated: false,
    modelUsed: 'gemini-2.5-flash',
    reasoning: 'OK',
    escalatedToHuman: false,
    attemptsLog: [],
    ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-audit-1',
    customerId: 'cust-audit-1',
    phone: '51999111222',
    customerName: 'Laura',
    customerCity: 'Lima',
    customerCountry: 'PE',
    commercialStatus: 'en_conversacion',
    productId: PRODUCT_MANICURA.id,
    aiActive: true,
    optOut: false,
    linkSent: false,
    needsHuman: false,
    humanReason: '',
    waitNoticeSent: false,
    welcomeSent: true,
    lastMessagePreview: '',
    isSimulator: false,
    lifecycleState: 'activa',
    priceFlow: 'ask_first',
    lastCustomerMessageAt: '2026-12-07T10:00:00.000Z',
    createdAt: '2026-12-07T09:50:00.000Z',
    updatedAt: '2026-12-07T10:00:00.000Z',
    ...overrides,
  };
}

function makeCustomer(overrides: Partial<CustomerRecord> = {}): CustomerRecord {
  return {
    id: 'cust-audit-1',
    phone: '51999111222',
    name: 'Laura',
    city: 'Lima',
    country: 'PE',
    commercialStatus: 'en_conversacion',
    interestedProductId: PRODUCT_MANICURA.id,
    aiActive: true,
    optOut: false,
    internalNotes: '',
    source: 'whatsapp',
    lastMessageAt: '2026-12-07T10:00:00.000Z',
    ...overrides,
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

  // 1. SIMULADOR
  await test('Fix 1 (Simulador): maneja res.aiResult === null y alreadyAnswered === true sin TypeError y recupera savedReply', () => {
    const recoveredMessage: MessageRecord = {
      id: 'msg-sim-reply-1',
      conversationId: 'conv-sim-1',
      customerId: 'cust-sim-1',
      direction: 'saliente',
      body: '¡Hola! Con gusto te ayudo con el curso.',
      sender: 'ia',
      status: 'sent',
      createdAt: '2026-12-07T10:01:00.000Z',
    };

    const outcomeWithReply = resolveSimulatorMessageOutcome({
      aiResult: null,
      conversationId: 'conv-sim-1',
      savedReply: recoveredMessage,
      alreadyAnswered: true,
    });
    assert.equal(outcomeWithReply.nextChatStatus, 'success');
    assert.equal(outcomeWithReply.technicalError, null);
    assert.equal(outcomeWithReply.preservePreviousInspection, true);
    assert.equal(outcomeWithReply.clearInput, true);
    assert.equal(outcomeWithReply.recoveredReply?.id, recoveredMessage.id);
    assert.equal(outcomeWithReply.alreadyAnswered, true);

    const outcomeAlreadyNoReply = resolveSimulatorMessageOutcome({
      aiResult: null,
      conversationId: 'conv-sim-1',
      savedReply: null,
      alreadyAnswered: true,
    });
    assert.equal(outcomeAlreadyNoReply.nextChatStatus, 'idle');
    assert.equal(outcomeAlreadyNoReply.technicalError, null);
    assert.equal(outcomeAlreadyNoReply.preservePreviousInspection, true);
    assert.equal(outcomeAlreadyNoReply.clearInput, true);

    const outcomeUnexpectedNull = resolveSimulatorMessageOutcome({
      aiResult: null,
      conversationId: 'conv-sim-1',
      savedReply: null,
      alreadyAnswered: false,
    });
    assert.equal(outcomeUnexpectedNull.nextChatStatus, 'idle');
    assert.ok(outcomeUnexpectedNull.technicalError);
  });

  // 2. AISLAMIENTO MULTIPRODUCTO
  await test('Fix 2 (Aislamiento multiproducto): rechaza garantía incorrecta (30 días vs 7 días) y bonos/beneficios de otro curso sin nombrar el otro curso', () => {
    const wrongGuaranteeDays = validateSalesReply({
      replyText: '¡Excelente elección! Tienes 30 días de garantía para probar el curso sin riesgo 😊',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Tiene garantía el curso de manicura?'],
    });
    assert.equal(wrongGuaranteeDays.valid, false);
    assert.ok(wrongGuaranteeDays.reasons.some((r) => /garant[ií]a/i.test(r)));

    const wrongBonusWithoutOtherName = validateSalesReply({
      replyText:
        'Además de las clases prácticas, te llevas el *Recetario de coberturas gourmet* para que empieces hoy mismo 😊',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué bonos incluye el curso de manicura?'],
    });
    assert.equal(wrongBonusWithoutOtherName.valid, false);
    assert.ok(wrongBonusWithoutOtherName.reasons.some((r) => /otro producto/i.test(r)));

    const wrongBenefitTokensWithoutOtherName = validateSalesReply({
      replyText:
        'Aprenderás sobre cremas base, rellenos y empaque con conservación profesional para tu negocio 😊',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué módulos trae?'],
    });
    assert.equal(wrongBenefitTokensWithoutOtherName.valid, false);
    assert.ok(wrongBenefitTokensWithoutOtherName.reasons.some((r) => /otro producto/i.test(r)));

    const validActiveReply = validateSalesReply({
      replyText:
        'El curso incluye *Guía de insumos profesionales*, *Plantilla de agenda para clientas* y tienes *7 días de garantía* en Hotmart 😊 ¿Te gustaría revisar los precios sin compromiso?',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué bonos y garantía tiene el curso de manicura?'],
    });
    assert.equal(validActiveReply.valid, true, validActiveReply.reasons.join(' | '));
  });

  // 3. ENVÍO PARCIAL
  await test('Fix 3 (Envío parcial): preserva paso 1, marca atención humana, deja presentación incompleta y evita reenviar paso 1 al reintentar', async () => {
    const conv = makeConversation();
    const inboundMsg: MessageRecord = {
      id: 'msg-in-1',
      conversationId: conv.id,
      customerId: conv.customerId,
      direction: 'entrante',
      body: 'Hola, quiero info del curso de manicura',
      sender: 'cliente',
      createdAt: '2026-12-07T10:00:00.000Z',
    };

    const step1 = '¡Hola Laura! ✨ Nuestro curso tiene 32 lecciones:\n✅ Bioseguridad y fresa\n✅ Esmaltado y nivelación';
    const step2 = 'También incluye bonos especiales:\n🎁 Guía de insumos profesionales';
    const step3 = '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊';

    const storedMessages: MessageRecord[] = [inboundMsg];
    const humanAlerts: Array<{ needsHuman: boolean; humanReason: string }> = [];
    let scheduledFollowups = 0;

    let failStep2 = true;
    const sentTextsAttempt1: string[] = [];

    const mockProviderAttempt1: WhatsAppProvider = {
      providerName: 'mock',
      isConfigured: () => true,
      getMissingCredentials: () => [],
      verifyWebhookSignature: () => ({ valid: true }),
      async sendTextMessage(_to, body) {
        sentTextsAttempt1.push(body);
        if (failStep2 && body === step2) {
          return { sent: false, error: 'WhatsApp HTTP 500 al enviar paso 2' };
        }
        return { sent: true, messageId: `wamid_step_${sentTextsAttempt1.length}` };
      },
      async sendImageMessage() {
        return { sent: true, messageId: 'wamid_img' };
      },
      async sendCtaUrlMessage() {
        return { sent: true, messageId: 'wamid_cta' };
      },
    };

    const fakeMemoryRef = {
      current: deriveCustomerMemoryFromConversation({
        customerId: conv.customerId,
        customerName: 'Laura',
        customerCountry: 'PE',
        productId: PRODUCT_MANICURA.id,
        productName: PRODUCT_MANICURA.name,
        commercialStatus: 'en_conversacion',
        linkSent: false,
        messages: storedMessages,
      }),
    };

    const sharedDeps = {
      presentationGapMs: 0,
      getRecentMessages: async () => [...storedMessages],
      saveMessageAndTouchConversation: async (params: Parameters<typeof import('../server/db/repository.ts').saveMessageAndTouchConversation>[0]) => {
        const rec: MessageRecord = {
          id: `msg-out-${storedMessages.length + 1}`,
          conversationId: params.conversationId,
          customerId: params.customerId,
          direction: params.direction,
          body: params.body,
          waMessageId: params.waMessageId,
          sender: params.sender,
          status: params.status,
          createdAt: params.createdAtIso || new Date().toISOString(),
        };
        storedMessages.push(rec);
        fakeMemoryRef.current = deriveCustomerMemoryFromConversation({
          existingMemory: fakeMemoryRef.current,
          customerId: params.customerId,
          customerName: 'Laura',
          customerCountry: 'PE',
          productId: PRODUCT_MANICURA.id,
          productName: PRODUCT_MANICURA.name,
          commercialStatus: params.commercialStatus,
          linkSent: false,
          messages: storedMessages,
          presentationIncomplete: params.presentationIncomplete,
        });
        return rec;
      },
      markConversationHumanAttention: async (params: { needsHuman: boolean; humanReason: string }) => {
        humanAlerts.push({ needsHuman: params.needsHuman, humanReason: params.humanReason });
      },
      recordConversationMediaError: async () => undefined,
      recordMediaSend: async () => undefined,
      recordResponseTiming: () => undefined,
      scheduleFollowupTasksForCustomer: async () => {
        scheduledFollowups += 1;
      },
      cancelAllPendingTasksForCustomer: async () => undefined,
    };

    const aiResult = makeSuccessAiTurn({
      replyText: [step1, step2, step3].join('\n\n'),
      presentationMessages: [{ text: step1 }, { text: step2 }, { text: step3 }],
    });

    const partialOutcome = await dispatchAndPersistWhatsAppReply({
      provider: mockProviderAttempt1,
      conv,
      aiResult,
      settings: TEST_SETTINGS,
      within24hWindow: true,
      maxMediaForTurn: 0,
      debounceMs: 0,
      dbReadMs: 0,
      productId: PRODUCT_MANICURA.id,
      productConfirmed: true,
      existingMessages: storedMessages,
      deps: sharedDeps as never,
    });

    // Stopped at step 2; step 3 was NOT attempted; step 1 preserved; human alert generated; introInfoSent remains false
    assert.equal(partialOutcome.sent, false);
    assert.equal(partialOutcome.partialFailure, true);
    assert.equal(partialOutcome.failedStepIndex, 1);
    assert.equal(partialOutcome.sentStepsCount, 1);
    assert.deepEqual(sentTextsAttempt1, [step1, step2]);
    assert.equal(storedMessages.filter((m) => m.direction === 'saliente').length, 1);
    assert.equal(storedMessages[1].body, step1);
    assert.equal(storedMessages[1].status, 'sent');
    assert.equal(humanAlerts.length, 1);
    assert.equal(humanAlerts[0].needsHuman, true);
    assert.match(humanAlerts[0].humanReason, /paso 2\/3/i);
    assert.equal(scheduledFollowups, 0);
    assert.equal(fakeMemoryRef.current.introInfoSent, false);
    assert.equal(fakeMemoryRef.current.presentationIncomplete, true);

    // Even a subsequent memory sync without passing presentationIncomplete keeps introInfoSent = false
    const rederivedMemory = deriveCustomerMemoryFromConversation({
      existingMemory: fakeMemoryRef.current,
      customerId: conv.customerId,
      customerName: 'Laura',
      customerCountry: 'PE',
      productId: PRODUCT_MANICURA.id,
      productName: PRODUCT_MANICURA.name,
      commercialStatus: 'en_conversacion',
      linkSent: false,
      messages: storedMessages,
    });
    assert.equal(rederivedMemory.introInfoSent, false);

    // Retry when WhatsApp recovers: must skip step 1 and send ONLY step 2 and step 3
    failStep2 = false;
    const sentTextsAttempt2: string[] = [];
    const mockProviderAttempt2: WhatsAppProvider = {
      ...mockProviderAttempt1,
      async sendTextMessage(_to, body) {
        sentTextsAttempt2.push(body);
        return { sent: true, messageId: `wamid_retry_${sentTextsAttempt2.length}` };
      },
    };

    const retryOutcome = await dispatchAndPersistWhatsAppReply({
      provider: mockProviderAttempt2,
      conv,
      aiResult,
      settings: TEST_SETTINGS,
      within24hWindow: true,
      maxMediaForTurn: 0,
      debounceMs: 0,
      dbReadMs: 0,
      productId: PRODUCT_MANICURA.id,
      productConfirmed: true,
      existingMessages: storedMessages,
      deps: sharedDeps as never,
    });

    assert.equal(retryOutcome.sent, true);
    assert.equal(retryOutcome.sentStepsCount, 3);
    assert.deepEqual(sentTextsAttempt2, [step2, step3]);
    assert.equal(storedMessages.filter((m) => m.direction === 'saliente').length, 3);
    assert.equal(scheduledFollowups, 1);
    assert.equal(fakeMemoryRef.current.introInfoSent, true);
    assert.equal(fakeMemoryRef.current.presentationIncomplete, false);
  });

  // 4. ORDEN CRONOLÓGICO Y SEGUIMIENTOS
  await test('Fix 4a (Ordenación secundaria por id): getRecentMessages y consultas de mensajes en repository.ts ordenan por created_at e id', async () => {
    const repoSource = await fs.readFile(path.resolve('server/db/repository.ts'), 'utf8');
    const getRecentSectionMatch = repoSource.match(
      /export async function getRecentMessages[\s\S]*?return \(data as MessageRow\[\]\)\.reverse\(\)\.map\(mapMessage\);/,
    );
    assert.ok(getRecentSectionMatch, 'Debe existir getRecentMessages en repository.ts');
    assert.match(
      getRecentSectionMatch[0],
      /\.order\('created_at',\s*\{\s*ascending:\s*false\s*\}\)\s*\.order\('id',\s*\{\s*ascending:\s*false\s*\}\)/,
    );

    const webhookCtxSectionMatch = repoSource.match(
      /export async function getWebhookTurnContext[\s\S]*?\.limit\(limit\),/,
    );
    assert.ok(webhookCtxSectionMatch, 'Debe existir getWebhookTurnContext en repository.ts');
    assert.match(
      webhookCtxSectionMatch[0],
      /\.order\('created_at',\s*\{\s*ascending:\s*false\s*\}\)\s*\.order\('id',\s*\{\s*ascending:\s*false\s*\}\)/,
    );
  });

  await test('Fix 4b (Scheduler followup_1/followup_2): bloquea seguimiento si hay mensaje entrante sin responder o job activo en ai_recovery_queue', async () => {
    const conv = makeConversation();
    const customer = makeCustomer();
    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();

    const makeTask = (taskType: 'followup_1' | 'followup_2'): ScheduledTaskRecord => ({
      id: `task-${taskType}-1`,
      customerId: customer.id,
      conversationId: conv.id,
      taskType,
      runAt: new Date(Date.now() - 1000).toISOString(),
      status: 'pending',
      attempts: 0,
    });

    const noopProvider: WhatsAppProvider = {
      providerName: 'mock',
      isConfigured: () => true,
      getMissingCredentials: () => [],
      verifyWebhookSignature: () => ({ valid: true }),
      async sendTextMessage() {
        throw new Error('No debe enviar WhatsApp cuando el seguimiento está bloqueado');
      },
      async sendImageMessage() {
        throw new Error('No debe enviar imagen');
      },
      async sendCtaUrlMessage() {
        throw new Error('No debe enviar CTA');
      },
    };

    // Case A: Unanswered inbound customer message exists
    let generateFollowupCalls = 0;
    const finalizedOutcomes: string[] = [];
    const memoryRecoveryStore = createRecoveryStore(createMemoryRecoveryStorage());

    const unansweredRes = await processSingleScheduledTask(makeTask('followup_1'), noopProvider, {
      ignoreQuietHoursCheck: true,
      deps: {
        claimScheduledTaskAtomically: async (t) => ({ ...t, status: 'processing', attempts: 1 }),
        getMultiProductRuntimeCatalog: async () => ({
          activeProduct: PRODUCT_MANICURA,
          allProducts: [PRODUCT_MANICURA],
          activeCatalog: [PRODUCT_MANICURA],
          allPrices: [],
          settings: TEST_SETTINGS,
        }),
        getScheduledTaskExecutionContext: async () => ({
          customer,
          conversation: conv,
          messages: [
            {
              id: 'm1',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'entrante',
              sender: 'cliente',
              body: 'Hola',
              createdAt: pastIso,
            },
            {
              id: 'm2',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'saliente',
              sender: 'ia',
              body: '¡Hola! ¿En qué te ayudo?',
              createdAt: pastIso,
            },
            {
              id: 'm3',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'entrante',
              sender: 'cliente',
              body: '¿Cuánto cuesta en soles?',
              createdAt: pastIso,
            },
          ],
          alreadySentIntroInfo: false,
          customerMemory: null,
        }),
        markScheduledTaskFinalStatus: async (p) => {
          finalizedOutcomes.push(p.outcome);
        },
        generateFollowupMessage: async () => {
          generateFollowupCalls += 1;
          return makeSuccessAiTurn();
        },
        recoveryStore: memoryRecoveryStore,
      },
    });

    assert.equal(unansweredRes.executed, false);
    assert.equal(generateFollowupCalls, 0);
    assert.deepEqual(finalizedOutcomes, ['cancelled']);

    // Case B: No unanswered inbound, BUT active job exists in ai_recovery_queue
    const activeJobStorage = createMemoryRecoveryStorage({
      jobs: [
        {
          id: 'rec-active-1',
          alertId: 'gerr-1',
          conversationId: conv.id,
          customerId: customer.id,
          customerLabel: 'Laura',
          isSimulator: false,
          source: 'whatsapp',
          attempts: 1,
          maxAttempts: 4,
          status: 'pending',
          nextRunAt: nowIso,
          lastErrorCode: 503,
          lastErrorType: 'SERVICE_UNAVAILABLE',
          lastErrorMessage: '503',
          modelUsed: 'gemini-2.5-flash',
          pendingMessagePreview: '¿Cuánto cuesta?',
          createdAt: pastIso,
          updatedAt: nowIso,
        },
      ],
    });
    const activeRecoveryStore = createRecoveryStore(activeJobStorage);
    const finalizedWithQueue: string[] = [];

    const queuedRes = await processSingleScheduledTask(makeTask('followup_2'), noopProvider, {
      ignoreQuietHoursCheck: true,
      deps: {
        claimScheduledTaskAtomically: async (t) => ({ ...t, status: 'processing', attempts: 1 }),
        getMultiProductRuntimeCatalog: async () => ({
          activeProduct: PRODUCT_MANICURA,
          allProducts: [PRODUCT_MANICURA],
          activeCatalog: [PRODUCT_MANICURA],
          allPrices: [],
          settings: TEST_SETTINGS,
        }),
        getScheduledTaskExecutionContext: async () => ({
          customer,
          conversation: conv,
          messages: [
            {
              id: 'm1',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'entrante',
              sender: 'cliente',
              body: 'Hola',
              createdAt: pastIso,
            },
            {
              id: 'm2',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'saliente',
              sender: 'ia',
              body: '¡Hola! Aquí tienes la información.',
              createdAt: nowIso,
            },
          ],
          alreadySentIntroInfo: false,
          customerMemory: null,
        }),
        markScheduledTaskFinalStatus: async (p) => {
          finalizedWithQueue.push(p.outcome);
        },
        generateFollowupMessage: async () => {
          generateFollowupCalls += 1;
          return makeSuccessAiTurn();
        },
        recoveryStore: activeRecoveryStore,
      },
    });

    assert.equal(queuedRes.executed, false);
    assert.equal(generateFollowupCalls, 0);
    assert.deepEqual(finalizedWithQueue, ['cancelled']);

    // Case C: Answered inbound and NO active recovery job -> executes followup_1 cleanly
    const sentFollowups: string[] = [];
    const okProvider: WhatsAppProvider = {
      ...noopProvider,
      async sendTextMessage(_to, body) {
        sentFollowups.push(body);
        return { sent: true, messageId: 'wamid_fu_1' };
      },
    };
    const finalizedOk: string[] = [];
    const okRes = await processSingleScheduledTask(makeTask('followup_1'), okProvider, {
      ignoreQuietHoursCheck: true,
      deps: {
        claimScheduledTaskAtomically: async (t) => ({ ...t, status: 'processing', attempts: 1 }),
        getMultiProductRuntimeCatalog: async () => ({
          activeProduct: PRODUCT_MANICURA,
          allProducts: [PRODUCT_MANICURA],
          activeCatalog: [PRODUCT_MANICURA],
          allPrices: [],
          settings: TEST_SETTINGS,
        }),
        getScheduledTaskExecutionContext: async () => ({
          customer,
          conversation: conv,
          messages: [
            {
              id: 'm1',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'entrante',
              sender: 'cliente',
              body: 'Hola',
              createdAt: pastIso,
            },
            {
              id: 'm2',
              conversationId: conv.id,
              customerId: customer.id,
              direction: 'saliente',
              sender: 'ia',
              body: '¡Hola! ¿Te gustaría revisar los precios sin compromiso?',
              createdAt: pastIso,
            },
          ],
          alreadySentIntroInfo: true,
          customerMemory: null,
        }),
        markScheduledTaskFinalStatus: async (p) => {
          finalizedOk.push(p.outcome);
        },
        saveMessageAndTouchConversation: async (p) => ({
          id: 'msg-fu-1',
          conversationId: p.conversationId,
          customerId: p.customerId,
          direction: p.direction,
          body: p.body,
          sender: p.sender,
          status: p.status,
          createdAt: nowIso,
        }),
        hasPendingFollowupsForCustomer: async () => true,
        recordResponseTiming: (entry) => ({
          ...entry,
          id: 'timing-1',
          createdAt: nowIso,
          slowestStep: 'gemini',
          exceeded20s: false,
        }),
        generateFollowupMessage: async () =>
          makeSuccessAiTurn({
            replyText: 'Hola Laura 😊 ¿Pudiste revisar la info del curso o te quedó alguna duda?',
          }),
        recoveryStore: memoryRecoveryStore,
      },
    });

    assert.equal(okRes.executed, true);
    assert.equal(sentFollowups.length, 1);
    assert.deepEqual(finalizedOk, ['completed']);
  });

  console.log(`\nALL ${passed} AUDIT FIX TESTS PASSED!`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
