import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractExplicitCountryFromMessages,
  hasCountryOrLocationCue,
} from '../shared/countries.ts';
import {
  DEFAULT_STYLE_GUIDE,
  type ProductPriceRecord,
  type ProductSheet,
} from '../shared/types.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  isAskingCustomerCountryQuestion,
  validateSalesReply,
} from '../server/ai/validator.ts';

const TEST_PRODUCT: ProductSheet = {
  id: 'prod-1',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender a preparar postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero'],
  features: ['Más de 40 clases paso a paso'],
  courseContent: 'Más de 40 clases paso a paso grabadas más clase semanal por Zoom.',
  modules: ['Módulo 1: Bases y cremas'],
  bonuses: ['Recetario de coberturas', 'Guía de costos y precios'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Personas que quieren emprender desde casa',
  faq: ['Acceso de por vida'],
  objections: [],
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
  {
    id: 'pp-co',
    productId: 'prod-1',
    countryCode: 'CO',
    countryName: 'Colombia',
    currency: 'COP',
    amount: 69972,
    displayText: '$69.972 COP',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'pp-mx',
    productId: 'prod-1',
    countryCode: 'MX',
    countryName: 'México',
    currency: 'MXN',
    amount: 350,
    displayText: '$350 MXN',
    verifiedAt: '2026-01-01T00:00:00Z',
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

  await test('El repositorio no deduce el país por número telefónico y DEFAULT_STYLE_GUIDE incluye la regla de memoria y no deducción', () => {
    const repoSource = fs.readFileSync(
      path.join(process.cwd(), 'server', 'db', 'repository.ts'),
      'utf8',
    );
    assert.equal(repoSource.includes('inferCountryCodeFromPhone'), false);
    assert.ok(DEFAULT_STYLE_GUIDE.includes('VALIDACIÓN DEL PAÍS DEL CLIENTE Y MEMORIA DE CONVERSACIÓN'));
    assert.ok(
      DEFAULT_STYLE_GUIDE.includes(
        '¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles',
      ),
    );
  });

  await test('extractExplicitCountryFromMessages ignora nombres, teléfonos, monedas, verbos ("usa") y ciudades ambiguas, pero detecta y actualiza correcciones', () => {
    assert.equal(extractExplicitCountryFromMessages(['Hola, me llamo Guadalupe']), null);
    assert.equal(extractExplicitCountryFromMessages(['Soy Sofía, mi WhatsApp es +51 999888777']), null);
    assert.equal(extractExplicitCountryFromMessages(['¿Cuánto cuesta en dólares?']), null);
    assert.equal(extractExplicitCountryFromMessages(['¿Cuánto cuesta en pesos mexicanos?']), null);
    assert.equal(extractExplicitCountryFromMessages(['¿Y en soles cuánto sale?']), null);
    assert.equal(extractExplicitCountryFromMessages(['¿Qué plataforma usa el curso?']), null);
    assert.equal(extractExplicitCountryFromMessages(['Soy de Córdoba']), null);
    assert.equal(extractExplicitCountryFromMessages(['Escribo desde Valencia']), null);

    assert.equal(hasCountryOrLocationCue(['Hola soy Guadalupe']), false);
    assert.equal(hasCountryOrLocationCue(['¿Cuánto vale en dólares?']), false);
    assert.equal(hasCountryOrLocationCue(['¿En pesos cuánto es?']), false);

    assert.equal(extractExplicitCountryFromMessages(['Hola, soy de Colombia']), 'CO');
    assert.equal(extractExplicitCountryFromMessages(['Escribo desde Lima']), 'PE');
    assert.equal(
      extractExplicitCountryFromMessages(['No soy de México, soy de Colombia']),
      'CO',
    );
    assert.equal(
      extractExplicitCountryFromMessages([
        'Hola, vivo en México',
        'Perdón, ahora compro desde Perú',
      ]),
      'PE',
    );
    assert.equal(
      extractExplicitCountryFromMessages(['Antes vivía en Chile pero ahora estoy en USA']),
      'US',
    );
  });

  await test('validateSalesReply prohíbe volver a preguntar el país si ya está confirmado y acepta la pregunta natural cuando falta', () => {
    const naturalAsk =
      '¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles';

    assert.equal(isAskingCustomerCountryQuestion(naturalAsk), true);
    assert.equal(
      isAskingCustomerCountryQuestion(
        'Las opciones disponibles dependen del país desde donde realices tu compra. ¿Te gustaría que te ayude con tu inscripción?',
      ),
      false,
    );

    // País no confirmado + pregunta por métodos de pago -> acepta pregunta natural y rechaza responder sin preguntar país
    const unconfirmedPass = validateSalesReply({
      replyText: naturalAsk,
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué métodos de pago tienen?'],
      customerCountry: '',
      productPrices: TEST_PRICES,
    });
    assert.equal(unconfirmedPass.valid, true, unconfirmedPass.reasons.join(' | '));

    const unconfirmedFail = validateSalesReply({
      replyText: 'Aceptamos tarjeta y transferencia en nuestra plataforma.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Qué métodos de pago tienen?'],
      customerCountry: '',
      productPrices: TEST_PRICES,
    });
    assert.equal(unconfirmedFail.valid, false);

    // País YA confirmado (Perú) + vuelve a preguntar país -> RECHAZADO
    const reAskPeru = validateSalesReply({
      replyText: naturalAsk,
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Se puede pagar en cuotas?'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
    });
    assert.equal(reAskPeru.valid, false);
    assert.ok(reAskPeru.reasons.some((r) => /ya est[aá] confirmado/i.test(r)));

    // País YA confirmado (Colombia) + pregunta por cuotas -> reutiliza Colombia sin volver a pedir el país
    const reuseColombia = validateSalesReply({
      replyText: [
        '¡Claro que sí! 😊 En Colombia puedes tener la posibilidad de pagar en cuotas según las opciones habilitadas por Hotmart.',
        'Al ingresar al enlace de inscripción verás las alternativas de pago disponibles para tu país.',
      ].join('\n\n'),
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'CO',
      productPrices: TEST_PRICES,
    });
    assert.equal(reuseColombia.valid, true, reuseColombia.reasons.join(' | '));
  });

  await test('generateValidatedSalesReply bloquea deducciones por nombre/moneda, conserva el país y actualiza correcciones', async () => {
    // 1) Cliente solo menciona nombre y pregunta en dólares (país sin confirmar) -> aunque el modelo devuelva "US", se ignora
    const guessHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              replyText:
                '¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles',
              isThreePartPresentation: false,
              presentationMessage1: '',
              presentationMessage2: '',
              presentationMessage3: '',
              suggestedStatus: 'en_conversacion',
              optOutDetected: false,
              linkIncluded: false,
              linkUrl: '',
              needsHumanReview: false,
              extractedCustomerName: 'Guadalupe',
              extractedCustomerCity: '',
              extractedCustomerCountryCode: 'US',
              cityCountryAmbiguous: false,
              selectedMediaIds: [],
              reasoning: 'Intento erróneo de deducción por dólares.',
            }),
          }) as never,
        } as never,
      },
    };

    const noGuessRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [],
        customerCountry: '',
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Hola, soy Guadalupe, ¿tienen cuotas o pago en dólares?'],
      },
      guessHooks,
    );
    assert.equal(noGuessRes.validatorPassed, true, noGuessRes.validatorReasons.join(' | '));
    assert.equal(noGuessRes.extractedCustomerCountry, undefined);

    // 2) Cliente ya confirmó Colombia ('CO') y pregunta en dólares -> NO debe sobrescribir 'CO' con 'US'
    let capturedPromptKeepCO = '';
    const keepCoHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const config = (req as { config?: { systemInstruction?: string } }).config;
            capturedPromptKeepCO = config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText:
                  '🔥 Ahora está en promoción: *$69.972 COP pesos colombianos* (equivale a 19 dólares). Antes costaba US$ 49.90 dólares 😍\n¿Te gustaría que te ayude con tu inscripción?',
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
                extractedCustomerCountryCode: 'US',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Precio promocional manteniendo país confirmado CO.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const keepCoRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Soy de Colombia' }],
        customerCountry: 'CO',
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cuánto cuesta en dólares?'],
      },
      keepCoHooks,
    );
    assert.equal(keepCoRes.validatorPassed, true, keepCoRes.validatorReasons.join(' | '));
    assert.equal(keepCoRes.extractedCustomerCountry, undefined);
    assert.ok(capturedPromptKeepCO.includes('PROHIBIDO volver a preguntar su país'));

    // 3) Cliente corrige su país de México ('MX') a Perú ('PE') -> actualiza de inmediato y usa cuotas de Perú
    let capturedPromptCorrectedPE = '';
    const changeHooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const config = (req as { config?: { systemInstruction?: string } }).config;
            capturedPromptCorrectedPE = config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText: [
                  '¡Claro que sí! 😊 En Perú Hotmart te ofrece estas opciones en el checkout:',
                  '- 2 cuotas de S/ 35.00\n- 3 cuotas de S/ 23.33\n- 11 cuotas de S/ 6.36\n- 12 cuotas de S/ 5.83',
                  'El precio total es *S/ 70.00 soles*. ¿Te gustaría que te ayude con tu inscripción? ❤️',
                ].join('\n\n'),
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
                extractedCustomerCountryCode: 'MX',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'Actualizado a Perú tras corrección explícita del cliente.',
              }),
            } as never;
          },
        } as never,
      },
    };

    const correctedRes = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Soy de México' }],
        customerCountry: 'MX',
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Perdón, en realidad estoy en Perú, ¿puedo pagar en cuotas?'],
      },
      changeHooks,
    );
    assert.equal(correctedRes.validatorPassed, true, correctedRes.validatorReasons.join(' | '));
    assert.equal(correctedRes.extractedCustomerCountry, 'PE');
    assert.ok(capturedPromptCorrectedPE.includes('PERÚ CONFIRMADO'));

    // 4) Si intro_info o followup arrancan sin customer.country guardado pero el historial sí tiene país, lo recuperan del historial
    let capturedIntroPrompt = '';
    const introRes = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        priceFlow: 'direct',
        customerCountry: '',
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola, les escribo desde Colombia' }],
      },
      {
        aiClientOverride: {
          models: {
            generateContent: async (req: unknown) => {
              const config = (req as { config?: { systemInstruction?: string } }).config;
              capturedIntroPrompt = config?.systemInstruction || '';
              return {
                text: JSON.stringify({
                  message1Text:
                    '¡Hola! El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero:\n✅ Más de 40 clases paso a paso\n✅ Acceso inmediato',
                  message2Text:
                    'Y además te llevas 2 bonos 🎁\n🎁 Recetario de coberturas.\n🎁 Guía de costos y precios.',
                  message3Text: [
                    '🎉 *¡Tenemos una promoción especial para ti!*',
                    '🔥 Ahora puedes conseguirlo por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares).',
                    'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
                    'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
                    '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
                  ].join('\n\n'),
                  reasoning: 'Presentación con país recuperado del historial.',
                }),
              } as never;
            },
          } as never,
        },
      },
    );
    assert.equal(introRes.validatorPassed, true, introRes.validatorReasons.join(' | '));
    assert.equal(introRes.extractedCustomerCountry, 'CO');
    assert.ok(capturedIntroPrompt.includes('Colombia (CO)'));

    let capturedFollowupPrompt = '';
    const followupRes = await generateFollowupMessage(
      {
        followupType: 'followup_1',
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        customerCountry: '',
        linkAlreadySent: false,
        currentStatus: 'en_conversacion',
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Soy de Perú' },
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
          },
        ],
      },
      {
        aiClientOverride: {
          models: {
            generateContent: async (req: unknown) => {
              const config = (req as { config?: { systemInstruction?: string } }).config;
              capturedFollowupPrompt = config?.systemInstruction || '';
              return {
                text: JSON.stringify({
                  replyText:
                    'Ahora está en promoción por solo *S/ 70.00 soles* (equivale a 19 dólares) y antes costaba US$ 49.90 dólares 😊 ¿Te gustaría reservar tu lugar?',
                  reasoning: 'Followup con país recuperado de Perú.',
                }),
              } as never;
            },
          } as never,
        },
      },
    );
    assert.equal(followupRes.validatorPassed, true, followupRes.validatorReasons.join(' | '));
    assert.ok(capturedFollowupPrompt.includes('Perú (PE)'));
  });

  console.log(`\nALL ${passed} CUSTOMER COUNTRY MEMORY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
