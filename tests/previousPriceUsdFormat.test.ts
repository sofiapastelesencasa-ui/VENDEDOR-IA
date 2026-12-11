import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type AISalesTurnInput,
  type ProductPriceRecord,
  type ProductSheet,
} from '../shared/types.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  normalizePreviousPriceUsdFormat,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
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
  affiliateLink: 'https://pay.hotmart.com/TEST123',
  extraInfo: '',
};

const CO_PRICES: ProductPriceRecord[] = [
  {
    id: 'pp-co',
    productId: 'prod-1',
    countryCode: 'CO',
    countryName: 'Colombia',
    currency: 'COP',
    amount: 69972,
    displayText: '$69.972 COP',
    verifiedAt: '',
  },
];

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

  await test('DEFAULT_STYLE_GUIDE exige "US$ ... dólares" y nunca solo "US$ 49.90"', () => {
    assert.ok(DEFAULT_STYLE_GUIDE.includes('US$ 49.90 dólares'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('US$ {previous_price} dólares'));
    assert.ok(
      DEFAULT_STYLE_GUIDE.includes('US$ {previous_price con dos decimales} dólares'),
    );
    const bareExampleRx = /US\$\s*49\.90(?!\s+dólares)/;
    // Allow only inside the explicit negative rule: Nunca escribas solamente "US$ 49.90"
    const cleaned = DEFAULT_STYLE_GUIDE.replace('Nunca escribas solamente "US$ 49.90"', '');
    assert.equal(bareExampleRx.test(cleaned), false);
  });

  await test('normalizePreviousPriceUsdFormat normaliza variantes sin alterar importes locales', () => {
    assert.equal(
      normalizePreviousPriceUsdFormat('Antes costaba US$ 49.90 😍', 49.9),
      'Antes costaba US$ 49.90 dólares 😍',
    );
    assert.equal(
      normalizePreviousPriceUsdFormat('Antes costaba US$49.90 😍', 49.9),
      'Antes costaba US$ 49.90 dólares 😍',
    );
    assert.equal(
      normalizePreviousPriceUsdFormat('Antes costaba *US$ 49.90* 😍', 49.9),
      'Antes costaba *US$ 49.90 dólares* 😍',
    );
    assert.equal(
      normalizePreviousPriceUsdFormat('Antes costaba US$ 49.9 😍', 49.9),
      'Antes costaba US$ 49.90 dólares 😍',
    );
    assert.equal(
      normalizePreviousPriceUsdFormat('Antes costaba US$ 49.90 dólares 😍', 49.9),
      'Antes costaba US$ 49.90 dólares 😍',
    );
    assert.equal(
      normalizePreviousPriceUsdFormat(
        '🔥 Ahora está en promoción: *$69.972 COP* (equivale a 19 dólares). Antes costaba US$ 49.90 😍',
        49.9,
      ),
      '🔥 Ahora está en promoción: *$69.972 COP* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍',
    );
  });

  await test('validateSalesReply rechaza "US$ 49.90" sin "dólares" en pregunta de precio y general', () => {
    const bareStandalone = validateSalesReply({
      replyText:
        '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 😍\n¿Te ayudo con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      customerCountry: 'CO',
      productPrices: CO_PRICES,
    });
    assert.equal(bareStandalone.valid, false);
    assert.ok(
      bareStandalone.reasons.some((r) => r.includes('US$ 49.90 dólares')),
      `Expected US$ 49.90 dólares reason, got: ${bareStandalone.reasons.join(' | ')}`,
    );

    const missingUsPrefix = validateSalesReply({
      replyText:
        '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      customerCountry: 'CO',
      productPrices: CO_PRICES,
    });
    assert.equal(missingUsPrefix.valid, false);

    const validStandalone = validateSalesReply({
      replyText:
        '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      customerCountry: 'CO',
      productPrices: CO_PRICES,
    });
    assert.equal(validStandalone.valid, true, validStandalone.reasons.join(' | '));
  });

  await test('validateSalesReply exige "US$ 49.90 dólares" al responder oferta de precio y en followup_1', () => {
    const badOffer = validateSalesReply({
      replyText: [
        '🎉 *¡Tenemos una promoción especial para ti!*',
        '🔥 Ahora puedes conseguirlo por solo *19 dólares*.',
        'Antes tenía un precio de US$ 49.90, pero ahora puedes aprovechar este precio promocional 😍',
        'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
        '¡No dejes pasar esta oportunidad! ❤️ ¿Te ayudo con tu inscripción?',
      ].join('\n\n'),
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí, cuéntame'],
      answeringPriceOffer: true,
    });
    assert.equal(badOffer.valid, false);

    const goodOffer = validateSalesReply({
      replyText: [
        '🎉 *¡Tenemos una promoción especial para ti!*',
        '🔥 Ahora puedes conseguirlo por solo *19 dólares*.',
        'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
        'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
        '¡No dejes pasar esta oportunidad! ❤️ ¿Te ayudo con tu inscripción?',
      ].join('\n\n'),
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí, cuéntame'],
      answeringPriceOffer: true,
    });
    assert.equal(goodOffer.valid, true, goodOffer.reasons.join(' | '));

    const badFollowup = validateSalesReply({
      replyText:
        'Hola Ana, ahora está en promoción por solo *19 dólares* (antes costaba US$ 49.90). ¿Te gustaría reservar tu lugar?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola'],
      isFollowup: true,
      followupAfterPricePreQuestion: true,
    });
    assert.equal(badFollowup.valid, false);

    const goodFollowup = validateSalesReply({
      replyText:
        'Hola Ana, ahora está en promoción por solo *19 dólares* (antes costaba US$ 49.90 dólares). ¿Te gustaría reservar tu lugar?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Hola'],
      isFollowup: true,
      followupAfterPricePreQuestion: true,
    });
    assert.equal(goodFollowup.valid, true, goodFollowup.reasons.join(' | '));
  });

  await test('validateThreePartPresentation exige "US$ 49.90 dólares" en Mensaje 3 (direct)', () => {
    const m1 =
      '¡Hola Ana! El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero:\n✅ Más de 40 clases paso a paso\n✅ Acceso inmediato';
    const m2 =
      'Y además te llevas 2 bonos 🎁\n🎁 Recetario de coberturas para variar tus postres.\n🎁 Guía de costos y precios para calcular tus ventas.';
    const m3Bad = [
      '🎉 *¡Tenemos una promoción especial para ti!*',
      '🔥 Ahora puedes conseguirlo por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares).',
      'Antes tenía un precio de US$ 49.90, pero ahora puedes aprovechar este precio promocional 😍',
      'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
      '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
    ].join('\n\n');
    const m3Good = m3Bad.replace('US$ 49.90,', 'US$ 49.90 dólares,');

    const resBad = validateThreePartPresentation({
      message1: m1,
      message2: m2,
      message3: m3Bad,
      product: TEST_PRODUCT,
      latestCustomerMessages: ['Hola, quiero info'],
      customerCountry: 'CO',
      productPrices: CO_PRICES,
      priceFlow: 'direct',
    });
    assert.equal(resBad.valid, false);

    const resGood = validateThreePartPresentation({
      message1: m1,
      message2: m2,
      message3: m3Good,
      product: TEST_PRODUCT,
      latestCustomerMessages: ['Hola, quiero info'],
      customerCountry: 'CO',
      productPrices: CO_PRICES,
      priceFlow: 'direct',
    });
    assert.equal(resGood.valid, true, resGood.reasons.join(' | '));
  });

  await test('generateValidatedSalesReply, intro_info y followup instruyen y garantizan "US$ 49.90 dólares"', async () => {
    const capturedPrompts: string[] = [];

    const salesInput: AISalesTurnInput = {
      product: TEST_PRODUCT,
      productPrices: CO_PRICES,
      customerCountry: 'CO',
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola' },
        {
          direction: 'saliente',
          sender: 'ia',
          body: '¡Hola! ¿Cómo te llamas y desde qué ciudad nos escribes?',
        },
      ],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['¿Cuánto cuesta en Colombia?'],
      primaryModel: 'gemini-3.1-flash-lite',
    };

    const salesHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                replyText:
                  '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 😍\n¿Te gustaría que te ayude con tu inscripción?',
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
                extractedCustomerCountryCode: 'CO',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Precio promocional en Colombia.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const salesRes = await generateValidatedSalesReply(salesInput, salesHooks);
    assert.equal(salesRes.validatorPassed, true, salesRes.validatorReasons.join(' | '));
    assert.ok(salesRes.replyText.includes('US$ 49.90 dólares'));
    assert.ok(salesRes.replyText.includes('*$69.972 COP pesos colombianos*'));
    assert.ok(capturedPrompts[0].includes('Antes costaba US$ 49.90 dólares'));

    const introHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                message1Text:
                  '¡Hola! El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero:\n✅ Más de 40 clases paso a paso\n✅ Acceso inmediato',
                message2Text:
                  'Y además te llevas 2 bonos 🎁\n🎁 Recetario de coberturas para variar tus postres.\n🎁 Guía de costos y precios para tus ventas.',
                message3Text: [
                  '🎉 *¡Tenemos una promoción especial para ti!*',
                  '🔥 Ahora puedes conseguirlo por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares).',
                  'Antes tenía un precio de US$ 49.90, pero ahora puedes aprovechar este precio promocional 😍',
                  'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
                  '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
                ].join('\n\n'),
                reasoning: 'Presentación direct',
              }),
            } as never;
          },
        } as never,
      },
    };

    const introRes = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        customerCountry: 'CO',
        productPrices: CO_PRICES,
        priceFlow: 'direct',
        primaryModel: 'gemini-3.1-flash-lite',
      },
      introHooks,
    );
    assert.equal(introRes.validatorPassed, true, introRes.validatorReasons.join(' | '));
    assert.ok(introRes.replyText.includes('US$ 49.90 dólares'));
    assert.ok(
      capturedPrompts[1].includes(
        'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional',
      ),
    );

    const followupHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                replyText:
                  'Hola Ana 😊 Ahora está en promoción por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares), y antes costaba US$ 49.90. ¿Quieres reservar tu lugar?',
                reasoning: 'Seguimiento con precio tras pregunta previa',
              }),
            } as never;
          },
        } as never,
      },
    };

    const followupRes = await generateFollowupMessage(
      {
        followupType: 'followup_1',
        product: TEST_PRODUCT,
        customerName: 'Ana',
        customerCountry: 'CO',
        productPrices: CO_PRICES,
        linkAlreadySent: false,
        currentStatus: 'en_conversacion',
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Hola quiero info' },
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
          },
        ],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      followupHooks,
    );
    assert.equal(followupRes.validatorPassed, true, followupRes.validatorReasons.join(' | '));
    assert.ok(followupRes.replyText.includes('US$ 49.90 dólares'));
    assert.ok(capturedPrompts[2].includes('US$ 49.90 dólares'));
  });

  console.log(`ALL ${passed} PREVIOUS PRICE USD FORMAT TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
