import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type ProductPriceRecord,
  type ProductSheet,
} from '../shared/types.ts';
import {
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  customerAskedAboutInstallments,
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

  await test('DEFAULT_STYLE_GUIDE incluye la regla de cuotas por país y las opciones confirmadas de Perú', () => {
    assert.ok(DEFAULT_STYLE_GUIDE.includes('PAGOS EN CUOTAS SEGÚN EL PAÍS'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('2 cuotas de S/ 35.00'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('3 cuotas de S/ 23.33'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('11 cuotas de S/ 6.36'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('12 cuotas de S/ 5.83'));
    assert.ok(DEFAULT_STYLE_GUIDE.includes('*S/ 70.00 soles*'));
    assert.ok(/exhibici[oó]n/i.test(DEFAULT_STYLE_GUIDE));
  });

  await test('Detecta preguntas de cuotas y rechaza decir que solo se paga en una exhibición', () => {
    assert.equal(customerAskedAboutInstallments(['¿Se puede pagar en cuotas?']), true);
    assert.equal(customerAskedAboutInstallments(['¿Tienen meses sin intereses o plazos?']), true);
    assert.equal(customerAskedAboutInstallments(['¿Cuánto cuesta el curso?']), false);

    const singlePaymentReply = validateSalesReply({
      replyText: 'Lo siento, el curso solamente se puede pagar en una exhibición.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'MX',
      productPrices: TEST_PRICES,
    });
    assert.equal(singlePaymentReply.valid, false);
    assert.ok(singlePaymentReply.reasons.some((r) => /exhibici[oó]n/i.test(r)));
  });

  await test('Si aún no se conoce el país y pregunta por cuotas, exige identificar el país primero y rechaza cuotas de Perú', () => {
    const missingCountryQuestion = validateSalesReply({
      replyText: 'Sí, en Hotmart puedes consultar si hay cuotas disponibles en el enlace.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: '',
      productPrices: TEST_PRICES,
    });
    assert.equal(missingCountryQuestion.valid, false);
    assert.ok(missingCountryQuestion.reasons.some((r) => /pa[ií]s/i.test(r)));

    const leakedPeruInUnknown = validateSalesReply({
      replyText: 'Puedes pagarlo en 2 cuotas de S/ 35.00 o 3 cuotas de S/ 23.33. ¿De qué país me escribes?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: '',
      productPrices: TEST_PRICES,
    });
    assert.equal(leakedPeruInUnknown.valid, false);
    assert.ok(leakedPeruInUnknown.reasons.some((r) => /Per[uú]/i.test(r)));

    const asksCountryCleanly = validateSalesReply({
      replyText:
        '¡Claro que sí! 😊 Las opciones de pago en cuotas dependen del país desde donde realices la compra. ¿De qué país nos escribes para orientarte mejor?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: '',
      productPrices: TEST_PRICES,
    });
    assert.equal(asksCountryCleanly.valid, true);
  });

  await test('Para Perú acepta las opciones confirmadas del checkout y rechaza cuotas inventadas o intereses', async () => {
    const validPeruReply = [
      '¡Claro que sí! 😊 En Perú Hotmart te ofrece estas opciones en el checkout:',
      '- 2 cuotas de S/ 35.00\n- 3 cuotas de S/ 23.33\n- 11 cuotas de S/ 6.36\n- 12 cuotas de S/ 5.83',
      'El precio total es *S/ 70.00 soles*. ¿Te gustaría que te ayude con tu inscripción? ❤️',
    ].join('\n\n');

    const validOutcome = validateSalesReply({
      replyText: validPeruReply,
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Se puede pagar en cuotas?'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
    });
    assert.equal(validOutcome.valid, true, validOutcome.reasons.join(' | '));

    const wrongPeruCount = validateSalesReply({
      replyText: 'En Perú puedes elegir 6 cuotas de S/ 12.00 con un precio total de *S/ 70.00 soles*.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
    });
    assert.equal(wrongPeruCount.valid, false);

    const wrongPeruPair = validateSalesReply({
      replyText: 'En Perú tienes 2 cuotas de S/ 23.33 y el total es *S/ 70.00 soles*.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
    });
    assert.equal(wrongPeruPair.valid, false);

    const inventedInterest = validateSalesReply({
      replyText: 'En Perú tienes 3 cuotas de S/ 23.33 sin intereses, total *S/ 70.00 soles*.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'PE',
      productPrices: TEST_PRICES,
    });
    assert.equal(inventedInterest.valid, false);

    // Flujo completo cuando el cliente dice su ciudad (Lima) en el mismo mensaje
    let capturedPrompt = '';
    const hooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const config = (req as { config?: { systemInstruction?: string } }).config;
            capturedPrompt = config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText: validPeruReply,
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
                reasoning: 'Cliente de Lima (Perú) preguntó por cuotas',
              }),
            };
          },
        } as never,
      },
    };

    const result = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [],
        customerCountry: '',
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        styleGuide: 'Guía personalizada heredada sin sección de cuotas',
        latestCustomerMessages: ['¿Puedo pagar en cuotas? Soy de Lima'],
      },
      hooks,
    );

    assert.equal(result.validatorPassed, true);
    assert.equal(result.extractedCustomerCountry, 'PE');
    assert.ok(capturedPrompt.includes('REGLA OBLIGATORIA DE PAGOS EN CUOTAS SEGÚN EL PAÍS'));
    assert.ok(capturedPrompt.includes('2 cuotas de S/ 35.00'));
  });

  await test('Para otros países (Colombia/México) usa respuesta general hacia el enlace y bloquea cuotas inventadas o de Perú', async () => {
    const generalExample = [
      '¡Claro que sí! 😊 Puedes tener la posibilidad de pagar en cuotas. Las opciones disponibles dependen del país desde donde realices tu compra. ❤️',
      'Al ingresar a nuestro enlace de inscripción, Hotmart te mostrará las alternativas de pago disponibles para tu país, incluyendo las cuotas que puedas seleccionar.',
    ].join('\n\n');

    let capturedPromptCO = '';
    const hooksCO: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const config = (req as { config?: { systemInstruction?: string } }).config;
            capturedPromptCO = config?.systemInstruction || '';
            return {
              text: JSON.stringify({
                replyText: generalExample,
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
                reasoning: 'Respuesta general de cuotas por país para Colombia',
              }),
            };
          },
        } as never,
      },
    };

    const coResult = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: TEST_PRICES,
        history: [],
        customerCountry: 'CO',
        currentStatus: 'interesado',
        linkAlreadySent: false,
        latestCustomerMessages: ['¿Se puede pagar en cuotas?'],
      },
      hooksCO,
    );
    assert.equal(coResult.validatorPassed, true);
    assert.ok(capturedPromptCO.includes('SIN CUOTAS CONFIRMADAS PARA ESTE PAÍS'));
    assert.ok(capturedPromptCO.includes('NO uses las cuotas de Perú'));

    // Con enlace ya enviado en México también pasa dirigiendo al enlace ya enviado
    const mxAlreadySent = validateSalesReply({
      replyText:
        '¡Claro que sí! 😊 Puedes tener la posibilidad de pagar en cuotas según las opciones habilitadas por Hotmart en México. Puedes revisar allí mismo en el enlace de inscripción que ya te envié los métodos de pago disponibles para ti. ❤️',
      product: TEST_PRODUCT,
      linkAlreadySent: true,
      latestCustomerMessages: ['¿Puedo pagar a plazos?'],
      customerCountry: 'MX',
      productPrices: TEST_PRICES,
    });
    assert.equal(mxAlreadySent.valid, true, mxAlreadySent.reasons.join(' | '));

    // Extrapolar cuotas de Perú a Colombia se rechaza
    const peruExtrapolatedToCO = validateSalesReply({
      replyText: 'En Colombia puedes pagar en 3 cuotas de S/ 23.33 a través de Hotmart en el enlace.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Se puede pagar en cuotas?'],
      customerCountry: 'CO',
      productPrices: TEST_PRICES,
    });
    assert.equal(peruExtrapolatedToCO.valid, false);

    // Inventar cuotas en México se rechaza
    const inventedMexicoQuotas = validateSalesReply({
      replyText:
        'En México puedes pagar hasta en 12 mensualidades con Hotmart. Entra al enlace de inscripción para verlo.',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
      customerCountry: 'MX',
      productPrices: TEST_PRICES,
    });
    assert.equal(inventedMexicoQuotas.valid, false);
  });

  console.log(`\nALL ${passed} INSTALLMENTS BY COUNTRY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
