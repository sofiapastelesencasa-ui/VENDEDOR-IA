import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
} from '../shared/types.ts';
import { deriveCustomerMemoryFromConversation } from '../server/ai/customerMemory.ts';
import { resolveTurnProductSelection } from '../server/ai/productResolver.ts';
import {
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  validateSalesReply,
  validateThreePartPresentation,
} from '../server/ai/validator.ts';

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para preparar y vender postres en vaso desde casa.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Recetas rentables para vender'],
  features: ['Más de 40 clases paso a paso', 'Acceso de por vida'],
  courseContent: 'Más de 40 clases en video paso a paso y una clase semanal en vivo por Zoom.',
  modules: ['Módulo 1: Cremas base', 'Módulo 2: Postres fríos en vaso'],
  bonuses: ['Recetario de coberturas', 'Plantilla de costos'],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
  targetAudience: 'Emprendedores de repostería',
  faq: ['Acceso inmediato'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/POSTRES123',
  extraInfo: '',
};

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
  guarantee: 'Garantía de 7 días',
  targetAudience: 'Principiantes y manicuristas',
  faq: ['Acceso inmediato desde cualquier país'],
  objections: ['No tengo torno profesional aún'],
  testimonials: [],
  activePromotions: 'Descuento especial vigente',
  affiliateLink: 'https://go.hotmart.com/MANICURA999',
  extraInfo: '',
};

const PRODUCT_INACTIVE: ProductSheet = {
  id: 'prod-crochet',
  name: 'Amigurumis y Crochet Creativo',
  isActive: false,
  description: 'Curso de crochet.',
  price: 25,
  previousPrice: 50,
  currency: 'USD',
  benefits: ['Aprende a tejer desde cero'],
  features: ['20 clases'],
  courseContent: '20 clases grabadas.',
  modules: ['Módulo 1: Puntos básicos'],
  bonuses: ['Patrones PDF'],
  guarantee: 'Garantía de 7 días',
  targetAudience: 'Aficionados al tejido',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: '',
  affiliateLink: 'https://go.hotmart.com/CROCHET777',
  extraInfo: '',
};

const MANICURA_PRICES: ProductPriceRecord[] = [
  {
    id: 'pp-manicura-pe',
    productId: PRODUCT_MANICURA.id,
    countryCode: 'PE',
    countryName: 'Perú',
    currency: 'PEN',
    amount: 112,
    displayText: 'S/ 112.00',
    verifiedAt: '2026-12-01T10:00:00Z',
  },
];

const MEDIA_POSTRES_GARANTIA: ProductMediaRecord = {
  id: 'media-postres-garantia',
  productId: PRODUCT_POSTRES.id,
  purpose: 'garantia',
  title: 'Garantía Postres',
  imageUrl: 'https://cdn.example.com/postres-garantia.jpg',
  caption: '',
  whenToSend: 'Garantía',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_MANICURA_PORTADA: ProductMediaRecord = {
  id: 'media-manicura-portada',
  productId: PRODUCT_MANICURA.id,
  purpose: 'portada',
  title: 'Portada Manicura Rusa',
  imageUrl: 'https://cdn.example.com/manicura-portada.jpg',
  caption: '',
  whenToSend: 'Al presentar el curso de manicura',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_MANICURA_GARANTIA: ProductMediaRecord = {
  id: 'media-manicura-garantia',
  productId: PRODUCT_MANICURA.id,
  purpose: 'garantia',
  title: 'Garantía Manicura',
  imageUrl: 'https://cdn.example.com/manicura-garantia.jpg',
  caption: '',
  whenToSend: 'Garantía manicura',
  isActive: true,
  sortOrder: 2,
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

  await test('resolveTurnProductSelection: un solo producto activo se autoconfirma sin pedir aclaración', () => {
    const res = resolveTurnProductSelection({
      allProducts: [PRODUCT_POSTRES, PRODUCT_INACTIVE],
      activeProduct: PRODUCT_POSTRES,
      conversationProductId: null,
      customerMemory: null,
      latestCustomerMessages: ['Hola, quiero información del curso'],
      history: [],
    });

    assert.equal(res.resolvedProduct.id, PRODUCT_POSTRES.id);
    assert.equal(res.productConfirmed, true);
    assert.equal(res.needsClarification, false);
    assert.equal(res.activeCatalog.length, 1);
  });

  await test('resolveTurnProductSelection: múltiples productos activos piden aclaración si el mensaje es ambiguo', () => {
    const res = resolveTurnProductSelection({
      allProducts: [PRODUCT_POSTRES, PRODUCT_MANICURA, PRODUCT_INACTIVE],
      activeProduct: PRODUCT_POSTRES,
      conversationProductId: PRODUCT_POSTRES.id,
      customerMemory: null,
      latestCustomerMessages: ['Hola, me pasas información y precio del curso por favor'],
      history: [],
    });

    assert.equal(res.productConfirmed, false);
    assert.equal(res.needsClarification, true);
    assert.equal(res.activeCatalog.length, 2);
  });

  await test('resolveTurnProductSelection: identifica curso específico y detecta cambio de producto en conversación', () => {
    const firstTurn = resolveTurnProductSelection({
      allProducts: [PRODUCT_POSTRES, PRODUCT_MANICURA],
      activeProduct: PRODUCT_POSTRES,
      conversationProductId: PRODUCT_POSTRES.id,
      customerMemory: null,
      latestCustomerMessages: ['Quiero info del curso de postres en vaso'],
      history: [],
    });
    assert.equal(firstTurn.resolvedProduct.id, PRODUCT_POSTRES.id);
    assert.equal(firstTurn.productConfirmed, true);
    assert.equal(firstTurn.needsClarification, false);

    const switchTurn = resolveTurnProductSelection({
      allProducts: [PRODUCT_POSTRES, PRODUCT_MANICURA],
      activeProduct: PRODUCT_POSTRES,
      conversationProductId: PRODUCT_POSTRES.id,
      customerMemory: {
        customerId: 'cust-1',
        name: 'Laura',
        confirmedCountry: 'PE',
        interestedProductId: PRODUCT_POSTRES.id,
        interestedProductName: PRODUCT_POSTRES.name,
        productConfirmed: true,
        commercialStatus: 'enlace_enviado',
        lastAssistantQuestion: '',
        askedQuestions: ['Precio y promoción'],
        receivedInfo: [],
        objections: [],
        receivedPriceAndPromo: true,
        receivedGuaranteeExplanation: true,
        receivedGuaranteeImage: false,
        receivedEnrollmentLink: true,
        expressedPurchaseIntent: true,
        paymentMethodsExplained: false,
        welcomeSent: true,
        introInfoSent: true,
        lastConversationPoint: 'Enlace enviado',
        buyingStage: 'enlace_enviado',
        interactionCount: 4,
        updatedAt: '2026-12-01T10:00:00Z',
      },
      latestCustomerMessages: ['Ahora también me interesa saber del curso de manicura rusa'],
      history: [],
    });

    assert.equal(switchTurn.resolvedProduct.id, PRODUCT_MANICURA.id);
    assert.equal(switchTurn.productConfirmed, true);
    assert.equal(switchTurn.needsClarification, false);
    assert.equal(switchTurn.switchedFromProductId, PRODUCT_POSTRES.id);
    assert.equal(switchTurn.switchedFromProductName, PRODUCT_POSTRES.name);
  });

  await test('deriveCustomerMemoryFromConversation: aísla estado por producto al cambiar de curso y conserva nombre/país', () => {
    const memPostres = deriveCustomerMemoryFromConversation({
      customerId: 'cust-mp-1',
      customerName: 'Laura',
      customerCountry: 'PE',
      productId: PRODUCT_POSTRES.id,
      productName: PRODUCT_POSTRES.name,
      productConfirmed: true,
      commercialStatus: 'enlace_enviado',
      linkSent: true,
      messages: [
        { direction: 'entrante', sender: 'cliente', body: 'Soy Laura de Perú', createdAt: '2026-12-01T10:00:00Z' },
        {
          direction: 'saliente',
          sender: 'ia',
          body: '¡Tenemos una promoción especial de 19 dólares! Aquí tienes el enlace https://go.hotmart.com/POSTRES123 con 7 días de garantía.',
          status: 'cta_url',
          createdAt: '2026-12-01T10:01:00Z',
        },
        {
          direction: 'saliente',
          sender: 'ia',
          body: '',
          status: `image:${MEDIA_POSTRES_GARANTIA.id}`,
          createdAt: '2026-12-01T10:01:15Z',
        },
      ],
      mediaSends: [
        { customerId: 'cust-mp-1', mediaId: MEDIA_POSTRES_GARANTIA.id, sentAt: '2026-12-01T10:01:15Z' },
      ],
      productMedia: [MEDIA_POSTRES_GARANTIA, MEDIA_MANICURA_GARANTIA],
    });

    assert.equal(memPostres.name, 'Laura');
    assert.equal(memPostres.confirmedCountry, 'PE');
    assert.equal(memPostres.receivedPriceAndPromo, true);
    assert.equal(memPostres.receivedEnrollmentLink, true);
    assert.equal(memPostres.receivedGuaranteeImage, true);

    const memSwitchedToManicura = deriveCustomerMemoryFromConversation({
      existingMemory: memPostres,
      customerId: 'cust-mp-1',
      customerName: 'Laura',
      customerCountry: 'PE',
      productId: PRODUCT_MANICURA.id,
      productName: PRODUCT_MANICURA.name,
      productConfirmed: true,
      commercialStatus: 'interesado',
      linkSent: true, // Stale flag before switch reset must be ignored on switch
      messages: [
        { direction: 'entrante', sender: 'cliente', body: 'Soy Laura de Perú', createdAt: '2026-12-01T10:00:00Z' },
        {
          direction: 'saliente',
          sender: 'ia',
          body: '¡Tenemos una promoción especial de 19 dólares! Aquí tienes el enlace https://go.hotmart.com/POSTRES123 con 7 días de garantía.',
          status: 'cta_url',
          createdAt: '2026-12-01T10:01:00Z',
        },
        {
          direction: 'entrante',
          sender: 'cliente',
          body: 'También quiero información del curso de manicura rusa',
          createdAt: '2026-12-01T10:05:00Z',
        },
      ],
      mediaSends: [
        { customerId: 'cust-mp-1', mediaId: MEDIA_POSTRES_GARANTIA.id, sentAt: '2026-12-01T10:01:15Z' },
      ],
      productMedia: [MEDIA_POSTRES_GARANTIA, MEDIA_MANICURA_GARANTIA],
    });

    // Customer-level info preserved
    assert.equal(memSwitchedToManicura.name, 'Laura');
    assert.equal(memSwitchedToManicura.confirmedCountry, 'PE');
    assert.equal(memSwitchedToManicura.welcomeSent, true);
    // Product B starts clean without inheriting Product A flags
    assert.equal(memSwitchedToManicura.interestedProductId, PRODUCT_MANICURA.id);
    assert.equal(memSwitchedToManicura.receivedPriceAndPromo, false);
    assert.equal(memSwitchedToManicura.receivedEnrollmentLink, false);
    assert.equal(memSwitchedToManicura.receivedGuaranteeExplanation, false);
    assert.equal(memSwitchedToManicura.receivedGuaranteeImage, false);
    // Product A snapshot preserved inside productStates
    assert.equal(memSwitchedToManicura.productStates?.[PRODUCT_POSTRES.id]?.receivedPriceAndPromo, true);
    assert.equal(memSwitchedToManicura.productStates?.[PRODUCT_POSTRES.id]?.receivedEnrollmentLink, true);
  });

  await test('validateSalesReply: bloquea enlaces de otro producto, nombres cruzados y respuestas con precio sin confirmar producto', () => {
    const crossLinkCheck = validateSalesReply({
      replyText: `Aquí tienes tu acceso al curso de manicura: ${PRODUCT_POSTRES.affiliateLink} 😊`,
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      latestCustomerMessages: ['Envíame el enlace del curso de manicura'],
    });
    assert.equal(crossLinkCheck.valid, false);
    assert.ok(crossLinkCheck.reasons.some((r) => /otro producto/i.test(r)));

    const crossNameCheck = validateSalesReply({
      replyText: 'En nuestro curso *Postres en Vaso* aprenderás manicura rusa paso a paso 😊',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué incluye el curso de manicura?'],
    });
    assert.equal(crossNameCheck.valid, false);
    assert.ok(crossNameCheck.reasons.some((r) => /otro producto/i.test(r)));

    const clarifyBlockedPrice = validateSalesReply({
      replyText: 'El curso cuesta solo *29 dólares* ahora mismo.',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      needsProductClarification: true,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, quiero saber el precio'],
    });
    assert.equal(clarifyBlockedPrice.valid, false);

    const clarifyValid = validateSalesReply({
      replyText:
        '¡Con mucho gusto te ayudo! 😊 Actualmente tenemos *Postres en Vaso Emprende desde Casa* y *Manicura Rusa y Esculpido Profesional*. ¿Cuál de los dos cursos te interesa conocer primero?',
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      needsProductClarification: true,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola, quiero saber el precio'],
    });
    assert.equal(clarifyValid.valid, true, clarifyValid.reasons.join(' | '));
  });

  await test('validateThreePartPresentation: aprueba presentación de un curso diferente a Postres usando su ficha real', () => {
    const threePartOk = validateThreePartPresentation({
      message1:
        '¡Hola! Qué alegría saludarte ✨\n\nNuestro curso *Manicura Rusa y Esculpido Profesional* está diseñado para que domines técnicas limpias de salón:\n✅ 32 lecciones prácticas\n✅ Bioseguridad y fresa\n✅ Esmaltado y nivelación\n\nAdemás incluye *certificado de finalización* al completar el programa.',
      message2:
        'También incluye estos bonos especiales:\n🎁 Guía de insumos profesionales para equipar tu mesa sin gastar de más\n🎁 Plantilla de agenda y precios para organizar a tus clientas',
      message3: '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
      product: PRODUCT_MANICURA,
      productPrices: MANICURA_PRICES,
      otherProducts: [PRODUCT_POSTRES],
      priceFlow: 'ask_first',
      latestCustomerMessages: ['Hola, quiero info del curso de manicura'],
    });
    assert.equal(threePartOk.valid, true, threePartOk.reasons.join(' | '));

    const productWithoutBonus = {
      ...PRODUCT_MANICURA,
      bonuses: [],
      activePromotions: 'Precio promocional activo',
    };
    const inventedBonusBlocked = validateSalesReply({
      replyText: '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
      product: productWithoutBonus,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola'],
      priceFlow: 'ask_first',
    } as never);
    assert.equal(inventedBonusBlocked.valid, false);

    const noBonusThreePartOk = validateThreePartPresentation({
      message1:
        '¡Hola! Qué alegría saludarte ✨\n\nNuestro curso *Manicura Rusa y Esculpido Profesional* está diseñado para que domines técnicas limpias de salón:\n✅ 32 lecciones prácticas\n✅ Bioseguridad y fresa',
      message2: 'Incluye acceso completo y recursos prácticos para practicar paso a paso.',
      message3: '¿Te paso los precios y la promoción vigente para que los revises *sin compromiso*? 😊',
      product: productWithoutBonus,
      productPrices: MANICURA_PRICES,
      otherProducts: [PRODUCT_POSTRES],
      priceFlow: 'ask_first',
      latestCustomerMessages: ['Hola, quiero info del curso de manicura'],
    });
    assert.equal(noBonusThreePartOk.valid, true, noBonusThreePartOk.reasons.join(' | '));
  });

  await test('generateValidatedSalesReply: no envía enlace sin confirmar producto aunque el cliente diga "Sí" y genera flujo válido para segundo curso', async () => {
    let geminiCalls = 0;
    const clarifyHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            return {
              text: JSON.stringify({
                replyText:
                  '¡Claro que sí! 😊 Para enviarte el detalle correcto, cuéntame primero: ¿te gustaría conocer el curso de *Postres en Vaso Emprende desde Casa* o el de *Manicura Rusa y Esculpido Profesional*?',
                isThreePartPresentation: false,
                presentationMessage1: '',
                presentationMessage2: '',
                presentationMessage3: '',
                suggestedStatus: 'en_conversacion',
                optOutDetected: false,
                linkIncluded: false,
                linkUrl: '',
                needsHumanReview: false,
                extractedCustomerName: '',
                extractedCustomerCity: '',
                extractedCustomerCountryCode: '',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Pregunta cuál curso desea antes de pasar precios o enlace.',
              }),
            };
          },
        } as never,
      },
    };

    const clarifyRes = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: [],
        availableProducts: [
          { id: PRODUCT_POSTRES.id, name: PRODUCT_POSTRES.name, description: PRODUCT_POSTRES.description, isActive: true },
          { id: PRODUCT_MANICURA.id, name: PRODUCT_MANICURA.name, description: PRODUCT_MANICURA.description, isActive: true },
        ],
        needsProductClarification: true,
        otherProducts: [PRODUCT_MANICURA],
        history: [
          { direction: 'saliente', sender: 'ia', body: '¿Te gustaría que te ayude con tu inscripción?' },
        ],
        customerName: 'Laura',
        sellerName: 'María',
        styleGuide: DEFAULT_STYLE_GUIDE,
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        availableMedia: [],
        maxMediaForTurn: 0,
        latestCustomerMessages: ['Sí'],
      },
      clarifyHooks,
    );

    assert.equal(geminiCalls, 1);
    assert.equal(clarifyRes.validatorPassed, true);
    assert.equal(clarifyRes.linkIncluded, false);
    assert.equal(clarifyRes.ctaEnrollment, null);

    const manicuraIntroHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              message1Text:
                '¡Hola Laura! Qué gusto saludarte 😊 Nuestro curso *Manicura Rusa y Esculpido Profesional* tiene 32 lecciones prácticas para dominar:\n✅ Bioseguridad y fresa\n✅ Esmaltado y nivelación\n\nAdemás incluye *certificado de finalización* 🎓',
              message2Text:
                'También incluye bonos especiales:\n🎁 Guía de insumos profesionales para trabajar con seguridad\n🎁 Plantilla de agenda para organizar tus citas',
              message3Text:
                '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
              reasoning: 'Presentación en 3 mensajes del curso de manicura rusa.',
            }),
          }),
        } as never,
      },
    };

    const introRes = await generateIntroInfoMessage(
      {
        product: PRODUCT_MANICURA,
        sellerName: 'María',
        customerName: 'Laura',
        customerCountry: 'PE',
        productPrices: MANICURA_PRICES,
        otherProducts: [PRODUCT_POSTRES],
        styleGuide: DEFAULT_STYLE_GUIDE,
        availableMedia: [MEDIA_MANICURA_PORTADA],
        maxMediaForTurn: 1,
        priceFlow: 'ask_first',
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola quiero info del curso de manicura' }],
      },
      manicuraIntroHooks,
    );

    assert.equal(introRes.validatorPassed, true, introRes.validatorReasons.join(' | '));
    assert.equal(introRes.presentationMessages?.length, 3);
    assert.equal(
      introRes.presentationMessages?.[2]?.text,
      '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
    );
    assert.equal(introRes.selectedMedia?.mediaId, MEDIA_MANICURA_PORTADA.id);
  });

  console.log(`\nAll ${passed} tests passed!`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
