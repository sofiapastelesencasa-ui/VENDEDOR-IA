import assert from 'node:assert/strict';
import type { ProductSheet } from '../shared/types.ts';
import {
  buildEnrollmentClosingMessage,
  generateValidatedSalesReply,
  isWaitingForEnrollmentAnswer,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  customerExplicitlyRequestsEnrollmentLink,
  isAffirmativeEnrollmentReply,
  isEnrollmentInvitationMessage,
  validateSalesReply,
} from '../server/ai/validator.ts';
import { sendCtaEnrollmentWithFallback } from '../server/whatsapp/replyDispatcher.ts';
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
  affiliateLink: 'https://go.hotmart.com/X99999999A',
  extraInfo: '',
};

const CLOSING_INVITE_MSG = [
  '🎉 *¡Tenemos una promoción especial para ti!*',
  '🔥 Ahora puedes conseguirlo por solo *19 dólares*.',
  'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
  'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
  '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
].join('\n\n');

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

  await test('Identifica correctamente invitaciones de inscripción y excluye preguntas de precio o seguimiento post-enlace', () => {
    assert.equal(isEnrollmentInvitationMessage(CLOSING_INVITE_MSG), true);
    assert.equal(isEnrollmentInvitationMessage('¿Te gustaría que te ayude con tu inscripción?'), true);
    assert.equal(isEnrollmentInvitationMessage('¿Te ayudo con tu inscripción?'), true);
    assert.equal(isEnrollmentInvitationMessage('¿Quieres empezar el curso?'), true);
    assert.equal(isEnrollmentInvitationMessage('¿Te gustaría reservar tu lugar?'), true);
    assert.equal(isEnrollmentInvitationMessage('¿Quieres que te envíe el enlace de inscripción?'), true);

    // Exclusions
    assert.equal(
      isEnrollmentInvitationMessage(
        '¿Te paso los precios y el *bono especial* de esta semana para que los revises *sin compromiso*? 😊',
      ),
      false,
    );
    assert.equal(
      isEnrollmentInvitationMessage(
        '¿Quieres que te cuente cuánto cuesta y la promoción que tenemos ahora? 😊',
      ),
      false,
    );
    assert.equal(
      isEnrollmentInvitationMessage(
        '¿Pudiste ver el enlace de inscripción? Si te surgió alguna duda o inconveniente para reservar tu lugar, cuéntame y con gusto te ayudo 😊',
      ),
      false,
    );
    assert.equal(isEnrollmentInvitationMessage('¿Desde qué país me escribes?'), false);
  });

  await test('Todas las respuestas afirmativas tras "¿Te gustaría que te ayude con tu inscripción?" envían el enlace de inmediato', async () => {
    const affirmatives = [
      'Sí.',
      'Sip.',
      'Sii.',
      'Claro.',
      'Por supuesto.',
      'Está bien.',
      'Dale.',
      'Vamos.',
      'Me interesa.',
      'Envíamelo.',
      'Quiero inscribirme.',
      'Ayúdame.',
      'Perfecto.',
      'De acuerdo.',
      'Sí, por favor 😊',
      'Claro que sí!!',
      'Dale, perfecto',
      'Sí, quiero inscribirme',
    ];

    let geminiCalls = 0;
    const hooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            throw new Error('No debería llamar a Gemini en respuestas afirmativas directas.');
          },
        } as never,
      },
    };

    for (const phrase of affirmatives) {
      assert.equal(
        isAffirmativeEnrollmentReply([phrase]),
        true,
        `Expected affirmative recognition for: ${phrase}`,
      );

      const res = await generateValidatedSalesReply(
        {
          product: TEST_PRODUCT,
          productPrices: [],
          history: [
            { direction: 'entrante', sender: 'cliente', body: 'Quiero información' },
            { direction: 'saliente', sender: 'ia', body: CLOSING_INVITE_MSG },
          ],
          currentStatus: 'interesado',
          linkAlreadySent: false,
          introInfoAlreadySent: true,
          latestCustomerMessages: [phrase],
          primaryModel: 'gemini-3.1-flash-lite',
        },
        hooks,
      );

      assert.equal(res.validatorPassed, true, `Failed for "${phrase}"`);
      assert.equal(res.suggestedStatus, 'enlace_enviado', `Status failed for "${phrase}"`);
      assert.equal(res.linkIncluded, true, `linkIncluded failed for "${phrase}"`);
      assert.equal(res.presentationMessages, undefined, `Should not send 3-part presentation`);
      assert.ok(
        res.replyText.includes(`🔗 ${TEST_PRODUCT.affiliateLink}`),
        `Missing exact affiliate link in replyText for "${phrase}"`,
      );
      assert.ok(
        res.replyText.includes('métodos de pago disponibles en tu país'),
        `Missing payment methods clarification for "${phrase}"`,
      );
      assert.equal(
        (res.replyText.match(/\?/g) || []).length,
        0,
        `Closing reply must not ask unnecessary questions for "${phrase}"`,
      );
      assert.equal(res.ctaEnrollment?.buttonUrl, TEST_PRODUCT.affiliateLink);
      assert.equal(res.ctaEnrollment?.bodyText, res.replyText);
    }

    assert.equal(geminiCalls, 0);
  });

  await test('Invitaciones equivalentes de compra también cierran inmediatamente al aceptar', async () => {
    const equivalentInvites = [
      '¿Te gustaría reservar tu lugar?',
      '¿Quieres empezar el curso?',
      '¿Te gustaría acceder al curso?',
    ];

    for (const invite of equivalentInvites) {
      const history = [{ direction: 'saliente' as const, sender: 'ia' as const, body: invite }];
      assert.equal(isWaitingForEnrollmentAnswer(history), true, `Expected true for: ${invite}`);

      const res = await generateValidatedSalesReply({
        product: TEST_PRODUCT,
        productPrices: [],
        history,
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Dale'],
      });
      assert.equal(res.linkIncluded, true);
      assert.equal(res.suggestedStatus, 'enlace_enviado');
      assert.ok(res.replyText.includes(TEST_PRODUCT.affiliateLink));
    }
  });

  await test('Negativas, dudas o preguntas sustantivas NO envían el enlace a la fuerza', async () => {
    for (const msg of ['No gracias', 'Ahora no', 'Lo voy a pensar', 'Es muy caro']) {
      assert.equal(isAffirmativeEnrollmentReply([msg]), false, `Expected false for: ${msg}`);
      assert.equal(
        customerExplicitlyRequestsEnrollmentLink([msg]),
        false,
        `Expected false explicit link for: ${msg}`,
      );
    }

    let geminiCalledForFormatQuestion = false;
    const res = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: [{ direction: 'saliente', sender: 'ia', body: CLOSING_INVITE_MSG }],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Sí, pero ¿cómo son las clases?'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      {
        aiClientOverride: {
          models: {
            generateContent: async () => {
              geminiCalledForFormatQuestion = true;
              return {
                text: JSON.stringify({
                  replyText:
                    'Son *clases grabadas* que puedes ver a tu ritmo, y además tenemos *una clase en vivo semanal por Zoom*. ¿Te gustaría que te envíe tu enlace de inscripción?',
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
                  reasoning: 'Responde duda de formato.',
                }),
              } as never;
            },
          } as never,
        },
      },
    );

    assert.equal(geminiCalledForFormatQuestion, true);
    assert.equal(res.validatorPassed, true, res.validatorReasons.join(' | '));
    assert.equal(res.linkIncluded, false);
  });

  await test('Evita reenviar el enlace repetidamente cuando linkAlreadySent = true salvo que el cliente lo pida de nuevo', async () => {
    let geminiCalls = 0;
    const followUpHistory = [
      {
        direction: 'saliente' as const,
        sender: 'ia' as const,
        body: '¿Pudiste ver el enlace de inscripción? Si te surgió alguna duda, cuéntame y con gusto te ayudo 😊',
      },
    ];

    const resGenericAck = await generateValidatedSalesReply(
      {
        product: TEST_PRODUCT,
        productPrices: [],
        history: followUpHistory,
        currentStatus: 'enlace_enviado',
        linkAlreadySent: true,
        introInfoAlreadySent: true,
        latestCustomerMessages: ['Sí, perfecto'],
        primaryModel: 'gemini-3.1-flash-lite',
      },
      {
        aiClientOverride: {
          models: {
            generateContent: async () => {
              geminiCalls += 1;
              return {
                text: JSON.stringify({
                  replyText:
                    '¡Qué bueno! 😊 Si te surge cualquier duda al completar tu inscripción me cuentas por aquí.',
                  isThreePartPresentation: false,
                  presentationMessage1: '',
                  presentationMessage2: '',
                  presentationMessage3: '',
                  suggestedStatus: 'enlace_enviado',
                  optOutDetected: false,
                  linkIncluded: false,
                  linkUrl: '',
                  needsHumanReview: false,
                  extractedCustomerName: '',
                  extractedCustomerCity: '',
                  extractedCustomerCountryCode: '',
                  cityCountryAmbiguous: false,
                  selectedMediaIds: [],
                  reasoning: 'No reenvía el enlace sin solicitud explícita.',
                }),
              } as never;
            },
          } as never,
        },
      },
    );

    assert.equal(geminiCalls, 1);
    assert.equal(resGenericAck.linkIncluded, false);
    assert.equal(resGenericAck.suggestedStatus, 'enlace_enviado');

    // Explicit request to resend -> immediately sends exact affiliateLink
    const resResend = await generateValidatedSalesReply({
      product: TEST_PRODUCT,
      productPrices: [],
      history: followUpHistory,
      currentStatus: 'enlace_enviado',
      linkAlreadySent: true,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['Envíamelo de nuevo por favor, no encuentro el link'],
    });

    assert.equal(resResend.linkIncluded, true);
    assert.equal(resResend.suggestedStatus, 'enlace_enviado');
    assert.ok(resResend.replyText.includes(TEST_PRODUCT.affiliateLink));
  });

  await test('Validador rechaza dudas/preguntas innecesarias cuando el cliente ya aceptó inscribirse y valida el enlace exacto', async () => {
    const stalledReply = validateSalesReply({
      replyText: '¡Qué bien! ¿Quieres que te envíe el enlace de inscripción?',
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí, soy de Perú y quiero inscribirme'],
      linkIncluded: false,
      answeringEnrollmentOffer: true,
    });
    assert.equal(stalledReply.valid, false);

    const wrongUrlReply = validateSalesReply({
      replyText: buildEnrollmentClosingMessage('https://fake-url.com/scam'),
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí'],
      linkIncluded: true,
      linkUrl: 'https://fake-url.com/scam',
      answeringEnrollmentOffer: true,
    });
    assert.equal(wrongUrlReply.valid, false);

    const validClosing = validateSalesReply({
      replyText: buildEnrollmentClosingMessage(TEST_PRODUCT.affiliateLink),
      product: TEST_PRODUCT,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí'],
      linkIncluded: true,
      linkUrl: TEST_PRODUCT.affiliateLink,
      answeringEnrollmentOffer: true,
    });
    assert.equal(validClosing.valid, true, validClosing.reasons.join(' | '));
  });

  await test('Plan B de WhatsApp no duplica la URL cuando el mensaje de cierre ya incluye 🔗 {ENLACE_DE_AFILIADO}', async () => {
    const sentTexts: string[] = [];
    const provider: WhatsAppProvider = {
      providerName: 'fake-fallback',
      isConfigured: () => true,
      getMissingCredentials: () => [],
      verifyWebhookSignature: () => ({ valid: true }),
      sendTextMessage: async (_to, body) => {
        sentTexts.push(body);
        return { sent: true, messageId: 'wamid.txt.1' };
      },
      sendImageMessage: async () => ({ sent: false, error: 'skip' }),
      sendCtaUrlMessage: async () => ({ sent: false, error: 'cta_url unsupported' }),
    };

    const closingBody = buildEnrollmentClosingMessage(TEST_PRODUCT.affiliateLink);
    const outcome = await sendCtaEnrollmentWithFallback(provider, '573001112233', {
      bodyText: closingBody,
      buttonDisplayText: 'Inscribirme ahora',
      buttonUrl: TEST_PRODUCT.affiliateLink,
    });

    assert.equal(outcome.sent, true);
    assert.equal(sentTexts.length, 1);
    const occurrences = sentTexts[0].split(TEST_PRODUCT.affiliateLink).length - 1;
    assert.equal(occurrences, 1, 'Expected affiliate URL to appear exactly once in fallback text');
  });

  console.log(`\nALL ${passed} ENROLLMENT CLOSE TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
