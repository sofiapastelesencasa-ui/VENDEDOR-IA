import assert from 'node:assert/strict';
import {
  COMMERCIAL_STATUS_LABELS,
  DEFAULT_STYLE_GUIDE,
  type ProductSheet,
} from '../shared/types.ts';
import { buildIntegrationStatus } from '../server/config/env.ts';
import {
  createEmptyCustomerMemory,
  deriveCustomerMemoryFromConversation,
} from '../server/ai/customerMemory.ts';
import {
  CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
  hasAlreadySentAccessNotification,
  isExplicitCustomerPurchaseConfirmation,
} from '../server/ai/purchaseAccessNotification.ts';
import { generateValidatedSalesReply, type GeminiRuntimeHooks } from '../server/ai/salesEngine.ts';
import {
  validatePostPurchaseAccessNotification,
  validateSalesReply,
} from '../server/ai/validator.ts';

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online de postres en vaso.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero'],
  features: ['Más de 40 clases paso a paso'],
  courseContent: 'Clases grabadas y asesoría semanal en vivo.',
  modules: ['Módulo 1: Bases'],
  bonuses: ['Recetario'],
  guarantee: '7 días de garantía.',
  targetAudience: 'Emprendedores',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: 'Precio promocional',
  affiliateLink: 'https://go.hotmart.com/POSTRES123',
  extraInfo: '',
};

const PRODUCT_MANICURA: ProductSheet = {
  id: 'prod-manicura',
  name: 'Curso de Manicura Rusa Profesional',
  isActive: true,
  description: 'Domina la técnica de manicura rusa desde cero.',
  price: 29,
  previousPrice: 59.9,
  currency: 'USD',
  benefits: ['Acabado limpio profesional'],
  features: ['Clases paso a paso'],
  courseContent: 'Técnica combinada y rusa.',
  modules: ['Módulo 1: Cutícula'],
  bonuses: ['Guía de fresas'],
  guarantee: '7 días de garantía.',
  targetAudience: 'Estilistas y principiantes',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: 'Precio promocional',
  affiliateLink: 'https://go.hotmart.com/MANICURA456',
  extraInfo: '',
};

const PRODUCT_VELAS: ProductSheet = {
  id: 'prod-velas',
  name: 'Taller de Velas Artesanales',
  isActive: true,
  description: 'Crea velas decorativas y aromáticas para vender.',
  price: 25,
  previousPrice: null,
  currency: 'USD',
  benefits: ['Emprende desde casa'],
  features: ['Recetas de ceras y aromas'],
  courseContent: 'Moldes, fragancias y costos.',
  modules: ['Módulo 1: Ceras'],
  bonuses: [],
  guarantee: '7 días de garantía.',
  targetAudience: 'Principiantes',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: '',
  affiliateLink: 'https://go.hotmart.com/VELAS789',
  extraInfo: '',
};

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}

async function run() {
  await test('Eliminación de HOTMART_HOTTOK y webhook/API de Hotmart sin afectar otras integraciones', () => {
    const status = buildIntegrationStatus('https://example.com', { connected: true });
    assert.equal('hotmartWebhookUrl' in status, false);
    assert.equal('hotmartWebhookReady' in status, false);
    assert.equal(
      status.secrets.some((s) => s.key.includes('HOTMART')),
      false,
    );
    assert.ok(status.webhookUrl.endsWith('/webhook/whatsapp'));
    assert.equal(COMMERCIAL_STATUS_LABELS.compra_reportada, 'Compra declarada por el cliente');
  });

  await test('Detección precisa: solo confirmación explícita del cliente (sin falsos positivos en dudas o fallos)', () => {
    assert.equal(
      isExplicitCustomerPurchaseConfirmation({
        latestCustomerMessages: ['Ya realicé mi compra y completé mi inscripción'],
      }),
      true,
    );
    assert.equal(
      isExplicitCustomerPurchaseConfirmation({
        latestCustomerMessages: ['Listo, ya me inscribí en el curso'],
      }),
      true,
    );
    assert.equal(
      isExplicitCustomerPurchaseConfirmation({
        latestCustomerMessages: ['Sí, ya'],
        history: [
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Ya completaste tu inscripción en el enlace?',
          },
        ],
      }),
      true,
    );

    // Non-confirmations must NOT trigger congratulations
    for (const nonPurchase of [
      '¿Cómo se paga?',
      'Todavía no he pagado',
      'Intenté pagar pero me dio error la tarjeta',
      'Voy a pagar mañana en efectivo',
      'Quiero inscribirme',
    ]) {
      assert.equal(
        isExplicitCustomerPurchaseConfirmation({
          latestCustomerMessages: [nonPurchase],
        }),
        false,
        `No debía detectar compra en: ${nonPurchase}`,
      );
    }
  });

  await test('Confirmación explícita del cliente envía mensaje exacto sin pedir comprobantes ni requerir webhook', async () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fake-key-for-unit-test';
    try {
      let geminiCalled = false;
      const hooks: GeminiRuntimeHooks = {
        aiClientOverride: {
          models: {
            generateContent: async () => {
              geminiCalled = true;
              throw new Error('No debía invocar Gemini en confirmación determinista');
            },
          } as never,
        },
      };

      const mem = createEmptyCustomerMemory({
        customerId: 'cust-laura',
        name: 'Laura',
        confirmedCountry: 'CO',
        interestedProductId: PRODUCT_POSTRES.id,
        interestedProductName: PRODUCT_POSTRES.name,
        productConfirmed: true,
        commercialStatus: 'enlace_enviado',
      });
      mem.receivedEnrollmentLink = true;

      const res = await generateValidatedSalesReply(
        {
          product: PRODUCT_POSTRES,
          productPrices: [],
          history: [
            {
              direction: 'saliente',
              sender: 'ia',
              body: `Aquí tienes el enlace: ${PRODUCT_POSTRES.affiliateLink}`,
              status: 'cta_url',
            },
          ],
          customerName: 'Laura',
          customerCountry: 'CO',
          styleGuide: DEFAULT_STYLE_GUIDE,
          currentStatus: 'enlace_enviado',
          linkAlreadySent: true,
          introInfoAlreadySent: true,
          customerMemory: mem,
          latestCustomerMessages: ['Ya realicé mi compra y completé mi inscripción'],
        },
        hooks,
      );

      assert.equal(geminiCalled, false);
      assert.equal(res.validatorPassed, true);
      assert.equal(res.suggestedStatus, 'compra_reportada');
      assert.equal(res.detectedBuyingStage, 'compra_reportada');
      assert.equal(res.isPurchaseAccessNotification, true);
      assert.equal(res.linkIncluded, false);
      assert.equal(res.replyText, CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE);
      assert.ok(res.replyText.includes('¡Felicidades por tu inscripción! 🎉😊'));
      assert.ok(res.replyText.includes('correo electrónico que registraste al momento de realizar tu inscripción en Hotmart'));
      assert.ok(res.replyText.includes('bandeja de entrada y también la carpeta de spam o correo no deseado'));
      assert.equal(/comprobante/i.test(res.replyText), false);
    } finally {
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  await test('Memoria registra compra declarada y evita repetir felicitación por la misma compra', async () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fake-key-for-unit-test';
    try {
      const memAfterDeclaration = deriveCustomerMemoryFromConversation({
        customerId: 'cust-elena',
        customerName: 'Elena',
        customerCountry: 'PE',
        productId: PRODUCT_MANICURA.id,
        productName: PRODUCT_MANICURA.name,
        productConfirmed: true,
        commercialStatus: 'compra_reportada',
        linkSent: true,
        messages: [
          {
            direction: 'entrante',
            sender: 'cliente',
            body: 'Listo, ya pagué y completé mi inscripción',
            createdAt: '2026-12-10T01:00:00Z',
          },
          {
            direction: 'saliente',
            sender: 'ia',
            body: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
            status: 'purchase_access_notification',
            createdAt: '2026-12-10T01:00:05Z',
          },
        ],
        purchaseDeclared: true,
        purchaseDeclaredAt: '2026-12-10T01:00:05Z',
        accessNotificationSent: true,
        accessNotificationSentAt: '2026-12-10T01:00:05Z',
      });

      assert.equal(memAfterDeclaration.purchaseDeclared, true);
      assert.equal(memAfterDeclaration.accessNotificationSent, true);
      assert.equal(memAfterDeclaration.buyingStage, 'compra_reportada');
      assert.ok(memAfterDeclaration.receivedInfo.includes('Compra declarada por el cliente'));
      assert.ok(
        memAfterDeclaration.receivedInfo.includes('Notificación de acceso enviada (correo Hotmart)'),
      );

      let callCount = 0;
      const hooks: GeminiRuntimeHooks = {
        aiClientOverride: {
          models: {
            generateContent: async () => {
              callCount += 1;
              if (callCount === 1) {
                // Simulate Gemini accidentally repeating the congratulations message
                return {
                  text: JSON.stringify({
                    replyText: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
                    isThreePartPresentation: false,
                    presentationMessage1: '',
                    presentationMessage2: '',
                    presentationMessage3: '',
                    suggestedStatus: 'compra_reportada',
                    optOutDetected: false,
                    linkIncluded: false,
                    linkUrl: '',
                    needsHumanReview: false,
                    extractedCustomerName: '',
                    extractedCustomerCity: '',
                    extractedCustomerCountryCode: '',
                    cityCountryAmbiguous: false,
                    selectedMediaIds: [],
                    reasoning: 'Intento duplicado',
                  }),
                } as never;
              }
              return {
                text: JSON.stringify({
                  replyText:
                    'Con gusto, Elena 💕 Te recomiendo revisar nuevamente tanto la bandeja principal como la carpeta de spam del correo que registraste en Hotmart; el acceso llega allí.',
                  isThreePartPresentation: false,
                  presentationMessage1: '',
                  presentationMessage2: '',
                  presentationMessage3: '',
                  suggestedStatus: 'compra_reportada',
                  optOutDetected: false,
                  linkIncluded: false,
                  linkUrl: '',
                  needsHumanReview: false,
                  extractedCustomerName: '',
                  extractedCustomerCity: '',
                  extractedCustomerCountryCode: '',
                  cityCountryAmbiguous: false,
                  selectedMediaIds: [],
                  reasoning: 'Respuesta breve sin repetir felicitación.',
                }),
              } as never;
            },
          } as never,
        },
      };

      const followUpRes = await generateValidatedSalesReply(
        {
          product: PRODUCT_MANICURA,
          productPrices: [],
          history: [
            {
              direction: 'entrante',
              sender: 'cliente',
              body: 'Listo, ya pagué y completé mi inscripción',
            },
            {
              direction: 'saliente',
              sender: 'ia',
              body: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
              status: 'purchase_access_notification',
            },
          ],
          customerName: 'Elena',
          customerCountry: 'PE',
          currentStatus: 'compra_reportada',
          linkAlreadySent: true,
          introInfoAlreadySent: true,
          customerMemory: memAfterDeclaration,
          latestCustomerMessages: ['Ya pagué pero no encuentro mi acceso todavía'],
        },
        hooks,
      );

      assert.equal(callCount, 2);
      assert.equal(followUpRes.validatorPassed, true);
      assert.equal(followUpRes.regenerated, true);
      assert.equal(followUpRes.isPurchaseAccessNotification, undefined);
      assert.equal(/¡felicidades\s+por\s+tu\s+inscripci[oó]n/i.test(followUpRes.replyText), false);
    } finally {
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  await test('Multiproducto: funciona en todos los cursos y aísla la memoria al cambiar de producto', async () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'fake-key-for-unit-test';
    try {
      for (const prod of [PRODUCT_POSTRES, PRODUCT_MANICURA, PRODUCT_VELAS]) {
        const v = validatePostPurchaseAccessNotification({
          messageText: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
          product: prod,
          customerConfirmedPurchase: true,
        });
        assert.equal(v.valid, true, v.reasons.join(' | '));
      }

      const memPostres = deriveCustomerMemoryFromConversation({
        customerId: 'cust-camila',
        customerName: 'Camila',
        customerCountry: 'CO',
        productId: PRODUCT_POSTRES.id,
        productName: PRODUCT_POSTRES.name,
        productConfirmed: true,
        commercialStatus: 'compra_reportada',
        linkSent: true,
        messages: [
          {
            direction: 'entrante',
            sender: 'cliente',
            body: 'Ya me inscribí en postres en vaso',
            createdAt: '2026-12-10T02:00:00Z',
          },
          {
            direction: 'saliente',
            sender: 'ia',
            body: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
            status: 'purchase_access_notification',
            createdAt: '2026-12-10T02:00:05Z',
          },
        ],
        purchaseDeclared: true,
        accessNotificationSent: true,
      });

      assert.equal(memPostres.purchaseDeclared, true);
      assert.equal(memPostres.accessNotificationSent, true);

      // Customer later switches interest to Velas Artesanales
      const switchedToVelas = deriveCustomerMemoryFromConversation({
        existingMemory: memPostres,
        customerId: 'cust-camila',
        customerName: 'Camila',
        customerCountry: 'CO',
        productId: PRODUCT_VELAS.id,
        productName: PRODUCT_VELAS.name,
        productConfirmed: true,
        commercialStatus: 'interesado',
        linkSent: false,
        messages: [
          {
            direction: 'entrante',
            sender: 'cliente',
            body: 'Ya me inscribí en postres en vaso',
            createdAt: '2026-12-10T02:00:00Z',
          },
          {
            direction: 'saliente',
            sender: 'ia',
            body: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
            status: 'purchase_access_notification',
            createdAt: '2026-12-10T02:00:05Z',
          },
          {
            direction: 'entrante',
            sender: 'cliente',
            body: 'También quiero el Taller de Velas Artesanales, ¿cuánto cuesta?',
            createdAt: '2026-12-10T03:00:00Z',
          },
        ],
        nowIso: '2026-12-10T03:00:00Z',
      });

      // Product 1 snapshot preserved, Product 2 starts clean
      assert.equal(switchedToVelas.productStates?.[PRODUCT_POSTRES.id]?.purchaseDeclared, true);
      assert.equal(switchedToVelas.productStates?.[PRODUCT_POSTRES.id]?.accessNotificationSent, true);
      assert.equal(switchedToVelas.purchaseDeclared, false);
      assert.equal(switchedToVelas.accessNotificationSent, false);
      assert.equal(
        hasAlreadySentAccessNotification({
          productId: PRODUCT_VELAS.id,
          customerMemory: switchedToVelas,
        }),
        false,
      );

      // Customer later confirms purchase of Product 2 -> sends congratulations once for Product 2!
      const resVelas = await generateValidatedSalesReply({
        product: PRODUCT_VELAS,
        productPrices: [],
        history: [
          {
            direction: 'entrante',
            sender: 'cliente',
            body: 'Ya me inscribí en postres en vaso',
            status: 'received',
          },
          {
            direction: 'saliente',
            sender: 'ia',
            body: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
            status: 'purchase_access_notification',
          },
        ],
        customerName: 'Camila',
        customerCountry: 'CO',
        currentStatus: 'enlace_enviado',
        linkAlreadySent: true,
        customerMemory: switchedToVelas,
        latestCustomerMessages: ['¡Listo! Ya completé mi inscripción al curso de velas'],
      });

      assert.equal(resVelas.isPurchaseAccessNotification, true);
      assert.equal(resVelas.suggestedStatus, 'compra_reportada');
      assert.equal(resVelas.replyText, CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE);
    } finally {
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  await test('Validador bloquea pedir comprobantes obligatorios, contraseñas, correo ya enviado o verificación externa falsa', () => {
    const receiptDemand = validateSalesReply({
      replyText: '¡Gracias! Envíame tu comprobante para poder darte el acceso.',
      product: PRODUCT_POSTRES,
      linkAlreadySent: true,
      currentStatus: 'compra_reportada',
      latestCustomerMessages: ['Ya pagué'],
    });
    assert.equal(receiptDemand.valid, false);
    assert.ok(receiptDemand.reasons.some((r) => /comprobante/i.test(r)));

    const passwordRequest = validateSalesReply({
      replyText: 'Compárteme tu contraseña de Hotmart para revisar tu acceso.',
      product: PRODUCT_POSTRES,
      linkAlreadySent: true,
      currentStatus: 'compra_reportada',
      latestCustomerMessages: ['No me llega el acceso'],
    });
    assert.equal(passwordRequest.valid, false);
    assert.ok(passwordRequest.reasons.some((r) => /contraseñ/i.test(r)));

    const falseEmailSent = validateSalesReply({
      replyText: 'Tu correo de acceso ya fue enviado hace unos minutos.',
      product: PRODUCT_POSTRES,
      linkAlreadySent: true,
      currentStatus: 'compra_reportada',
      latestCustomerMessages: ['¿Ya me enviaron el correo?'],
    });
    assert.equal(falseEmailSent.valid, false);
    assert.ok(falseEmailSent.reasons.some((r) => /ya fue enviado/i.test(r)));

    const falseHotmartVerified = validateSalesReply({
      replyText: 'Tu compra ya fue verificada por Hotmart con éxito.',
      product: PRODUCT_POSTRES,
      linkAlreadySent: true,
      currentStatus: 'compra_reportada',
      latestCustomerMessages: ['Ya me inscribí'],
    });
    assert.equal(falseHotmartVerified.valid, false);
    assert.ok(falseHotmartVerified.reasons.some((r) => /Hotmart/i.test(r)));
  });

  console.log('ALL CUSTOMER-DECLARED PURCHASE ACCESS NOTIFICATION TESTS PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
