import assert from 'node:assert/strict';
import type {
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
} from '../shared/types.ts';
import { checkPublicImageUrlAccessible } from '../server/ai/mediaAvailability.ts';
import {
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  splitPriceGuaranteeClosingSteps,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  hasDuplicateGuaranteeMention,
  hasPricePromoAndSevenDayGuarantee,
  validateMediaSelection,
  validateSalesReply,
  validateThreePartPresentation,
} from '../server/ai/validator.ts';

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
  affiliateLink: 'https://go.hotmart.com/X99999999A',
  extraInfo: '',
};

const TEST_PRICES: ProductPriceRecord[] = [
  {
    id: 'pp-pe',
    productId: 'prod-1',
    countryCode: 'PE',
    countryName: 'Perú',
    currency: 'PEN',
    amount: 70,
    displayText: 'S/ 70.00',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
];

const MEDIA_PORTADA: ProductMediaRecord = {
  id: 'media-portada',
  productId: 'prod-1',
  purpose: 'portada',
  title: 'Portada oficial',
  imageUrl: 'https://cdn.example.com/portada.png',
  caption: 'Curso Postres en Vaso',
  whenToSend: 'En la presentación del curso',
  isActive: true,
  sortOrder: 0,
};

const MEDIA_BONOS: ProductMediaRecord = {
  id: 'media-bonos',
  productId: 'prod-1',
  purpose: 'bonos',
  title: 'Collage de bonos',
  imageUrl: 'https://cdn.example.com/bonos.png',
  caption: '',
  whenToSend: 'Junto con la lista de bonos',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_GARANTIA: ProductMediaRecord = {
  id: 'media-garantia',
  productId: 'prod-1',
  purpose: 'garantia',
  title: 'Garantía 7 días',
  imageUrl: 'https://cdn.example.com/garantia.png',
  caption: 'Y puedes probarlo con tranquilidad, tienes 7 días de garantía',
  whenToSend: 'Después de presentar los 7 días de garantía',
  isActive: true,
  sortOrder: 2,
};

const M1_VALID = [
  '¡Hola! Mientras me compartes tu nombre y ciudad, te cuento cómo funciona el *curso de postres en vaso*, un *curso 100 % online* ideal para emprender desde casa 😊',
  '✅ Más de 40 clases paso a paso\n✅ Acceso inmediato\n✅ Recetas prácticas desde cero',
].join('\n\n');

const M2_VALID = [
  'Y además te llevas 2 bonos 🎁',
  '🎁 Recetario de coberturas para decorar tus postres\n🎁 Guía de costos y precios para vender con ganancia',
].join('\n\n');

const M3_PRICE_PROMO_GUARANTEE = [
  '🎉 *¡Tenemos una promoción especial para ti!*',
  '🔥 Ahora puedes conseguirlo por solo *S/ 70.00 soles* (equivale a 19 dólares).',
  'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
  'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
  '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
].join('\n\n');

function createMockAiHooks(payload: Record<string, unknown>): GeminiRuntimeHooks {
  return {
    aiClientOverride: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify(payload),
        }),
      } as never,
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

  await test('Presentación directa en generateValidatedSalesReply envía promo+precio -> 7 días garantía -> imagen garantía -> pregunta de cierre en orden exacto', async () => {
    const hooks = createMockAiHooks({
      replyText: '',
      isThreePartPresentation: true,
      presentationMessage1: M1_VALID,
      presentationMessage2: M2_VALID,
      presentationMessage3: M3_PRICE_PROMO_GUARANTEE,
      suggestedStatus: 'interesado',
      optOutDetected: false,
      linkIncluded: false,
      linkUrl: '',
      needsHumanReview: false,
      extractedCustomerName: '',
      extractedCustomerCity: '',
      extractedCustomerCountryCode: 'PE',
      cityCountryAmbiguous: false,
      selectedMediaIds: [],
      reasoning: 'Presentación en modo directo',
    });

    const result = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [],
        customerCountry: 'PE',
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        priceFlow: 'direct',
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        latestCustomerMessages: ['Hola, quiero información del curso por favor'],
      },
      hooks,
    );

    assert.equal(result.validatorPassed, true);
    assert.ok(result.presentationMessages);
    assert.equal(result.presentationMessages!.length, 5);

    // 1. M1 + portada
    assert.equal(result.presentationMessages![0].media?.purpose, 'portada');
    // 2. M2 + bonos
    assert.equal(result.presentationMessages![1].media?.purpose, 'bonos');
    // 3. Mensaje de promoción y precio (sin imagen)
    assert.match(result.presentationMessages![2].text, /promoci[oó]n especial/i);
    assert.match(result.presentationMessages![2].text, /S\/ 70\.00 soles/);
    assert.equal(result.presentationMessages![2].media, null);
    // 4. Mensaje que menciona 7 días de garantía + imagen oficial de garantía SIN caption
    assert.match(result.presentationMessages![3].text, /7 d[ií]as de garant[ií]a/i);
    assert.equal(result.presentationMessages![3].media?.purpose, 'garantia');
    assert.equal(result.presentationMessages![3].media?.mediaId, 'media-garantia');
    assert.equal(result.presentationMessages![3].media?.caption, '');
    // 5. Pregunta de cierre sin repetir garantía
    assert.match(result.presentationMessages![4].text, /¿Te gustaría que te ayude con tu inscripción\?/i);
    assert.equal(hasDuplicateGuaranteeMention(result.replyText), false);
    assert.equal(/garant[ií]a|7\s*d[ií]as|tranquilidad/i.test(result.presentationMessages![4].text), false);
    assert.equal(result.presentationMessages![4].media, null);

    // No se duplica la imagen de garantía
    const garantiaCount = (result.selectedMediaItems || []).filter(
      (m) => m.purpose === 'garantia',
    ).length;
    assert.equal(garantiaCount, 1);
  });

  await test('intro_info en modo direct divide el mensaje 3 para enviar imagen de garantía antes del cierre', async () => {
    const hooks = createMockAiHooks({
      message1Text: M1_VALID,
      message2Text: M2_VALID,
      message3Text: M3_PRICE_PROMO_GUARANTEE,
      reasoning: 'intro_info directo',
    });

    const result = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        customerCountry: 'PE',
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        priceFlow: 'direct',
        history: [],
      },
      hooks,
    );

    assert.equal(result.validatorPassed, true);
    assert.equal(result.presentationMessages?.length, 5);
    assert.equal(result.presentationMessages![2].media, null);
    assert.match(result.presentationMessages![3].text, /7 d[ií]as de garant[ií]a/i);
    assert.equal(result.presentationMessages![3].media?.mediaId, 'media-garantia');
    assert.equal(result.presentationMessages![3].media?.caption, '');
    assert.match(result.presentationMessages![4].text, /¿Te gustaría que te ayude con tu inscripción\?/i);
    assert.equal(/garant[ií]a|7\s*d[ií]as|tranquilidad/i.test(result.presentationMessages![4].text), false);
  });

  await test('Modo ask_first: al aceptar conocer el precio envía promo+precio -> 7 días garantía -> imagen garantía -> pregunta de cierre', async () => {
    const hooks = createMockAiHooks({
      replyText: M3_PRICE_PROMO_GUARANTEE,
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
      extractedCustomerCountryCode: 'PE',
      cityCountryAmbiguous: false,
      selectedMediaIds: [],
      reasoning: 'Respuesta con precio y garantía tras aceptación en ask_first',
    });

    const result = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Quiero info del curso' },
          { direction: 'saliente', sender: 'ia', body: M1_VALID },
          { direction: 'saliente', sender: 'ia', body: M2_VALID },
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
          },
        ],
        customerCountry: 'PE',
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        priceFlow: 'ask_first',
        availableMedia: [MEDIA_GARANTIA],
        maxMediaForTurn: 1,
        latestCustomerMessages: ['Sí claro, cuéntame'],
      },
      hooks,
    );

    assert.equal(result.validatorPassed, true);
    assert.ok(result.presentationMessages);
    assert.equal(result.presentationMessages!.length, 3);
    assert.match(result.presentationMessages![0].text, /S\/ 70\.00 soles/);
    assert.equal(result.presentationMessages![0].media, null);
    assert.match(result.presentationMessages![1].text, /7 d[ií]as de garant[ií]a/i);
    assert.equal(result.presentationMessages![1].media?.mediaId, 'media-garantia');
    assert.equal(result.presentationMessages![1].media?.caption, '');
    assert.match(result.presentationMessages![2].text, /¿Te gustaría que te ayude con tu inscripción\?/i);
    assert.equal(/garant[ií]a|7\s*d[ií]as|tranquilidad/i.test(result.presentationMessages![2].text), false);
    assert.equal(result.presentationMessages![2].media, null);
  });

  await test('Nunca sustituye la imagen de garantía por portada o bonos si no hay imagen de garantía', async () => {
    const hooks = createMockAiHooks({
      replyText: M3_PRICE_PROMO_GUARANTEE,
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
      extractedCustomerCountryCode: 'PE',
      cityCountryAmbiguous: false,
      selectedMediaIds: [],
      reasoning: 'Sin imagen de garantía configurada',
    });

    const result = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
          },
        ],
        customerCountry: 'PE',
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        priceFlow: 'ask_first',
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS],
        guaranteeResendMedia: null,
        maxMediaForTurn: 2,
        latestCustomerMessages: ['Sí, dime por favor'],
      },
      hooks,
    );

    assert.equal(result.validatorPassed, true);
    assert.equal(result.selectedMediaItems?.length ?? 0, 0);
    assert.equal(result.presentationMessages, undefined);
  });

  await test('Prevención de duplicados y reenvío permitido únicamente cuando el cliente solicita información de garantía', async () => {
    const baseInput = {
      product: TEST_PRODUCT,
      productPrices: TEST_PRICES,
      history: [
        { direction: 'saliente' as const, sender: 'ia' as const, body: M1_VALID },
        { direction: 'saliente' as const, sender: 'ia' as const, body: M2_VALID },
        { direction: 'saliente' as const, sender: 'ia' as const, body: M3_PRICE_PROMO_GUARANTEE },
      ],
      customerCountry: 'PE',
      currentStatus: 'interesado' as const,
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      priceFlow: 'direct' as const,
      availableMedia: [] as ProductMediaRecord[],
      guaranteeResendMedia: MEDIA_GARANTIA,
      maxMediaForTurn: 0,
    };

    // Caso A: Cliente vuelve a mencionar precio pero NO pregunta por garantía -> NO reenviar
    const hooksNoResend = createMockAiHooks({
      replyText: M3_PRICE_PROMO_GUARANTEE,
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
      reasoning: 'Repite precio sin solicitud de garantía',
    });

    const noResendResult = await generateValidatedSalesReply(
      {
        ...baseInput,
        latestCustomerMessages: ['¿Todavía está vigente la promoción que mencionaste?'],
      },
      hooksNoResend,
    );
    assert.equal(noResendResult.validatorPassed, true);
    assert.equal(noResendResult.selectedMediaItems?.length ?? 0, 0);

    // Caso B: Cliente pregunta explícitamente por la garantía -> SÍ permitir reenviar
    const hooksResend = createMockAiHooks({
      replyText:
        'Tienes *7 días de garantía* total con Hotmart: si ves que no es para ti, solicitas la devolución sin complicaciones 😊 ¿Te gustaría que te ayude con tu inscripción?',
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
      selectedMediaIds: ['media-garantia'],
      reasoning: 'Reenvío de imagen de garantía solicitado por el cliente',
    });

    const resendResult = await generateValidatedSalesReply(
      {
        ...baseInput,
        latestCustomerMessages: ['¿Y cómo funciona la garantía si el curso no me gusta?'],
      },
      hooksResend,
    );
    assert.equal(resendResult.validatorPassed, true);
    assert.equal(resendResult.selectedMediaItems?.length, 1);
    assert.equal(resendResult.selectedMediaItems![0].mediaId, 'media-garantia');
    assert.equal(resendResult.selectedMediaItems![0].caption, '');
    assert.equal(resendResult.selectedMediaItems![0].isResend, true);
  });

  await test('Validador y helper splitPriceGuaranteeClosingSteps aceptan garantía con precio/promo y rechazan uso fuera de lugar', () => {
    assert.equal(hasPricePromoAndSevenDayGuarantee(M3_PRICE_PROMO_GUARANTEE), true);
    assert.equal(
      hasPricePromoAndSevenDayGuarantee('El curso incluye recetario de coberturas ✅'),
      false,
    );

    const validPriceMedia = validateMediaSelection({
      selectedMediaIds: ['media-garantia'],
      eligibleMedia: [MEDIA_GARANTIA],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Sí, cuéntame'],
      replyText: M3_PRICE_PROMO_GUARANTEE,
    });
    assert.equal(validPriceMedia.valid, true);
    assert.equal(validPriceMedia.selectedItems[0].cleanCaption, '');

    const invalidUnrelatedMedia = validateMediaSelection({
      selectedMediaIds: ['media-garantia'],
      eligibleMedia: [MEDIA_GARANTIA],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Hola, me llamo Ana'],
      replyText: '¡Mucho gusto Ana! El curso es ideal para aprender desde cero.',
    });
    assert.equal(invalidUnrelatedMedia.valid, false);

    const steps = splitPriceGuaranteeClosingSteps(M3_PRICE_PROMO_GUARANTEE, {
      mediaId: MEDIA_GARANTIA.id,
      purpose: 'garantia',
      title: MEDIA_GARANTIA.title,
      imageUrl: MEDIA_GARANTIA.imageUrl,
      caption: MEDIA_GARANTIA.caption,
    });
    assert.ok(steps);
    assert.equal(steps!.length, 3);
    assert.match(steps![0].text, /S\/ 70\.00 soles/);
    assert.match(steps![1].text, /7 d[ií]as de garant[ií]a/i);
    assert.equal(steps![1].media?.mediaId, 'media-garantia');
    assert.equal(steps![1].media?.caption, '');
    assert.match(steps![2].text, /¿Te gustaría que te ayude con tu inscripción\?/i);
  });

  await test('Validador rechaza texto con garantía duplicada y splitPriceGuaranteeClosingSteps elimina repetición tras la imagen', () => {
    const duplicatedM3 = [
      '🎉 *¡Tenemos una promoción especial para ti!*',
      '🔥 Ahora puedes conseguirlo por solo *S/ 70.00 soles* (equivale a 19 dólares).',
      'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
      'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
      'Y puedes probarlo con tranquilidad, tienes 7 días de garantía',
      '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
    ].join('\n\n');

    assert.equal(hasDuplicateGuaranteeMention(M3_PRICE_PROMO_GUARANTEE), false);
    assert.equal(hasDuplicateGuaranteeMention(duplicatedM3), true);

    const badSingleReply = validateSalesReply({
      replyText: duplicatedM3,
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí, cuéntame'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
      answeringPriceOffer: true,
    });
    assert.equal(badSingleReply.valid, false);
    assert.ok(badSingleReply.reasons.some((r) => /No repitas la garantía/i.test(r)));

    const badThreePart = validateThreePartPresentation({
      message1: M1_VALID,
      message2: M2_VALID,
      message3: duplicatedM3,
      product: TEST_PRODUCT,
      latestCustomerMessages: ['Quiero info'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
      priceFlow: 'direct',
    });
    assert.equal(badThreePart.valid, false);
    assert.ok(badThreePart.reasons.some((r) => /No repitas la garantía/i.test(r)));

    const sanitizedSteps = splitPriceGuaranteeClosingSteps(duplicatedM3, {
      mediaId: MEDIA_GARANTIA.id,
      purpose: 'garantia',
      title: MEDIA_GARANTIA.title,
      imageUrl: MEDIA_GARANTIA.imageUrl,
      caption: MEDIA_GARANTIA.caption,
    });
    assert.ok(sanitizedSteps);
    assert.equal(sanitizedSteps!.length, 3);
    assert.equal(sanitizedSteps![1].media?.caption, '');
    assert.equal(
      /garant[ií]a|7\s*d[ií]as|tranquilidad/i.test(sanitizedSteps![2].text),
      false,
    );
    assert.match(
      sanitizedSteps![2].text,
      /¡No dejes pasar esta oportunidad!.*¿Te gustaría que te ayude con tu inscripción\?/i,
    );
  });

  await test('checkPublicImageUrlAccessible valida URLs públicas, bloquea direcciones privadas/HTML y soporta fallback GET Range', async () => {
    const privateRes = await checkPublicImageUrlAccessible('http://127.0.0.1/garantia.png');
    assert.equal(privateRes.accessible, false);

    const lanRes = await checkPublicImageUrlAccessible('http://192.168.1.25/garantia.png');
    assert.equal(lanRes.accessible, false);

    const htmlRes = await checkPublicImageUrlAccessible('https://cdn.example.com/error.html', {
      fetchFn: async () =>
        new Response('<html>Not Found</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    assert.equal(htmlRes.accessible, false);

    const brokenRes = await checkPublicImageUrlAccessible('https://cdn.example.com/missing.png', {
      fetchFn: async () => new Response(null, { status: 404 }),
    });
    assert.equal(brokenRes.accessible, false);

    const methodsCalled: string[] = [];
    const fallbackOk = await checkPublicImageUrlAccessible('https://cdn.example.com/garantia.png', {
      fetchFn: async (_url, init) => {
        const method = (init?.method || 'GET').toUpperCase();
        methodsCalled.push(method);
        if (method === 'HEAD') {
          return new Response(null, { status: 405 });
        }
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 206,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    assert.equal(fallbackOk.accessible, true);
    assert.deepEqual(methodsCalled, ['HEAD', 'GET']);
  });

  console.log(`\nALL ${passed} TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
