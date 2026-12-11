import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type CustomerMemoryRecord,
  type MediaSendRecord,
  type MessageRecord,
  type ProductMediaRecord,
  type ProductSheet,
} from '../shared/types.ts';
import {
  buyingStageToCommercialStatus,
  computeConversationLifecycleState,
  computeTimeSinceLastInboundHours,
  deriveCustomerMemoryFromConversation,
  detectBuyingStage,
  detectPurchaseReport,
  isReturningGreetingOnly,
  sanitizeCustomerMemory,
} from '../server/ai/customerMemory.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import { validateMediaSelection, validateSalesReply } from '../server/ai/validator.ts';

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
  bonuses: ['Recetario de coberturas', 'Guía de costos y precios', 'Etiquetas listas para imprimir'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Personas que quieren emprender desde casa',
  faq: ['Acceso de por vida'],
  objections: ['No tengo experiencia previa'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/X99999999A',
  extraInfo: '',
};

const GUARANTEE_MEDIA: ProductMediaRecord = {
  id: 'media-garantia-1',
  productId: 'prod-1',
  purpose: 'garantia',
  title: 'Garantía 7 días Hotmart',
  imageUrl: 'https://cdn.example.com/garantia-7-dias.jpg',
  caption: '',
  whenToSend: 'Cuando se expliquen los 7 días de garantía',
  isActive: true,
  sortOrder: 1,
};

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

  await test('Aislamiento estricto de memoria por cliente (cust-A vs cust-B nunca se mezclan)', () => {
    const memA = deriveCustomerMemoryFromConversation({
      customerId: 'cust-A',
      customerName: 'Laura',
      customerCountry: 'PE',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'interesado',
      linkSent: false,
      messages: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola, soy Laura de Perú. ¿Cuánto cuesta y se puede pagar en cuotas?' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola Laura! En Perú tenemos opciones de 2 cuotas de S/ 35.00. Además tienes *7 días de garantía* para probarlo con tranquilidad ✅', status: 'normal' },
        { direction: 'saliente', sender: 'ia', body: '', status: `image:${GUARANTEE_MEDIA.id}` },
      ],
      mediaSends: [{ customerId: 'cust-A', mediaId: GUARANTEE_MEDIA.id, sentAt: '2026-12-01T10:02:25Z' }],
      productMedia: [GUARANTEE_MEDIA],
    });

    const memB = deriveCustomerMemoryFromConversation({
      customerId: 'cust-B',
      customerName: 'Carlos',
      customerCountry: 'MX',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'nuevo_contacto',
      linkSent: false,
      messages: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola buenas tardes, no tengo experiencia, es muy caro?' },
      ],
      mediaSends: [{ customerId: 'cust-A', mediaId: GUARANTEE_MEDIA.id, sentAt: '2026-12-01T10:02:25Z' }],
      productMedia: [GUARANTEE_MEDIA],
    });

    assert.equal(memA.customerId, 'cust-A');
    assert.equal(memA.confirmedCountry, 'PE');
    assert.equal(memA.receivedGuaranteeExplanation, true);
    assert.equal(memA.receivedGuaranteeImage, true);
    assert.equal(memA.paymentMethodsExplained, true);
    assert.ok(memA.askedQuestions.includes('Pagos en cuotas'));

    assert.equal(memB.customerId, 'cust-B');
    assert.equal(memB.confirmedCountry, 'MX');
    assert.equal(memB.receivedGuaranteeExplanation, false);
    assert.equal(memB.receivedGuaranteeImage, false);
    assert.equal(memB.paymentMethodsExplained, false);
    assert.ok(memB.objections.includes('Objeción de precio o presupuesto'));
    assert.ok(memB.objections.includes('Duda por falta de experiencia previa'));

    // sanitizeCustomerMemory rejects cross-customer payload
    assert.equal(sanitizeCustomerMemory(memA, 'cust-B'), null);
    assert.equal(sanitizeCustomerMemory(memA, 'cust-A')?.confirmedCountry, 'PE');
  });

  await test('Derivación incremental de memoria: nombre, país, precio/promo, garantía, imagen, enlace y último punto', () => {
    const msgs: MessageRecord[] = [
      { id: 'm1', conversationId: 'c1', customerId: 'cust-1', direction: 'entrante', sender: 'cliente', body: 'Hola, quiero info', createdAt: '2026-12-01T10:00:00Z' },
      { id: 'm2', conversationId: 'c1', customerId: 'cust-1', direction: 'saliente', sender: 'ia', body: '¡Hola! Soy María 😊 Gracias por comunicarte. ¿Me compartes tu nombre y desde qué ciudad nos escribes?', status: 'welcome_message', createdAt: '2026-12-01T10:00:05Z' },
      { id: 'm3', conversationId: 'c1', customerId: 'cust-1', direction: 'entrante', sender: 'cliente', body: 'Soy Andrea de Colombia, ¿cuánto cuesta?', createdAt: '2026-12-01T10:02:00Z' },
      { id: 'm4', conversationId: 'c1', customerId: 'cust-1', direction: 'saliente', sender: 'ia', body: 'Curso 100 % online ✅\nMás de 40 clases paso a paso ✅\nAprende desde cero ✅', status: 'intro_info', createdAt: '2026-12-01T10:02:10Z' },
      { id: 'm5', conversationId: 'c1', customerId: 'cust-1', direction: 'saliente', sender: 'ia', body: 'Ahora está en promoción por solo *19 dólares*. Antes costaba US$ 49.90 dólares.\n\nAdemás tienes *7 días de garantía* para probarlo con tranquilidad ✅\n\n¿Te gustaría que te ayude con tu inscripción?', status: 'normal', createdAt: '2026-12-01T10:02:20Z' },
      { id: 'm6', conversationId: 'c1', customerId: 'cust-1', direction: 'saliente', sender: 'ia', body: '', status: `image:${GUARANTEE_MEDIA.id}`, createdAt: '2026-12-01T10:02:25Z' },
    ];

    const step1Mem = deriveCustomerMemoryFromConversation({
      customerId: 'cust-1',
      customerName: 'Andrea',
      customerCountry: 'CO',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'interesado',
      linkSent: false,
      messages: msgs,
      mediaSends: [{ customerId: 'cust-1', mediaId: GUARANTEE_MEDIA.id }] as MediaSendRecord[],
      productMedia: [GUARANTEE_MEDIA],
    });

    assert.equal(step1Mem.name, 'Andrea');
    assert.equal(step1Mem.confirmedCountry, 'CO');
    assert.equal(step1Mem.welcomeSent, true);
    assert.equal(step1Mem.introInfoSent, true);
    assert.equal(step1Mem.receivedPriceAndPromo, true);
    assert.equal(step1Mem.receivedGuaranteeExplanation, true);
    assert.equal(step1Mem.receivedGuaranteeImage, true);
    assert.equal(step1Mem.receivedEnrollmentLink, false);
    assert.equal(step1Mem.buyingStage, 'evaluando');
    assert.equal(step1Mem.lastAssistantQuestion, '¿Te gustaría que te ayude con tu inscripción?');

    // Customer updates country later & requests enrollment link
    const step2Msgs: MessageRecord[] = [
      ...msgs,
      { id: 'm7', conversationId: 'c1', customerId: 'cust-1', direction: 'entrante', sender: 'cliente', body: 'Sí, pero ahora estoy en Chile. Envíame el enlace para inscribirme', createdAt: '2026-12-01T18:05:00Z' },
      { id: 'm8', conversationId: 'c1', customerId: 'cust-1', direction: 'saliente', sender: 'ia', body: 'Aquí tienes el enlace 🔗 https://go.hotmart.com/X99999999A', status: 'cta_url', createdAt: '2026-12-01T18:05:10Z' },
    ];

    const step2Mem = deriveCustomerMemoryFromConversation({
      existingMemory: step1Mem,
      customerId: 'cust-1',
      customerName: 'Andrea',
      customerCountry: 'CL',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'enlace_enviado',
      linkSent: true,
      messages: step2Msgs,
      productMedia: [GUARANTEE_MEDIA],
      expressedPurchaseIntentThisTurn: true,
    });

    assert.equal(step2Mem.confirmedCountry, 'CL');
    assert.equal(step2Mem.receivedEnrollmentLink, true);
    assert.equal(step2Mem.expressedPurchaseIntent, true);
    assert.equal(step2Mem.buyingStage, 'enlace_enviado');
    assert.equal(step2Mem.lastConversationPoint, 'Se envió el enlace oficial de inscripción de Hotmart');
  });

  await test('Etapas de compra distinguen compra_reportada de compra_confirmada sin falsos positivos', () => {
    assert.equal(detectPurchaseReport(['¿Cómo puedo pagar?']), false);
    assert.equal(detectPurchaseReport(['Quiero pagar en cuotas']), false);
    assert.equal(detectPurchaseReport(['Ya pagué, te envío el comprobante']), true);
    assert.equal(detectPurchaseReport(['Listo, ya me inscribí en Hotmart!']), true);

    const reportedStage = detectBuyingStage({
      commercialStatus: 'enlace_enviado',
      linkSent: true,
      receivedEnrollmentLink: true,
      receivedPriceAndPromo: true,
      expressedPurchaseIntent: true,
      objections: [],
      askedQuestions: [],
      inboundMessages: ['Ya realicé el pago hace un momento'],
      interactionCount: 4,
    });
    assert.equal(reportedStage, 'compra_reportada');
    assert.equal(
      buyingStageToCommercialStatus('compra_reportada', 'enlace_enviado'),
      'compra_reportada',
    );

    const confirmedStage = detectBuyingStage({
      commercialStatus: 'compra_confirmada',
      linkSent: true,
      receivedEnrollmentLink: true,
      receivedPriceAndPromo: true,
      expressedPurchaseIntent: true,
      objections: [],
      askedQuestions: [],
      inboundMessages: ['Gracias'],
      interactionCount: 5,
    });
    assert.equal(confirmedStage, 'compra_confirmada');
  });

  await test('Validador bloquea bienvenida repetida, re-preguntar nombre, repetir garantía/imagen y falsa confirmación de compra', () => {
    const memory: CustomerMemoryRecord = {
      customerId: 'cust-val',
      name: 'Sofía',
      confirmedCountry: 'CO',
      interestedProductId: TEST_PRODUCT.id,
      interestedProductName: TEST_PRODUCT.name,
      buyingStage: 'evaluando',
      commercialStatus: 'interesado',
      askedQuestions: ['Precio y promoción'],
      receivedInfo: ['Mensaje de bienvenida', 'Presentación general del curso y beneficios', 'Precio y promoción', 'Explicación de garantía (7 días)', 'Imagen oficial de garantía'],
      objections: [],
      receivedPriceAndPromo: true,
      receivedGuaranteeExplanation: true,
      receivedGuaranteeImage: true,
      receivedEnrollmentLink: false,
      expressedPurchaseIntent: false,
      paymentMethodsExplained: false,
      welcomeSent: true,
      introInfoSent: true,
      lastConversationPoint: 'Se presentó el precio y promoción del curso',
      lastAssistantQuestion: '¿Te gustaría que te ayude con tu inscripción?',
      interactionCount: 3,
      updatedAt: new Date().toISOString(),
    };

    // 1. Repeated welcome blocked
    const repeatedWelcome = validateSalesReply({
      replyText: '¡Hola! Gracias por comunicarte. ¿Me compartes tu nombre y desde qué ciudad me escribes?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, volví'],
      customerMemory: memory,
      welcomeAlreadySent: true,
      isReturningGreeting: true,
      currentStatus: 'interesado',
    });
    assert.equal(repeatedWelcome.valid, false);
    assert.ok(repeatedWelcome.reasons.some((r) => r.includes('bienvenida')));

    // 2. Re-asking known name blocked
    const reAskName = validateSalesReply({
      replyText: '¡Qué alegría saludarte de nuevo! ¿Cuál es tu nombre?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, volví'],
      customerMemory: memory,
      welcomeAlreadySent: true,
      isReturningGreeting: true,
      currentStatus: 'interesado',
    });
    assert.equal(reAskName.valid, false);

    // 3. Unprompted repetition of 7-day guarantee blocked
    const repeatedGuarantee = validateSalesReply({
      replyText: '¡Hola Sofía! Qué gusto saber de ti. Recuerda que tienes 7 días de garantía para probarlo. ¿Quieres seguir con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, ya volví'],
      customerMemory: memory,
      welcomeAlreadySent: true,
      isReturningGreeting: true,
      currentStatus: 'interesado',
    });
    assert.equal(repeatedGuarantee.valid, false);

    // 4. False purchase confirmation when not compra_confirmada blocked
    const falseConfirm = validateSalesReply({
      replyText: '¡Felicidades Sofía! Tu compra ya quedó confirmada y ya tienes tu acceso confirmado al curso.',
      product: TEST_PRODUCT,
      linkAlreadySent: true,
      latestCustomerMessages: ['Ya pagué el curso'],
      customerMemory: { ...memory, buyingStage: 'compra_reportada', receivedEnrollmentLink: true },
      welcomeAlreadySent: true,
      currentStatus: 'compra_reportada',
    });
    assert.equal(falseConfirm.valid, false);
    assert.ok(falseConfirm.reasons.some((r) => r.includes('compra_confirmada')));

    // 5. Unprompted guarantee image resend blocked by validateMediaSelection
    const mediaBlocked = validateMediaSelection({
      selectedMediaIds: [GUARANTEE_MEDIA.id],
      eligibleMedia: [GUARANTEE_MEDIA],
      latestCustomerMessages: ['Hola, volví'],
      replyText: '¡Hola Sofía! Qué gusto saludarte de nuevo, ¿pudiste revisar la información?',
      customerMemory: memory,
    });
    assert.equal(mediaBlocked.valid, false);
  });

  await test('Ciclo de vida: Activa -> En seguimiento -> Inactiva (sin borrar datos) -> Reactivación automática a Activa', () => {
    assert.equal(
      computeConversationLifecycleState({
        commercialStatus: 'en_conversacion',
        isClosedTemporarily: false,
        hasPendingFollowups: false,
      }),
      'activa',
    );
    assert.equal(
      computeConversationLifecycleState({
        commercialStatus: 'seguimiento_pendiente',
        isClosedTemporarily: false,
        hasPendingFollowups: true,
      }),
      'en_seguimiento',
    );
    assert.equal(
      computeConversationLifecycleState({
        commercialStatus: 'seguimiento_pendiente',
        isClosedTemporarily: true,
        hasPendingFollowups: false,
      }),
      'inactiva',
    );
    assert.equal(
      computeConversationLifecycleState({
        commercialStatus: 'compra_confirmada',
        isClosedTemporarily: true,
        hasPendingFollowups: false,
      }),
      'compra_confirmada',
    );

    const returningCheck = isReturningGreetingOnly({
      latestCustomerMessages: ['Hola, volví!'],
      history: [{ direction: 'saliente', sender: 'ia', body: 'Mensaje previo' }],
    });
    assert.equal(returningCheck, true);

    const hours = computeTimeSinceLastInboundHours([
      { id: '1', conversationId: 'c', customerId: 'u', direction: 'entrante', sender: 'cliente', body: 'Hola', createdAt: '2026-12-01T10:00:00Z' },
      { id: '2', conversationId: 'c', customerId: 'u', direction: 'entrante', sender: 'cliente', body: 'Volví', createdAt: '2026-12-03T10:00:00Z' },
    ]);
    assert.equal(hours, 48);
  });

  await test('Flujo E2E con Gemini simulado: cliente inactivo que regresa, cierre afirmativo y reporte de pago', async () => {
    const returningMemory: CustomerMemoryRecord = {
      customerId: 'cust-ret',
      name: 'Elena',
      confirmedCountry: 'CO',
      interestedProductId: TEST_PRODUCT.id,
      interestedProductName: TEST_PRODUCT.name,
      buyingStage: 'evaluando',
      commercialStatus: 'seguimiento_pendiente',
      askedQuestions: ['Precio y promoción'],
      receivedInfo: ['Mensaje de bienvenida', 'Presentación general del curso y beneficios', 'Precio y promoción', 'Explicación de garantía (7 días)', 'Imagen oficial de garantía'],
      objections: [],
      receivedPriceAndPromo: true,
      receivedGuaranteeExplanation: true,
      receivedGuaranteeImage: true,
      receivedEnrollmentLink: false,
      expressedPurchaseIntent: false,
      paymentMethodsExplained: false,
      welcomeSent: true,
      introInfoSent: true,
      lastConversationPoint: 'Se presentó el precio y promoción del curso',
      lastAssistantQuestion: '¿Te gustaría que te ayude con tu inscripción?',
      interactionCount: 3,
      updatedAt: '2026-12-01T12:00:00Z',
    };

    let capturedSystemPrompt = '';
    const hooksReturning: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const payload = req as { config?: { systemInstruction?: string } };
            capturedSystemPrompt = payload.config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText:
                  '¡Hola Elena! Qué alegría saludarte de nuevo 😊 La última vez estábamos viendo la promoción del curso. ¿Te gustaría que te envíe el enlace para ayudarte con tu inscripción?',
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
                reasoning: 'Retoma desde último punto tras reactivación.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const resReturn = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Soy Elena de Colombia' },
          { direction: 'saliente', sender: 'ia', body: 'Ahora en promoción...' },
        ],
        customerName: 'Elena',
        customerCountry: 'CO',
        currentStatus: 'seguimiento_pendiente',
        lifecycleState: 'activa',
        isReactivatedConversation: true,
        timeSinceLastCustomerMessageHours: 36,
        customerMemory: returningMemory,
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Hola, ya volví'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      hooksReturning,
    );

    assert.equal(resReturn.validatorPassed, true, resReturn.validatorReasons.join(' | '));
    assert.ok(capturedSystemPrompt.includes('REACTIVADA AUTOMÁTICAMENTE'), 'Prompt must note reactivation');
    assert.ok(capturedSystemPrompt.includes('Se presentó el precio y promoción del curso'));
    assert.equal(resReturn.linkIncluded, false);

    // Next turn: affirmative reply immediately sends enrollment link
    const resConfirmClose = await generateValidatedSalesReply({
      product: TEST_PRODUCT,
      productPrices: [],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola, ya volví' },
        { direction: 'saliente', sender: 'ia', body: resReturn.replyText },
      ],
      customerName: 'Elena',
      customerCountry: 'CO',
      currentStatus: 'interesado',
      customerMemory: returningMemory,
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['Sí, envíamelo por favor'],
    });
    assert.equal(resConfirmClose.linkIncluded, true);
    assert.equal(resConfirmClose.suggestedStatus, 'enlace_enviado');
    assert.equal(resConfirmClose.detectedBuyingStage, 'enlace_enviado');

    // Next turn: customer reports payment -> compra_reportada + needsHumanReview
    const hooksPaymentReport: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () =>
            ({
              text: JSON.stringify({
                replyText:
                  '¡Muchísimas gracias Elena! 😍 Recibimos tu aviso de pago; nuestro equipo lo verificará en breve para confirmarte por aquí.',
                isThreePartPresentation: false,
                presentationMessage1: '',
                presentationMessage2: '',
                presentationMessage3: '',
                suggestedStatus: 'compra_reportada',
                optOutDetected: false,
                linkIncluded: false,
                linkUrl: '',
                needsHumanReview: true,
                extractedCustomerName: '',
                extractedCustomerCity: '',
                extractedCustomerCountryCode: '',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Cliente reporta pago, pendiente de verificación humana.',
              }),
            }) as never,
        } as never,
      },
    };

    const resReport = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [
          { direction: 'saliente', sender: 'ia', body: resConfirmClose.replyText },
        ],
        customerName: 'Elena',
        customerCountry: 'CO',
        currentStatus: 'enlace_enviado',
        customerMemory: { ...returningMemory, receivedEnrollmentLink: true, buyingStage: 'enlace_enviado' },
        linkAlreadySent: true,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Ya pagué! Aquí tengo mi comprobante'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      hooksPaymentReport,
    );

    assert.equal(resReport.validatorPassed, true, resReport.validatorReasons.join(' | '));
    assert.equal(resReport.suggestedStatus, 'compra_reportada');
    assert.equal(resReport.detectedBuyingStage, 'compra_reportada');
    assert.equal(resReport.needsHumanReview, true);
  });

  await test('Validador y motor IA recuperan ante respuesta vacía cuando isThreePartPresentation viene true por error', async () => {
    const emptyCheck = validateSalesReply({
      replyText: '   ',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, quiero info'],
    });
    assert.equal(emptyCheck.valid, false);
    assert.ok(emptyCheck.reasons.length > 0);

    let callCount = 0;
    const hooksRecover: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => {
            callCount += 1;
            if (callCount === 1) {
              return {
                text: JSON.stringify({
                  replyText: '',
                  isThreePartPresentation: true,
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
                  reasoning: 'Intento erróneo con replyText vacío.',
                }),
              } as never;
            }
            return {
              text: JSON.stringify({
                replyText:
                  '¡Claro que sí! El curso es 100 % online con más de 40 clases paso a paso. ¿Desde qué país nos escribes?',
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
                reasoning: 'Recuperado tras feedback explícito.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const recovered = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Hola' },
          { direction: 'saliente', sender: 'ia', body: '¡Hola! Soy María.' },
        ],
        currentStatus: 'en_conversacion',
        introInfoAlreadySent: true,
        linkAlreadySent: false,
        latestCustomerMessages: ['Quiero más información del curso'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      hooksRecover,
    );

    assert.equal(callCount, 2);
    assert.equal(recovered.regenerated, true);
    assert.equal(recovered.validatorPassed, true);
    assert.equal(recovered.escalatedToHuman, false);
    assert.ok(recovered.replyText.includes('100 % online'));
  });

  await test('Simulador aísla memoria de conversaciones archivadas y limpia al iniciar Nueva prueba', async () => {
    const { deriveScopedCustomerMemory } = await import('../server/db/repository.ts');

    const pollutedOldMemory: CustomerMemoryRecord = {
      customerId: 'sim-cust-1',
      name: 'Laura',
      confirmedCountry: 'PE',
      interestedProductId: TEST_PRODUCT.id,
      interestedProductName: TEST_PRODUCT.name,
      buyingStage: 'enlace_enviado',
      commercialStatus: 'enlace_enviado',
      askedQuestions: ['Precio y promoción'],
      receivedInfo: ['Mensaje de bienvenida', 'Enlace oficial de inscripción (Hotmart)'],
      objections: [],
      receivedPriceAndPromo: true,
      receivedGuaranteeExplanation: true,
      receivedGuaranteeImage: true,
      receivedEnrollmentLink: true,
      expressedPurchaseIntent: true,
      paymentMethodsExplained: true,
      welcomeSent: true,
      introInfoSent: true,
      lastConversationPoint: 'Se envió el enlace',
      lastAssistantQuestion: '',
      interactionCount: 9,
      updatedAt: new Date().toISOString(),
    };

    // Nueva sesión del simulador con 0 mensajes nunca debe heredar memoria de sesiones previas
    const freshResetMem = deriveScopedCustomerMemory({
      isSimulator: true,
      isLatestSimulatorConversation: true,
      conversationId: 'sim-conv-new',
      existingMemory: pollutedOldMemory,
      customerId: 'sim-cust-1',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'nuevo_contacto',
      linkSent: false,
      messages: [],
      productMedia: [GUARANTEE_MEDIA],
    });

    assert.equal(freshResetMem.welcomeSent, false);
    assert.equal(freshResetMem.introInfoSent, false);
    assert.equal(freshResetMem.receivedPriceAndPromo, false);
    assert.equal(freshResetMem.receivedEnrollmentLink, false);
    assert.equal(freshResetMem.interactionCount, 0);

    // Sesión activa del simulador con mensajes sí conserva su propia memoria (p. ej. tras Inactiva -> Activa)
    const activeTurnMem = deriveScopedCustomerMemory({
      isSimulator: true,
      isLatestSimulatorConversation: true,
      conversationId: 'sim-conv-new',
      existingMemory: freshResetMem,
      customerId: 'sim-cust-1',
      customerName: 'Sofía',
      customerCountry: 'CO',
      productId: TEST_PRODUCT.id,
      productName: TEST_PRODUCT.name,
      commercialStatus: 'interesado',
      linkSent: false,
      messages: [
        {
          id: 'sm1',
          conversationId: 'sim-conv-new',
          customerId: 'sim-cust-1',
          direction: 'entrante',
          sender: 'cliente',
          body: 'Soy Sofía de Colombia',
          createdAt: '2026-12-05T10:00:00Z',
        },
        {
          id: 'sm2',
          conversationId: 'sim-conv-new',
          customerId: 'sim-cust-1',
          direction: 'saliente',
          sender: 'ia',
          body: '¡Hola Sofía!',
          status: 'welcome_message',
          createdAt: '2026-12-05T10:00:05Z',
        },
      ],
      productMedia: [GUARANTEE_MEDIA],
    });

    assert.equal(activeTurnMem.name, 'Sofía');
    assert.equal(activeTurnMem.confirmedCountry, 'CO');
    assert.equal(activeTurnMem.welcomeSent, true);
    assert.equal(activeTurnMem.receivedEnrollmentLink, false);
  });

  await test('Marketing persuasivo global se inyecta en todos los prompts de Gemini y conserva reglas de honestidad', async () => {
    assert.ok(DEFAULT_STYLE_GUIDE.includes('MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS'));
    assert.ok(DEFAULT_STYLE_GUIDE.toLowerCase().includes('beneficios antes que características'));
    assert.ok(DEFAULT_STYLE_GUIDE.length <= 10000);

    const easyMoneyCheck = validateSalesReply({
      replyText: 'Con este curso tendrás ingresos seguros y dinero fácil desde la primera semana.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Funciona para emprender?'],
    });
    assert.equal(easyMoneyCheck.valid, false);
    assert.ok(easyMoneyCheck.reasons.some((r) => r.includes('ingresos')));

    let normalPrompt = '';
    const normalHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            normalPrompt = (req as { config?: { systemInstruction?: string } }).config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText:
                  'Aprenderás desde cero a crear postres irresistibles para disfrutar en casa o emprender a tu ritmo. ¿Te gustaría que te cuente cómo son las clases? 😊',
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
                reasoning: 'Respuesta persuasiva enfocada en beneficios reales.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const normalRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Hola' },
          { direction: 'saliente', sender: 'ia', body: '¡Hola!' },
        ],
        styleGuide: 'Guía personalizada sin sección persuasiva explícita',
        currentStatus: 'en_conversacion',
        introInfoAlreadySent: true,
        linkAlreadySent: false,
        latestCustomerMessages: ['¿Qué beneficios tiene el curso?'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      normalHooks,
    );
    assert.equal(normalRes.validatorPassed, true, normalRes.validatorReasons.join(' | '));
    assert.ok(normalPrompt.includes('MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS'));
    assert.ok(normalPrompt.includes('NO hay testimonios registrados en la ficha'));

    let introPrompt = '';
    const introHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            introPrompt = (req as { config?: { systemInstruction?: string } }).config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                message1Text:
                  '¡Hola! Qué gusto saludarte 😊 El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero y empezar tu propio negocio.\n\n✅ Más de 40 clases paso a paso\n✅ Acceso inmediato',
                message2Text:
                  'Y además te llevas 3 bonos 🎁\n🎁 Recetario de coberturas para variar tus creaciones\n🎁 Guía de costos y precios para emprender\n🎁 Etiquetas listas para imprimir',
                message3Text: '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
                reasoning: 'Presentación persuasiva en 3 partes.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const introRes = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        styleGuide: 'Guía personalizada',
        priceFlow: 'ask_first',
        primaryModel: 'gemini-3.1-flash-lite',
      },
      introHooks,
    );
    assert.equal(introRes.validatorPassed, true, introRes.validatorReasons.join(' | '));
    assert.equal(
      introRes.presentationMessages?.[2]?.text,
      '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
    );
    assert.ok(introPrompt.includes('MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS'));

    let followupPrompt = '';
    const followupHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            followupPrompt = (req as { config?: { systemInstruction?: string } }).config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText:
                  '¡Hola! 😊 Te cuento que con la *garantía de 7 días* puedes explorar las clases con total tranquilidad. ¿Te gustaría reservar tu lugar o resolver alguna duda antes de empezar?',
                reasoning: 'Seguimiento persuasivo sin presión.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const followupRes = await generateFollowupMessage(
      {
        followupType: 'followup_2',
        product: TEST_PRODUCT,
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Quiero info' }],
        styleGuide: 'Guía personalizada',
        currentStatus: 'seguimiento_pendiente',
        linkAlreadySent: false,
        primaryModel: 'gemini-3.1-flash-lite',
      },
      followupHooks,
    );
    assert.equal(followupRes.validatorPassed, true, followupRes.validatorReasons.join(' | '));
    assert.ok(followupPrompt.includes('MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS'));
  });

  console.log(`\nALL ${passed} CONVERSATION MEMORY & LIFECYCLE TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
