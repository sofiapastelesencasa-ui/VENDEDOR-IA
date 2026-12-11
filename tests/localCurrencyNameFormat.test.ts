import assert from 'node:assert/strict';
import {
  formatLocalDisplayWithCurrencyName,
  getCurrencyWords,
} from '../shared/countries.ts';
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
  normalizeLocalPriceCurrencyNames,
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

const MULTI_COUNTRY_PRICES: ProductPriceRecord[] = [
  {
    id: 'pp-pe',
    productId: 'prod-1',
    countryCode: 'PE',
    countryName: 'Perú',
    currency: 'PEN',
    amount: 70,
    displayText: 'S/ 70.00',
    verifiedAt: '',
  },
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
  {
    id: 'pp-mx',
    productId: 'prod-1',
    countryCode: 'MX',
    countryName: 'México',
    currency: 'MXN',
    amount: 350,
    displayText: '$350 MXN',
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

  await test('formatLocalDisplayWithCurrencyName genera formato exacto para Perú, Colombia y México', () => {
    assert.equal(formatLocalDisplayWithCurrencyName(MULTI_COUNTRY_PRICES[0]), 'S/ 70.00 soles');
    assert.equal(
      formatLocalDisplayWithCurrencyName(MULTI_COUNTRY_PRICES[1]),
      '$69.972 COP pesos colombianos',
    );
    assert.equal(
      formatLocalDisplayWithCurrencyName(MULTI_COUNTRY_PRICES[2]),
      '$350 MXN pesos mexicanos',
    );
    // Avoid duplicating if displayText already includes the full currency words
    assert.equal(
      formatLocalDisplayWithCurrencyName({
        displayText: 'S/ 70.00 soles',
        currency: 'PEN',
        countryCode: 'PE',
      }),
      'S/ 70.00 soles',
    );
    assert.equal(getCurrencyWords('USD', 'EC'), 'dólares');
    assert.ok(DEFAULT_STYLE_GUIDE.includes('*S/ 70.00 soles*'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('*$69.972 COP pesos colombianos*'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('*$350 MXN pesos mexicanos*'));
  });

  await test('normalizeLocalPriceCurrencyNames añade el nombre completo de la moneda sin duplicar', () => {
    assert.equal(
      normalizeLocalPriceCurrencyNames(
        '🔥 Ahora puedes conseguirlo por solo *S/ 70.00* (equivale a 19 dólares).',
        [MULTI_COUNTRY_PRICES[0]],
      ),
      '🔥 Ahora puedes conseguirlo por solo *S/ 70.00 soles* (equivale a 19 dólares).',
    );
    assert.equal(
      normalizeLocalPriceCurrencyNames(
        '🔥 Ahora puedes conseguirlo por solo *$69.972 COP* (equivale a 19 dólares).',
        [MULTI_COUNTRY_PRICES[1]],
      ),
      '🔥 Ahora puedes conseguirlo por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares).',
    );
    assert.equal(
      normalizeLocalPriceCurrencyNames(
        '🔥 Ahora puedes conseguirlo por solo *$350 MXN* (equivale a 19 dólares).',
        [MULTI_COUNTRY_PRICES[2]],
      ),
      '🔥 Ahora puedes conseguirlo por solo *$350 MXN pesos mexicanos* (equivale a 19 dólares).',
    );
    // Idempotent when already formatted
    assert.equal(
      normalizeLocalPriceCurrencyNames(
        '🔥 Ahora puedes conseguirlo por solo *$350 MXN pesos mexicanos* (equivale a 19 dólares).',
        [MULTI_COUNTRY_PRICES[2]],
      ),
      '🔥 Ahora puedes conseguirlo por solo *$350 MXN pesos mexicanos* (equivale a 19 dólares).',
    );
  });

  await test('validateSalesReply rechaza precios locales sin nombre de moneda y acepta los 3 países', () => {
    const cases = [
      {
        country: 'PE',
        bad: '🔥 Ahora está en promoción: *S/ 70.00* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
        good: '🔥 Ahora está en promoción: *S/ 70.00 soles* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      },
      {
        country: 'CO',
        bad: '🔥 Ahora está en promoción: *$69.972 COP* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
        good: '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      },
      {
        country: 'MX',
        bad: '🔥 Ahora está en promoción: *$350 MXN* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
        good: '🔥 Ahora está en promoción: *$350 MXN pesos mexicanos* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      },
    ];

    for (const c of cases) {
      const resBad = validateSalesReply({
        replyText: c.bad,
        product: TEST_PRODUCT,
        linkAlreadySent: false,
        latestCustomerMessages: ['¿Cuánto cuesta?'],
        customerCountry: c.country,
        productPrices: MULTI_COUNTRY_PRICES,
      });
      assert.equal(resBad.valid, false, `Expected rejection for ${c.country}: ${c.bad}`);

      const resGood = validateSalesReply({
        replyText: c.good,
        product: TEST_PRODUCT,
        linkAlreadySent: false,
        latestCustomerMessages: ['¿Cuánto cuesta?'],
        customerCountry: c.country,
        productPrices: MULTI_COUNTRY_PRICES,
      });
      assert.equal(
        resGood.valid,
        true,
        `Expected valid for ${c.country}: ${resGood.reasons.join(' | ')}`,
      );
    }

    // Regla 5: no confundir monedas entre países (ej. usar COP cuando el cliente es de MX)
    const crossCountryMix = validateSalesReply({
      replyText:
        '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      customerCountry: 'MX',
      productPrices: MULTI_COUNTRY_PRICES,
    });
    assert.equal(crossCountryMix.valid, false);

    // Regla 7: si no se conoce el país, no mostrar un precio local convertido
    const unknownCountryLocalPrice = validateSalesReply({
      replyText:
        '🔥 Ahora está en promoción: *S/ 70.00 soles* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      customerCountry: '',
      productPrices: MULTI_COUNTRY_PRICES,
    });
    assert.equal(unknownCountryLocalPrice.valid, false);
  });

  await test('validateThreePartPresentation exige nombre completo de moneda local en Mensaje 3', () => {
    const m1 =
      '¡Hola! El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero:\n✅ Más de 40 clases paso a paso\n✅ Acceso inmediato';
    const m2 =
      'Y además te llevas 2 bonos 🎁\n🎁 Recetario de coberturas.\n🎁 Guía de costos y precios.';
    const m3Bad = [
      '🎉 *¡Tenemos una promoción especial para ti!*',
      '🔥 Ahora puedes conseguirlo por solo *S/ 70.00* (equivale a 19 dólares).',
      'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
      'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
      '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
    ].join('\n\n');
    const m3Good = m3Bad.replace('*S/ 70.00*', '*S/ 70.00 soles*');

    const bad = validateThreePartPresentation({
      message1: m1,
      message2: m2,
      message3: m3Bad,
      product: TEST_PRODUCT,
      latestCustomerMessages: ['Quiero info'],
      customerCountry: 'PE',
      productPrices: MULTI_COUNTRY_PRICES,
      priceFlow: 'direct',
    });
    assert.equal(bad.valid, false);

    const good = validateThreePartPresentation({
      message1: m1,
      message2: m2,
      message3: m3Good,
      product: TEST_PRODUCT,
      latestCustomerMessages: ['Quiero info'],
      customerCountry: 'PE',
      productPrices: MULTI_COUNTRY_PRICES,
      priceFlow: 'direct',
    });
    assert.equal(good.valid, true, good.reasons.join(' | '));
  });

  await test('salesEngine genera e instruye formatos exactos para PE, CO, MX, país desconocido, intro_info y followup', async () => {
    const capturedPrompts: string[] = [];

    // 1. Perú (sales turn)
    const peHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                replyText:
                  '🔥 Ahora está en promoción: *S/ 70.00* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te ayudo con tu inscripción?',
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
                extractedCustomerCity: 'Lima',
                extractedCustomerCountryCode: 'PE',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Precio promocional Perú.',
              }),
            } as never;
          },
        } as never,
      },
    };
    const peInput: AISalesTurnInput = {
      product: TEST_PRODUCT,
      productPrices: MULTI_COUNTRY_PRICES,
      customerCountry: 'PE',
      history: [{ direction: 'entrante', sender: 'cliente', body: 'Soy de Lima' }],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['¿Cuánto cuesta?'],
      primaryModel: 'gemini-3.1-flash-lite',
    };
    const peRes = await generateValidatedSalesReply(peInput, peHooks);
    assert.equal(peRes.validatorPassed, true, peRes.validatorReasons.join(' | '));
    assert.ok(peRes.replyText.includes('*S/ 70.00 soles* (equivale a 19 dólares)'));
    assert.ok(capturedPrompts[0].includes('*S/ 70.00 soles*'));

    // 2. México (intro_info 3-part)
    const mxIntroHooks: GeminiRuntimeHooks = {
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
                  'Y además te llevas 2 bonos 🎁\n🎁 Recetario de coberturas.\n🎁 Guía de costos y precios.',
                message3Text: [
                  '🎉 *¡Tenemos una promoción especial para ti!*',
                  '🔥 Ahora puedes conseguirlo por solo *$350 MXN pesos mexicanos* (equivale a 19 dólares).',
                  'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
                  'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
                  '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
                ].join('\n\n'),
                reasoning: 'Presentación México.',
              }),
            } as never;
          },
        } as never,
      },
    };
    const mxIntro = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        customerCountry: 'MX',
        productPrices: MULTI_COUNTRY_PRICES,
        priceFlow: 'direct',
        primaryModel: 'gemini-3.1-flash-lite',
      },
      mxIntroHooks,
    );
    assert.equal(mxIntro.validatorPassed, true, mxIntro.validatorReasons.join(' | '));
    assert.ok(mxIntro.replyText.includes('*$350 MXN pesos mexicanos* (equivale a 19 dólares)'));
    assert.ok(capturedPrompts[1].includes('*$350 MXN pesos mexicanos*'));

    // 3. Colombia (followup_1)
    const coFollowupHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                replyText:
                  'Hola Laura 😊 Ahora está en promoción por solo *$69.972 COP* (equivale a 19 dólares), y antes costaba US$ 49.90 dólares. ¿Te ayudo a reservar tu lugar?',
                reasoning: 'Followup Colombia.',
              }),
            } as never;
          },
        } as never,
      },
    };
    const coFollowup = await generateFollowupMessage(
      {
        followupType: 'followup_1',
        product: TEST_PRODUCT,
        customerName: 'Laura',
        customerCountry: 'CO',
        productPrices: MULTI_COUNTRY_PRICES,
        linkAlreadySent: false,
        currentStatus: 'en_conversacion',
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Hola' },
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
          },
        ],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      coFollowupHooks,
    );
    assert.equal(coFollowup.validatorPassed, true, coFollowup.validatorReasons.join(' | '));
    assert.ok(
      coFollowup.replyText.includes('*$69.972 COP pesos colombianos* (equivale a 19 dólares)'),
    );
    assert.ok(capturedPrompts[2].includes('*$69.972 COP pesos colombianos*'));

    // 4. País desconocido -> prompt ordena preguntar el país antes de mostrar precio convertido
    const unknownHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { config?: { systemInstruction?: string } };
            capturedPrompts.push(p.config?.systemInstruction || '');
            return {
              text: JSON.stringify({
                replyText:
                  '¡Con gusto te cuento el precio exacto en tu moneda! 😊 ¿Desde qué país me escribes?',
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
                reasoning: 'Pregunta país antes de dar precio local.',
              }),
            } as never;
          },
        } as never,
      },
    };
    const unknownRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: MULTI_COUNTRY_PRICES,
        customerCountry: '',
        history: [],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cuánto cuesta en mi moneda?'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      unknownHooks,
    );
    assert.equal(unknownRes.validatorPassed, true);
    assert.ok(
      capturedPrompts[3].includes('pregúntale primero amablemente desde qué país nos escribe'),
    );
  });

  console.log(`ALL ${passed} LOCAL CURRENCY NAME FORMAT TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
