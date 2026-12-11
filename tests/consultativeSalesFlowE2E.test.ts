import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_STYLE_GUIDE,
  PRICE_INVITATION_BASE,
  PRICE_INVITATION_WITH_BONUS,
  buildPriceInvitationQuestion,
  type AISalesTurnResult,
  type ConversationRecord,
  type CustomerRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
  type ScheduledTaskRecord,
} from '../shared/types.ts';
import {
  deriveCustomerMemoryFromConversation,
  detectExperienceFromMessages,
  extractCustomerCityFromMessages,
  extractCustomerNameFromMessages,
} from '../server/ai/customerMemory.ts';
import { validateSalesReply } from '../server/ai/validator.ts';
import {
  generateFollowupMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import { createMemoryRecoveryStorage, createRecoveryStore } from '../server/ai/recoveryStore.ts';
import { processSingleScheduledTask } from '../server/tasks/scheduler.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para preparar y vender postres en vaso desde casa.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: [
    'Aprende desde cero paso a paso aunque nunca hayas hecho postres',
    'Recetas rentables listas para emprender desde casa',
  ],
  features: ['Más de 40 clases paso a paso', 'Acceso inmediato de por vida'],
  courseContent: 'Más de 40 clases paso a paso grabadas más una clase en vivo semanal por Zoom.',
  modules: ['Módulo 1: Bases y cremas', 'Módulo 2: Postres fríos en vaso'],
  bonuses: [
    'Recetario de coberturas irresistibles',
    'Guía práctica de costos y precios de venta',
  ],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
  targetAudience: 'Personas que quieren aprender desde cero o emprender desde casa',
  faq: ['Acceso de por vida desde cualquier país'],
  objections: ['No tengo experiencia previa'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/POSTRES999',
  extraInfo: '',
};

const PRODUCT_VELAS_NO_BONUS: ProductSheet = {
  id: 'prod-velas',
  name: 'Velas Artesanales Rentables',
  isActive: true,
  description: 'Aprende a elaborar velas aromáticas artesanales con acabados profesionales.',
  price: 25,
  previousPrice: 59,
  currency: 'USD',
  benefits: ['Domina ceras y esencias desde cero', 'Crea colecciones listas para regalo'],
  features: ['24 lecciones prácticas', 'Lista de proveedores'],
  courseContent: '24 lecciones detalladas de ceras, mechas y aromas.',
  modules: ['Módulo 1: Tipos de cera', 'Módulo 2: Moldes y fragancias'],
  bonuses: [],
  guarantee: 'Garantía oficial de 15 días',
  targetAudience: 'Emprendedores creativos',
  faq: ['Acceso inmediato'],
  objections: ['Nunca he hecho velas'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/VELAS888',
  extraInfo: '',
};

const PRICES_POSTRES: ProductPriceRecord[] = [
  {
    id: 'pp-co',
    productId: PRODUCT_POSTRES.id,
    countryCode: 'CO',
    countryName: 'Colombia',
    currency: 'COP',
    amount: 69972,
    displayText: '$69.972 COP',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'pp-pe',
    productId: PRODUCT_POSTRES.id,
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
  productId: PRODUCT_POSTRES.id,
  purpose: 'portada',
  title: 'Portada Postres',
  imageUrl: 'https://cdn.example.com/postres-portada.png',
  caption: 'Curso de Postres en Vaso',
  whenToSend: 'En la presentación del curso',
  isActive: true,
  sortOrder: 0,
};

const MEDIA_BONOS: ProductMediaRecord = {
  id: 'media-bonos',
  productId: PRODUCT_POSTRES.id,
  purpose: 'bonos',
  title: 'Bonos Postres',
  imageUrl: 'https://cdn.example.com/postres-bonos.png',
  caption: '',
  whenToSend: 'Junto con los bonos',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_GARANTIA: ProductMediaRecord = {
  id: 'media-garantia',
  productId: PRODUCT_POSTRES.id,
  purpose: 'garantia',
  title: 'Garantía 7 días',
  imageUrl: 'https://cdn.example.com/garantia-7dias.png',
  caption: '7 días de garantía',
  whenToSend: 'Después de presentar la garantía de 7 días',
  isActive: true,
  sortOrder: 2,
};

const EXPECTED_WELCOME = `HOLA 👋🏻, GRACIAS POR COMUNICARTE. 💕

Soy el asistente virtual de María Gutiérrez 🤝

Antes de continuar, cuéntame:

▪️ ¿Cuál es tu nombre?
▪️ ¿Desde qué ciudad nos escribes?

Con gusto te brindaré toda la información. 😊`;

const TEST_SETTINGS: PlatformSettings = {
  debounceSeconds: 4,
  introDelayMinutes: 5,
  followup1Hours: 3,
  followup2Hours: 20,
  maxFollowups: 2,
  quietHoursStart: '23:55',
  quietHoursEnd: '23:56',
  quietHoursTimezone: 'America/Lima',
  activeProductId: PRODUCT_POSTRES.id,
  autoReplyNonTextMessage: '',
  primaryGeminiModel: 'gemini-3.1-flash-lite',
  fallbackGeminiModel: 'gemini-2.5-flash',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: EXPECTED_WELCOME,
  sellerName: 'María Gutiérrez',
  styleGuide: DEFAULT_STYLE_GUIDE,
  priceFlow: 'ask_first',
};

function createSequenceMockAiHooks(
  responder: (params: { systemInstruction: string; contents: string }) => Record<string, unknown>,
): GeminiRuntimeHooks {
  return {
    aiClientOverride: {
      models: {
        generateContent: async (req: unknown) => {
          const r = req as {
            contents?: string;
            config?: { systemInstruction?: string };
          };
          const payload = responder({
            systemInstruction: r.config?.systemInstruction || '',
            contents: typeof r.contents === 'string' ? r.contents : '',
          });
          return {
            text: JSON.stringify(payload),
          };
        },
      } as never,
    },
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-e2e-1',
    customerId: 'cust-e2e-1',
    phone: '573001112233',
    customerName: 'Laura',
    customerCity: 'Bogotá',
    customerCountry: 'CO',
    commercialStatus: 'en_conversacion',
    productId: PRODUCT_POSTRES.id,
    aiActive: true,
    optOut: false,
    linkSent: false,
    needsHuman: false,
    humanReason: '',
    waitNoticeSent: false,
    welcomeSent: true,
    lastMessagePreview: '',
    isSimulator: true,
    lifecycleState: 'activa',
    priceFlow: 'ask_first',
    lastCustomerMessageAt: '2026-12-08T10:00:00.000Z',
    createdAt: '2026-12-08T09:50:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
    ...overrides,
  };
}

function makeCustomer(overrides: Partial<CustomerRecord> = {}): CustomerRecord {
  return {
    id: 'cust-e2e-1',
    phone: '573001112233',
    name: 'Laura',
    city: 'Bogotá',
    country: 'CO',
    commercialStatus: 'en_conversacion',
    interestedProductId: PRODUCT_POSTRES.id,
    aiActive: true,
    optOut: false,
    internalNotes: '',
    source: 'simulator',
    lastMessageAt: '2026-12-08T10:00:00.000Z',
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

  await test('Fase 1: welcome_message en repository.ts tiene el texto exacto obligatorio con María Gutiérrez sin IA', async () => {
    const repoSource = await fs.readFile(path.join(process.cwd(), 'server/db/repository.ts'), 'utf8');
    assert.ok(repoSource.includes('María Gutiérrez'), 'Debe llevar acento en María Gutiérrez');
    assert.ok(
      repoSource.includes('▪️ ¿Cuál es tu nombre?\n▪️ ¿Desde qué ciudad nos escribes?'),
      'Debe contener las dos viñetas exactas de nombre y ciudad',
    );
    const memAfterWelcome = deriveCustomerMemoryFromConversation({
      customerId: 'c1',
      productId: PRODUCT_POSTRES.id,
      productName: PRODUCT_POSTRES.name,
      commercialStatus: 'en_conversacion',
      linkSent: false,
      messages: [
        {
          direction: 'entrante',
          body: 'Hola, quiero información',
          sender: 'cliente',
          status: 'received',
        },
        {
          direction: 'saliente',
          body: EXPECTED_WELCOME,
          sender: 'ia',
          status: 'welcome_message',
        },
      ],
    });
    assert.equal(memAfterWelcome.welcomeSent, true);
    assert.equal(memAfterWelcome.salesStage, 'recopilando_informacion');
  });

  await test('Fase 2: identificación completa (nombre + ciudad -> país), parcial (solo nombre) y ciudad ambigua', async () => {
    // Completa: Soy Laura, te escribo desde Bogotá.
    assert.equal(extractCustomerNameFromMessages(['Soy Laura, te escribo desde Bogotá.']), 'Laura');
    assert.equal(extractCustomerCityFromMessages(['Soy Laura, te escribo desde Bogotá.']), 'Bogotá');
    assert.equal(extractCustomerCityFromMessages(['Soy Carlos de Lima, ¿cuánto cuesta?']), 'Lima');

    const historyAfterWelcome: Array<{
      direction: 'entrante' | 'saliente';
      sender: 'cliente' | 'ia' | 'humano';
      status: string;
      body: string;
    }> = [
      { direction: 'entrante', sender: 'cliente', status: 'received', body: 'Hola, quiero info del curso' },
      { direction: 'saliente', sender: 'ia', status: 'welcome_message', body: EXPECTED_WELCOME },
    ];

    const seenInstructions: string[] = [];
    const hooksPhase2 = createSequenceMockAiHooks(({ systemInstruction }) => {
      seenInstructions.push(systemInstruction);
      return {
        replyText:
          '¡Mucho gusto, Laura! 💕 Qué alegría tenerte por aquí desde Bogotá.\n\nCuéntame algo, ¿ya tienes experiencia preparando postres en vaso o te gustaría aprender desde cero? 😊',
        isThreePartPresentation: false,
        presentationMessage1: '',
        presentationMessage2: '',
        presentationMessage3: '',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        linkUrl: '',
        needsHumanReview: false,
        extractedCustomerName: 'Laura',
        extractedCustomerCity: 'Bogotá',
        extractedCustomerCountryCode: 'CO',
        cityCountryAmbiguous: false,
        selectedMediaIds: [],
        reasoning: 'Fase 2 completa, pregunta 1 de experiencia previa',
      };
    });

    const phase2Result = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        history: historyAfterWelcome,
        latestCustomerMessages: ['Soy Laura, te escribo desde Bogotá.'],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        sellerName: 'María Gutiérrez',
        priceFlow: 'ask_first',
      },
      hooksPhase2,
    );

    assert.equal(phase2Result.validatorPassed, true);
    assert.equal(phase2Result.extractedCustomerName, 'Laura');
    assert.equal(phase2Result.extractedCustomerCity, 'Bogotá');
    assert.equal(phase2Result.extractedCustomerCountry, 'CO');
    assert.equal(phase2Result.presentationMessages, undefined, 'No debe saltar directo a presentación de 3 partes');
    assert.ok(seenInstructions[0].includes('FASE 2 / FASE 3'));

    // Parcial: Solo "Soy Laura" -> debe pedir únicamente la ciudad
    let partialPrompt = '';
    const hooksPartial = createSequenceMockAiHooks(({ systemInstruction }) => {
      partialPrompt = systemInstruction;
      return {
        replyText: '¡Mucho gusto, Laura! 💕 ¿Desde qué ciudad nos escribes? 😊',
        isThreePartPresentation: false,
        presentationMessage1: '',
        presentationMessage2: '',
        presentationMessage3: '',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        linkUrl: '',
        needsHumanReview: false,
        extractedCustomerName: 'Laura',
        extractedCustomerCity: '',
        extractedCustomerCountryCode: '',
        cityCountryAmbiguous: false,
        selectedMediaIds: [],
        reasoning: 'Falta ciudad únicamente',
      };
    });

    const partialResult = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [],
        maxMediaForTurn: 0,
        history: historyAfterWelcome,
        latestCustomerMessages: ['Soy Laura'],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        priceFlow: 'ask_first',
      },
      hooksPartial,
    );
    assert.equal(partialResult.validatorPassed, true);
    assert.ok(partialPrompt.includes('falta su ciudad'));

    // Ciudad ambigua: "Soy Laura de Córdoba" -> pregunta país sin adivinar
    const hooksAmbiguous = createSequenceMockAiHooks(() => ({
      replyText: '¡Mucho gusto, Laura! 💕 ¿Desde qué país nos escribes para darte la información exacta? 😊',
      isThreePartPresentation: false,
      presentationMessage1: '',
      presentationMessage2: '',
      presentationMessage3: '',
      suggestedStatus: 'en_conversacion',
      optOutDetected: false,
      linkIncluded: false,
      linkUrl: '',
      needsHumanReview: false,
      extractedCustomerName: 'Laura',
      extractedCustomerCity: 'Córdoba',
      extractedCustomerCountryCode: '',
      cityCountryAmbiguous: true,
      selectedMediaIds: [],
      reasoning: 'Córdoba existe en varios países',
    }));

    const ambiguousResult = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [],
        maxMediaForTurn: 0,
        history: historyAfterWelcome,
        latestCustomerMessages: ['Soy Laura de Córdoba'],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        priceFlow: 'ask_first',
      },
      hooksAmbiguous,
    );
    assert.equal(ambiguousResult.validatorPassed, true);
    assert.equal(ambiguousResult.cityCountryAmbiguous, true);
    assert.equal(ambiguousResult.extractedCustomerCountry, undefined);
  });

  await test('Fase 3 y 4: detecta 3 niveles de experiencia, adapta presentación con bono especial y valida anti-repetición', async () => {
    assert.equal(
      detectExperienceFromMessages({
        latestCustomerMessages: ['No tengo experiencia, quiero aprender desde cero para emprender'],
      }).level,
      'sin_experiencia',
    );
    assert.equal(
      detectExperienceFromMessages({
        latestCustomerMessages: ['He hecho algunos postres caseros, tengo poca experiencia pero quiero mejorar'],
      }).level,
      'poca_experiencia',
    );
    assert.equal(
      detectExperienceFromMessages({
        latestCustomerMessages: ['Ya tengo un negocio de repostería y vendo tortas, quiero ampliar mi menú'],
      }).level,
      'con_experiencia',
    );

    const historyAskingExp = [
      { direction: 'entrante' as const, sender: 'cliente' as const, status: 'received', body: 'Hola quiero info' },
      { direction: 'saliente' as const, sender: 'ia' as const, status: 'welcome_message', body: EXPECTED_WELCOME },
      {
        direction: 'entrante' as const,
        sender: 'cliente' as const,
        status: 'received',
        body: 'Soy Laura, te escribo desde Bogotá.',
      },
      {
        direction: 'saliente' as const,
        sender: 'ia' as const,
        status: 'simulated',
        body: '¡Mucho gusto, Laura! 💕 Qué alegría tenerte por aquí.\n\nCuéntame algo, ¿ya tienes experiencia preparando postres en vaso o te gustaría aprender desde cero? 😊',
      },
    ];

    let capturedInstruction = '';
    const hooksPhase3to4 = createSequenceMockAiHooks(({ systemInstruction }) => {
      capturedInstruction = systemInstruction;
      return {
        replyText: '',
        isThreePartPresentation: true,
        presentationMessage1:
          '¡Me encanta que quieras empezar desde cero para emprender, Laura! 💕 El *curso de postres en vaso* es un *curso 100 % online* diseñado paso a paso para que logres resultados deliciosos.\n\n✅ Más de 40 clases paso a paso\n✅ Bases y cremas irresistibles\n✅ Empaque y conservación profesional',
        presentationMessage2:
          'Y además te llevas 2 bonos 🎁\n\n🎁 Recetario de coberturas irresistibles para decorar cada vaso\n🎁 Guía práctica de costos y precios de venta para emprender con rentabilidad',
        presentationMessage3: PRICE_INVITATION_WITH_BONUS,
        suggestedStatus: 'interesado',
        optOutDetected: false,
        linkIncluded: false,
        linkUrl: '',
        needsHumanReview: false,
        extractedCustomerName: 'Laura',
        extractedCustomerCity: 'Bogotá',
        extractedCustomerCountryCode: 'CO',
        cityCountryAmbiguous: false,
        selectedMediaIds: [],
        extractedExperienceLevel: 'sin_experiencia',
        extractedMotivation: 'emprender',
        reasoning: 'Fase 4 tras conocer experiencia sin_experiencia',
      };
    });

    const presResult = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        customerName: 'Laura',
        customerCity: 'Bogotá',
        customerCountry: 'CO',
        history: historyAskingExp,
        latestCustomerMessages: ['No tengo experiencia, quiero aprender desde cero para emprender'],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        priceFlow: 'ask_first',
      },
      hooksPhase3to4,
    );

    assert.equal(presResult.validatorPassed, true, presResult.validatorReasons?.join('; '));
    assert.equal(presResult.extractedExperienceLevel, 'sin_experiencia');
    assert.ok(presResult.extractedMotivation?.toLowerCase().includes('emprender'));
    assert.equal(presResult.presentationMessages?.length, 3);
    assert.equal(presResult.presentationMessages?.[0].media?.purpose, 'portada');
    assert.equal(presResult.presentationMessages?.[1].media?.purpose, 'bonos');
    assert.equal(presResult.presentationMessages?.[2].text, PRICE_INVITATION_WITH_BONUS);
    assert.ok(capturedInstruction.includes('FASE 3 -> FASE 4'));

    // Si el producto NO tiene bonos, no debe inventar "bono especial"
    assert.equal(
      buildPriceInvitationQuestion(PRODUCT_VELAS_NO_BONUS).includes('bono especial'),
      false,
    );
    assert.equal(PRICE_INVITATION_BASE.includes('bono especial'), false);

    // Anti-repetición en validator: bloquear re-preguntar nombre, ciudad o experiencia cuando ya se conocen
    const dupCheck = validateSalesReply({
      replyText: '¿Cómo te llamas, desde qué ciudad escribes y ya tienes experiencia previa?',
      product: PRODUCT_POSTRES,
      linkAlreadySent: false,
      latestCustomerMessages: ['Sí, me interesa saber el precio'],
      customerCity: 'Bogotá',
      knownExperienceLevel: 'sin_experiencia',
      customerMemory: deriveCustomerMemoryFromConversation({
        customerId: 'cust-dup',
        customerName: 'Laura',
        customerCity: 'Bogotá',
        customerCountry: 'CO',
        productId: PRODUCT_POSTRES.id,
        productName: PRODUCT_POSTRES.name,
        commercialStatus: 'en_conversacion',
        linkSent: false,
        messages: [
          ...historyAskingExp.map((m, i) => ({
            id: `hd-${i}`,
            conversationId: 'cd',
            customerId: 'cust-dup',
            ...m,
          })),
          {
            id: 'hd-last',
            conversationId: 'cd',
            customerId: 'cust-dup',
            direction: 'entrante',
            sender: 'cliente',
            status: 'received',
            body: 'No tengo experiencia, quiero aprender desde cero',
          },
        ],
      }),
    });
    assert.equal(dupCheck.valid, false);
    assert.ok(dupCheck.reasons.some((r) => r.includes('nombre')));
    assert.ok(dupCheck.reasons.some((r) => r.includes('ciudad')));
    assert.ok(dupCheck.reasons.some((r) => r.includes('experiencia')));
  });

  await test('Atajo directo de precio: "Soy Carlos de Lima, ¿cuánto cuesta?" no retrasa con preguntas extra', async () => {
    const hooksDirect = createSequenceMockAiHooks(() => ({
      replyText: [
        '¡Hola, Carlos! 😊 Ahora el *curso de postres en vaso* está en promoción por solo *S/ 70.00 soles* (equivale a 19 dólares), antes costaba US$ 49.90 dólares 😍',
        '¿Te gustaría aprovechar esta promoción e inscribirte?',
      ].join('\n'),
      isThreePartPresentation: false,
      presentationMessage1: '',
      presentationMessage2: '',
      presentationMessage3: '',
      suggestedStatus: 'interesado',
      optOutDetected: false,
      linkIncluded: false,
      linkUrl: '',
      needsHumanReview: false,
      extractedCustomerName: 'Carlos',
      extractedCustomerCity: 'Lima',
      extractedCustomerCountryCode: 'PE',
      cityCountryAmbiguous: false,
      selectedMediaIds: [],
      reasoning: 'Atajo directo en 2 líneas cuando pregunta por precio',
    }));

    const directResult = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        history: [
          { direction: 'entrante', sender: 'cliente', status: 'received', body: 'Hola' },
          { direction: 'saliente', sender: 'ia', status: 'welcome_message', body: EXPECTED_WELCOME },
        ],
        latestCustomerMessages: ['Soy Carlos de Lima, ¿cuánto cuesta?'],
        currentStatus: 'en_conversacion',
        linkAlreadySent: false,
        introInfoAlreadySent: false,
        priceFlow: 'ask_first',
      },
      hooksDirect,
    );

    assert.equal(directResult.validatorPassed, true, directResult.validatorReasons?.join('; '));
    assert.equal(directResult.extractedCustomerName, 'Carlos');
    assert.equal(directResult.extractedCustomerCity, 'Lima');
    assert.equal(directResult.extractedCustomerCountry, 'PE');
    assert.ok(directResult.replyText.includes('S/ 70.00 soles'));
    assert.equal(directResult.replyText.includes('experiencia'), false);
  });

  await test('Fase 5: aceptación de precio entrega precio CO + garantía sin caption, y confirmación positiva envía enlace oficial', async () => {
    const historyAfterInvite = [
      { direction: 'entrante' as const, sender: 'cliente' as const, status: 'received', body: 'Soy Laura de Bogotá' },
      { direction: 'saliente' as const, sender: 'ia' as const, status: 'simulated', body: PRICE_INVITATION_WITH_BONUS },
    ];

    const hooksPrice = createSequenceMockAiHooks(() => ({
      replyText: [
        '🎉 *¡Tenemos una promoción especial para ti!*',
        '🔥 Ahora puedes conseguirlo por solo *$69.972 COP pesos colombianos* (equivale a 19 dólares).',
        'Antes tenía un precio de US$ 49.90 dólares, pero ahora puedes aprovechar este precio promocional 😍',
        'Además tienes *7 días de garantía* para probarlo con tranquilidad ✅',
        '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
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
      extractedCustomerName: 'Laura',
      extractedCustomerCity: 'Bogotá',
      extractedCustomerCountryCode: 'CO',
      cityCountryAmbiguous: false,
      selectedMediaIds: [],
      reasoning: 'Entrega precio local CO y garantía',
    }));

    const priceReply = await generateValidatedSalesReply(
      {
        product: PRODUCT_POSTRES,
        productPrices: PRICES_POSTRES,
        availableMedia: [MEDIA_PORTADA, MEDIA_BONOS, MEDIA_GARANTIA],
        maxMediaForTurn: 3,
        customerName: 'Laura',
        customerCity: 'Bogotá',
        customerCountry: 'CO',
        history: historyAfterInvite,
        latestCustomerMessages: ['Sí, por favor pásamelo'],
        currentStatus: 'interesado',
        linkAlreadySent: false,
        introInfoAlreadySent: true,
        priceFlow: 'ask_first',
      },
      hooksPrice,
    );

    assert.equal(priceReply.validatorPassed, true, priceReply.validatorReasons?.join('; '));
    assert.ok(priceReply.replyText.includes('$69.972 COP pesos colombianos'));
    assert.equal(priceReply.selectedMediaItems?.[0]?.purpose, 'garantia');
    assert.equal(priceReply.selectedMediaItems?.[0]?.caption, '');

    // Cierre automático cuando acepta inscribirse
    const closeReply = await generateValidatedSalesReply({
      product: PRODUCT_POSTRES,
      productPrices: PRICES_POSTRES,
      availableMedia: [],
      maxMediaForTurn: 0,
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'CO',
      history: [
        ...historyAfterInvite,
        {
          direction: 'saliente',
          sender: 'ia',
          status: 'simulated',
          body: '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
        },
      ],
      latestCustomerMessages: ['Sí, quiero inscribirme'],
      currentStatus: 'interesado',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      priceFlow: 'ask_first',
    });

    assert.equal(closeReply.validatorPassed, true);
    assert.equal(closeReply.linkIncluded, true);
    assert.equal(closeReply.suggestedStatus, 'enlace_enviado');
    assert.ok(closeReply.replyText.includes(PRODUCT_POSTRES.affiliateLink));
  });

  await test('Fase 6: seguimiento automático (followup_1 consultivo, followup_2 distinto y reglas de cancelación/bloqueo)', async () => {
    const nowMs = Date.now();
    const inboundIso = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();
    const replyIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const runAtIso = new Date(nowMs - 5 * 60 * 1000).toISOString();
    const conv = makeConversation({ lastCustomerMessageAt: inboundIso, updatedAt: replyIso });
    const cust = makeCustomer({ lastMessageAt: inboundIso });
    const messagesBase: MessageRecord[] = [
      {
        id: 'f-m1',
        conversationId: conv.id,
        customerId: conv.customerId,
        direction: 'entrante',
        body: 'Soy Laura, te escribo desde Bogotá.',
        sender: 'cliente',
        status: 'received',
        createdAt: inboundIso,
      },
      {
        id: 'f-m2',
        conversationId: conv.id,
        customerId: conv.customerId,
        direction: 'saliente',
        body: 'El *curso de postres en vaso* es un *curso 100 % online*...\n\n✅ Más de 40 clases paso a paso\n✅ Recetas rentables',
        sender: 'ia',
        status: 'simulated',
        createdAt: replyIso,
      },
    ];

    const memBeforeFollowup = deriveCustomerMemoryFromConversation({
      customerId: cust.id,
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'CO',
      productId: PRODUCT_POSTRES.id,
      productName: PRODUCT_POSTRES.name,
      commercialStatus: 'interesado',
      linkSent: false,
      hasPendingFollowups: true,
      messages: messagesBase,
    });
    assert.equal(memBeforeFollowup.followupStatus, 'programado');

    let capturedFollowupPrompt = '';
    const followupAiHooks = createSequenceMockAiHooks(({ systemInstruction }) => {
      capturedFollowupPrompt = systemInstruction;
      return {
        replyText:
          '¡Hola, Laura! 😊 ¿Pudiste revisar la información del curso que te compartí? Si tienes alguna duda, estoy aquí para ayudarte. 💕',
        reasoning: 'Seguimiento 1 consultivo',
      };
    });

    const f1Res = await generateFollowupMessage(
      {
        followupType: 'followup_1',
        product: PRODUCT_POSTRES,
        history: messagesBase.map((m) => ({ direction: m.direction, sender: m.sender, body: m.body })),
        customerName: 'Laura',
        customerCity: 'Bogotá',
        customerCountry: 'CO',
        productPrices: PRICES_POSTRES,
        sellerName: 'María Gutiérrez',
        linkAlreadySent: false,
        currentStatus: 'interesado',
        customerMemory: memBeforeFollowup,
      },
      followupAiHooks,
    );
    assert.equal(f1Res.validatorPassed, true, f1Res.validatorReasons?.join('; '));
    assert.ok(capturedFollowupPrompt.includes('SEGUIMIENTO 1 (followup_1 — VENTA CONSULTIVA)'));
    assert.ok(f1Res.replyText.includes('Laura'));

    // Verificar processSingleScheduledTask con deps simulados: ejecuta followup_1 y bloquea compra_confirmada
    const sentTexts: string[] = [];
    const savedMessages: MessageRecord[] = [...messagesBase];
    let claimedStatusOutcome = '';
    const taskF1: ScheduledTaskRecord = {
      id: 'task-f1',
      customerId: cust.id,
      conversationId: conv.id,
      taskType: 'followup_1',
      runAt: runAtIso,
      status: 'processing',
      attempts: 1,
    };

    const recoveryStorage = createMemoryRecoveryStorage();
    let recoveryStore = createRecoveryStore(recoveryStorage);
    const provider: WhatsAppProvider = {
      providerName: 'mock',
      isConfigured: () => true,
      getMissingCredentials: () => [],
      verifyWebhookSignature: () => ({ ok: true, valid: true }),
      sendTextMessage: async (_to, body) => {
        sentTexts.push(body);
        return { sent: true, messageId: 'wa-f1' };
      },
      sendImageMessage: async () => ({ sent: true, messageId: 'wa-img' }),
      sendCtaUrlMessage: async () => ({ sent: true, messageId: 'wa-cta' }),
    };

    const makeExecOutcome = (overrideCust: Partial<CustomerRecord> = {}) =>
      processSingleScheduledTask(
        taskF1,
        provider,
        {
          ignoreQuietHoursCheck: true,
          deps: {
            claimScheduledTaskAtomically: async () => taskF1,
            getMultiProductRuntimeCatalog: async () => ({
              activeProduct: PRODUCT_POSTRES,
              allProducts: [PRODUCT_POSTRES, PRODUCT_VELAS_NO_BONUS],
              activeCatalog: [PRODUCT_POSTRES, PRODUCT_VELAS_NO_BONUS],
              allPrices: PRICES_POSTRES,
              settings: TEST_SETTINGS,
            }),
            getScheduledTaskExecutionContext: async () => ({
              customer: makeCustomer(overrideCust),
              conversation: conv,
              messages: savedMessages,
              alreadySentIntroInfo: true,
              customerMemory: memBeforeFollowup,
            }),
            recoveryStore,
            generateFollowupMessage: async () => ({
              replyText:
                '¡Hola, Laura! 😊 ¿Pudiste revisar la información del curso que te compartí? Si tienes alguna duda, estoy aquí para ayudarte. 💕',
              suggestedStatus: 'interesado',
              optOutDetected: false,
              linkIncluded: false,
              needsHumanReview: false,
              escalatedToHuman: false,
              aiUnavailable: false,
              isFollowupMessage: true,
              followupType: 'followup_1',
              attemptsLog: [],
              validatorPassed: true,
              validatorReasons: [],
              regenerated: false,
              reasoning: 'OK',
            }),
            generateIntroInfoMessage: async () => {
              throw new Error('No intro expected');
            },
            saveMessageAndTouchConversation: async (p: {
              conversationId: string;
              customerId: string;
              direction: 'entrante' | 'saliente';
              body: string;
              sender: 'cliente' | 'ia' | 'humano';
              status: string;
              createdAtIso?: string;
            }) => {
              const rec: MessageRecord = {
                id: `saved-${savedMessages.length + 1}`,
                conversationId: p.conversationId,
                customerId: p.customerId,
                direction: p.direction,
                body: p.body,
                sender: p.sender,
                status: p.status,
                createdAt: p.createdAtIso || '2026-12-08T13:00:05.000Z',
              };
              savedMessages.push(rec);
              return rec;
            },
            markScheduledTaskFinalStatus: async (p: { outcome: string }) => {
              claimedStatusOutcome = p.outcome;
            },
            hasPendingFollowupsForCustomer: async () => false,
            closeConversationTemporarily: async () => conv,
            markCustomerCommercialStatus: async () => undefined,
            markConversationHumanAttention: async () => undefined,
            recordConversationMediaError: async () => undefined,
            recordMediaSend: async () => undefined,
            recordResponseTiming: () => undefined,
          } as never,
        },
      );

    const execOk = await makeExecOutcome({ commercialStatus: 'interesado' });
    assert.equal(execOk.executed, true);
    assert.equal(claimedStatusOutcome, 'completed');
    assert.equal(sentTexts.length, 0, 'En modo simulador no debe enviarse a WhatsApp Cloud API');
    assert.ok(savedMessages.some((m) => m.status === 'followup_1' && m.direction === 'saliente'));

    // Estado posterior en memoria tras followup_1: en_seguimiento + followup_1_enviado
    const memAfterF1 = deriveCustomerMemoryFromConversation({
      customerId: cust.id,
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'CO',
      productId: PRODUCT_POSTRES.id,
      productName: PRODUCT_POSTRES.name,
      commercialStatus: 'interesado',
      linkSent: false,
      messages: savedMessages,
    });
    assert.equal(memAfterF1.followupStatus, 'followup_1_enviado');
    assert.equal(memAfterF1.salesStage, 'en_seguimiento');

    // No se envía followup si la compra está confirmada
    const execConfirmed = await makeExecOutcome({ commercialStatus: 'compra_confirmada' });
    assert.equal(execConfirmed.executed, false);
    assert.equal(claimedStatusOutcome, 'cancelled');

    // Bloqueo si existe trabajo activo en ai_recovery_queue
    recoveryStore = createRecoveryStore(
      createMemoryRecoveryStorage({
        jobs: [
          {
            id: 'rec-active-e2e',
            alertId: 'gerr-e2e',
            conversationId: conv.id,
            customerId: cust.id,
            customerLabel: 'Laura',
            isSimulator: true,
            source: 'simulator',
            attempts: 1,
            maxAttempts: 4,
            status: 'pending',
            nextRunAt: '2026-12-08T13:05:00.000Z',
            lastErrorCode: 503,
            lastErrorType: 'SERVICE_UNAVAILABLE',
            lastErrorMessage: '503',
            modelUsed: 'gemini-3.1-flash-lite',
            pendingMessagePreview: '¿Hola?',
            createdAt: '2026-12-08T12:55:00.000Z',
            updatedAt: '2026-12-08T12:55:00.000Z',
          },
        ],
      }),
    );
    const execBlockedByRecovery = await makeExecOutcome({ commercialStatus: 'interesado' });
    assert.equal(execBlockedByRecovery.executed, false);
    assert.ok(execBlockedByRecovery.reason.includes('ai_recovery_queue'));
  });

  await test('Fase 7 y Multiproducto: memoria conserva identidad global y aísla experiencia/bonos/etapa al cambiar de curso', () => {
    const msgsPostres: MessageRecord[] = [
      {
        id: 'mp-1',
        conversationId: 'conv-mp',
        customerId: 'cust-mp',
        direction: 'entrante',
        body: 'Soy Laura, te escribo desde Bogotá.',
        sender: 'cliente',
        status: 'received',
      },
      {
        id: 'mp-2',
        conversationId: 'conv-mp',
        customerId: 'cust-mp',
        direction: 'saliente',
        body: '¿Ya tienes experiencia preparando postres en vaso o te gustaría aprender desde cero?',
        sender: 'ia',
        status: 'simulated',
      },
      {
        id: 'mp-3',
        conversationId: 'conv-mp',
        customerId: 'cust-mp',
        direction: 'entrante',
        body: 'No tengo experiencia, quiero aprender desde cero para emprender.',
        sender: 'cliente',
        status: 'received',
      },
      {
        id: 'mp-4',
        conversationId: 'conv-mp',
        customerId: 'cust-mp',
        direction: 'saliente',
        body: '✅ Más de 40 clases paso a paso\n✅ Recetas rentables\n🎁 Recetario\n🎁 Guía de costos',
        sender: 'ia',
        status: 'simulated',
      },
    ];

    const memPostres = deriveCustomerMemoryFromConversation({
      customerId: 'cust-mp',
      productId: PRODUCT_POSTRES.id,
      productName: PRODUCT_POSTRES.name,
      commercialStatus: 'interesado',
      linkSent: false,
      messages: msgsPostres,
    });
    assert.equal(memPostres.name, 'Laura');
    assert.equal(memPostres.city, 'Bogotá');
    assert.equal(memPostres.confirmedCountry, 'CO');
    assert.equal(memPostres.priorExperience, 'sin_experiencia');
    assert.ok(memPostres.motivation?.toLowerCase().includes('emprender'));
    assert.equal(memPostres.bonusesPresented, true);
    assert.equal(memPostres.salesStage, 'presentacion_del_curso');

    // Cambio de producto a Velas Artesanales: conserva nombre/ciudad/país, pero no mezcla presentación ni experiencia del curso anterior
    const memVelas = deriveCustomerMemoryFromConversation({
      existingMemory: memPostres,
      customerId: 'cust-mp',
      productId: PRODUCT_VELAS_NO_BONUS.id,
      productName: PRODUCT_VELAS_NO_BONUS.name,
      commercialStatus: 'en_conversacion',
      linkSent: false,
      messages: [
        ...msgsPostres,
        {
          id: 'mp-5',
          conversationId: 'conv-mp',
          customerId: 'cust-mp',
          direction: 'entrante',
          body: 'También me interesa el curso de Velas Artesanales Rentables',
          sender: 'cliente',
          status: 'received',
        },
      ],
    });
    assert.equal(memVelas.name, 'Laura');
    assert.equal(memVelas.city, 'Bogotá');
    assert.equal(memVelas.confirmedCountry, 'CO');
    assert.equal(memVelas.interestedProductId, PRODUCT_VELAS_NO_BONUS.id);
    assert.equal(memVelas.introInfoSent, false);
    assert.equal(memVelas.bonusesPresented, false);
    assert.equal(memVelas.productStates?.[PRODUCT_POSTRES.id]?.introInfoSent, true);
  });

  console.log(`\nConsultative Sales Flow E2E: ${passed} pruebas aprobadas.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
