import assert from 'node:assert/strict';
import type {
  ConversationRecord,
  CustomerRecord,
  PlatformSettings,
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
} from '../shared/types.ts';
import { persistSimulatorAiReply } from '../server/ai/simulatorReplyPersistence.ts';
import {
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import {
  customerAskedForCourseCover,
  validateMediaSelection,
} from '../server/ai/validator.ts';
import { dispatchAndPersistWhatsAppReply } from '../server/whatsapp/replyDispatcher.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';

const CURRENT_PORTADA_ID = '6580b903-5847-4d8a-83b0-6e70d1cb980b';
const OTHER_PORTADA_ID = 'media-manicura-portada';

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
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

const PRODUCT_MANICURA: ProductSheet = {
  id: 'prod-manicura',
  name: 'Manicura Profesional desde Cero',
  isActive: true,
  description: 'Curso 100 % online de manicura rusa, semipermanente y diseño de uñas.',
  price: 29,
  previousPrice: 69,
  currency: 'USD',
  benefits: ['Domina técnicas modernas de salón', 'Crea tu propio estudio de uñas'],
  features: ['35 clases HD paso a paso', 'Acceso inmediato'],
  courseContent: '35 clases HD grabadas de manicura rusa y diseño.',
  modules: ['Módulo 1: Bioseguridad', 'Módulo 2: Semipermanente'],
  bonuses: ['Plantillas de práctica en PDF', 'Guía de proveedores'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Personas que desean iniciar su negocio de manicura',
  faq: ['Acceso de por vida'],
  objections: ['No tengo experiencia'],
  testimonials: [],
  activePromotions: 'Descuento especial activo',
  affiliateLink: 'https://go.hotmart.com/M88888888B',
  extraInfo: '',
};

const PRICES_ALL: ProductPriceRecord[] = [
  {
    id: 'pp-co-postres',
    productId: 'prod-postres',
    countryCode: 'CO',
    countryName: 'Colombia',
    currency: 'COP',
    amount: 79000,
    displayText: '$79.000 COP',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'pp-co-manicura',
    productId: 'prod-manicura',
    countryCode: 'CO',
    countryName: 'Colombia',
    currency: 'COP',
    amount: 119000,
    displayText: '$119.000 COP',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
];

const MEDIA_PORTADA_POSTRES: ProductMediaRecord = {
  id: CURRENT_PORTADA_ID,
  productId: 'prod-postres',
  purpose: 'portada',
  title: 'Portada Curso Postres en Vaso',
  imageUrl: 'https://cdn.example.com/postres-portada.png',
  caption: 'Curso Postres en Vaso',
  whenToSend: 'En la presentación del curso',
  isActive: true,
  sortOrder: 0,
};

const MEDIA_BONOS_POSTRES: ProductMediaRecord = {
  id: 'media-postres-bonos',
  productId: 'prod-postres',
  purpose: 'bonos',
  title: 'Bonos Postres',
  imageUrl: 'https://cdn.example.com/postres-bonos.png',
  caption: '',
  whenToSend: 'Junto con los bonos',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_POSTRES_PHOTOS: ProductMediaRecord = {
  id: 'media-postres-fotos',
  productId: 'prod-postres',
  purpose: 'postres',
  title: 'Fotos de postres',
  imageUrl: 'https://cdn.example.com/postres-ejemplos.png',
  caption: 'Así quedan los postres',
  whenToSend: 'Solo cuando el cliente pida ver cómo quedan',
  isActive: true,
  sortOrder: 2,
};

const MEDIA_PORTADA_MANICURA: ProductMediaRecord = {
  id: OTHER_PORTADA_ID,
  productId: 'prod-manicura',
  purpose: 'portada',
  title: 'Portada Curso Manicura',
  imageUrl: 'https://cdn.example.com/manicura-portada.png',
  caption: 'Curso Manicura Profesional',
  whenToSend: 'En la presentación del curso',
  isActive: true,
  sortOrder: 0,
};

const MEDIA_BONOS_MANICURA: ProductMediaRecord = {
  id: 'media-manicura-bonos',
  productId: 'prod-manicura',
  purpose: 'bonos',
  title: 'Bonos Manicura',
  imageUrl: 'https://cdn.example.com/manicura-bonos.png',
  caption: '',
  whenToSend: 'Junto con los bonos',
  isActive: true,
  sortOrder: 1,
};

const MEDIA_INACTIVE_PORTADA: ProductMediaRecord = {
  id: 'media-portada-inactiva',
  productId: 'prod-postres',
  purpose: 'portada',
  title: 'Portada antigua inactiva',
  imageUrl: 'https://cdn.example.com/old-portada.png',
  caption: 'Portada vieja',
  whenToSend: 'No usar',
  isActive: false,
  sortOrder: 9,
};

function createSeqHooks(payloads: Array<Record<string, unknown>>): GeminiRuntimeHooks {
  let idx = 0;
  return {
    aiClientOverride: {
      models: {
        generateContent: async () => {
          const next = payloads[Math.min(idx, payloads.length - 1)];
          idx += 1;
          return { text: JSON.stringify(next) };
        },
      } as never,
    },
  };
}

const SETTINGS_BASE: PlatformSettings = {
  debounceSeconds: 2,
  introDelayMinutes: 5,
  followup1Hours: 4,
  followup2Hours: 24,
  maxFollowups: 2,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  quietHoursTimezone: 'America/Bogota',
  activeProductId: 'prod-postres',
  autoReplyNonTextMessage: 'Envíame texto por favor.',
  primaryGeminiModel: 'gemini-3.1-flash-lite-preview',
  fallbackGeminiModel: 'gemini-2.5-flash',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: '¡Hola!',
  sellerName: 'Asistente de María Gutiérrez',
  styleGuide: 'Cercana, persuasiva y clara',
  priceFlow: 'ask_first',
};

const SIM_CONVERSATION: ConversationRecord = {
  id: 'conv-portada-test',
  customerId: 'cust-portada-test',
  phone: '573001112233',
  customerName: 'Laura',
  customerCity: 'Bogotá',
  customerCountry: 'Colombia',
  productId: 'prod-postres',
  commercialStatus: 'en_conversacion',
  lifecycleState: 'activa',
  aiActive: true,
  optOut: false,
  linkSent: false,
  needsHuman: false,
  humanReason: '',
  waitNoticeSent: false,
  welcomeSent: true,
  priceFlow: 'ask_first',
  lastMessagePreview: '',
  isSimulator: true,
  lastCustomerMessageAt: new Date().toISOString(),
};

const SIM_CUSTOMER: CustomerRecord = {
  id: 'cust-portada-test',
  phone: '573001112233',
  name: 'Laura',
  city: 'Bogotá',
  country: 'Colombia',
  commercialStatus: 'en_conversacion',
  interestedProductId: 'prod-postres',
  aiActive: true,
  optOut: false,
  internalNotes: '',
  source: 'simulator',
  lastMessageAt: new Date().toISOString(),
};

const M1_POSTRES = [
  '¡Qué alegría, Laura! 💕 Te cuento cómo funciona el *curso de postres en vaso*, un *curso 100 % online* ideal para aprender desde cero y emprender desde casa 😊',
  '✅ Más de 40 clases paso a paso\n✅ Acceso inmediato desde cualquier lugar\n✅ Recetas prácticas y rentables',
].join('\n\n');

const M2_POSTRES = [
  'Y además te llevas 2 bonos especiales 🎁',
  '🎁 Recetario de coberturas\n🎁 Guía de costos y precios',
].join('\n\n');

const M3_PRICE_INVITE =
  '¿Te paso los precios y el **bono especial** de esta semana para que los revises **sin compromiso**? 😊';

const SINGLE_PRESENTATION_TEXT = [
  '¡Qué alegría, Laura! 💕 Te presento el *curso de postres en vaso*, 100 % online para aprender desde cero 😊',
  '✅ Más de 40 clases paso a paso\n✅ Acceso inmediato de por vida\n✅ Bonos exclusivos incluidos 🎁',
  M3_PRICE_INVITE,
].join('\n\n');

async function runTests(): Promise<void> {
  process.env.GEMINI_API_KEY = 'test-key';

  // ---------------------------------------------------------------------------
  // 1. Primera presentación (3 partes y respuesta única): portada siempre primero
  //    con el ID exacto 6580b903-5847-4d8a-83b0-6e70d1cb980b
  // ---------------------------------------------------------------------------
  const resThreePart = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola, quiero info del curso' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cuál es tu nombre y ciudad?' },
        { direction: 'entrante', sender: 'cliente', body: 'Soy Laura de Bogotá' },
        { direction: 'saliente', sender: 'ia', body: '¿Ya tienes experiencia preparando postres en vaso?' },
      ],
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: false,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES, MEDIA_POSTRES_PHOTOS],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Quiero aprender desde cero para emprender'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: true,
        presentationMessage1: M1_POSTRES,
        presentationMessage2: M2_POSTRES,
        presentationMessage3: M3_PRICE_INVITE,
        replyText: '',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [], // Incluso si Gemini devuelve vacío, el sistema adjunta portada primero
      },
    ]),
  );

  assert.equal(resThreePart.validatorPassed, true, `Error 3 partes: ${resThreePart.validatorReasons.join(' | ')}`);
  assert.equal(resThreePart.mediaError, undefined);
  assert.equal(resThreePart.selectedMediaIds?.[0], CURRENT_PORTADA_ID);
  assert.equal(resThreePart.selectedMediaItems?.[0]?.mediaId, CURRENT_PORTADA_ID);
  assert.equal(resThreePart.selectedMediaItems?.[0]?.purpose, 'portada');
  assert.equal(resThreePart.presentationMessages?.[0]?.media?.mediaId, CURRENT_PORTADA_ID);

  // Flujo respuesta única cuando Gemini devuelve selectedMediaIds vacío en presentación
  const resSinglePresentation = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cuál es tu nombre y ciudad?' },
      ],
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: false,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Soy Laura de Bogotá, quiero info del curso porfa'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: false,
        replyText: SINGLE_PRESENTATION_TEXT,
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: ['media-postres-bonos'], // Gemini puso bonos primero u omitió portada
      },
    ]),
  );

  assert.equal(
    resSinglePresentation.validatorPassed,
    true,
    `Error presentación única: ${resSinglePresentation.validatorReasons.join(' | ')}`,
  );
  assert.equal(resSinglePresentation.selectedMediaIds?.[0], CURRENT_PORTADA_ID);
  assert.equal(resSinglePresentation.selectedMediaItems?.[0]?.mediaId, CURRENT_PORTADA_ID);
  assert.equal(resSinglePresentation.selectedMediaItems?.[1]?.mediaId, 'media-postres-bonos');

  // ---------------------------------------------------------------------------
  // 2. El validador NO elimina la portada en secondEval cuando otro media secundario falla,
  //    y el turno consultivo de descubrimiento NO dispara falsa omisión de portada.
  // ---------------------------------------------------------------------------
  const resSecondEvalPreservesPortada = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cómo te llamas?' },
      ],
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: false,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES, MEDIA_POSTRES_PHOTOS],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Ya quiero saber de qué trata el curso'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: false,
        replyText: SINGLE_PRESENTATION_TEXT,
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        // Inválido: incluye foto de postres cuando el cliente no pidió ver postres
        selectedMediaIds: [CURRENT_PORTADA_ID, 'media-postres-fotos'],
      },
      {
        isThreePartPresentation: false,
        replyText: SINGLE_PRESENTATION_TEXT,
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        // Sigue incluyendo media-postres-fotos en el intento 2 -> secondEval.validMedia = false
        selectedMediaIds: ['media-postres-fotos'],
      },
    ]),
  );

  assert.equal(resSecondEvalPreservesPortada.validatorPassed, true);
  assert.equal(resSecondEvalPreservesPortada.selectedMediaIds?.[0], CURRENT_PORTADA_ID);
  assert.equal(resSecondEvalPreservesPortada.selectedMediaItems?.[0]?.mediaId, CURRENT_PORTADA_ID);
  assert.ok(
    !(resSecondEvalPreservesPortada.mediaError || '').includes('debes enviar la imagen portada'),
    `No debe omitir la portada ni reportar ese error: ${resSecondEvalPreservesPortada.mediaError}`,
  );
  assert.ok(
    !resSecondEvalPreservesPortada.selectedMediaItems?.some((m) => m.mediaId === 'media-postres-fotos'),
    'La imagen secundaria inválida (postres) sí debe omitirse, preservando la portada',
  );

  // Turno de descubrimiento consultivo previo a presentar el curso
  const resConsultativeDiscovery = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola quiero info del curso de postres' },
        { direction: 'saliente', sender: 'ia', body: 'HOLA, ¿Cuál es tu nombre y desde qué ciudad nos escribes?' },
      ],
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: false,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Soy Laura de Bogotá'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: false,
        replyText:
          '¡Mucho gusto, Laura! 💕 Qué alegría tenerte por aquí. Cuéntame algo, ¿ya tienes experiencia preparando postres en vaso o te gustaría aprender desde cero? 😊',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [],
        extractedCustomerName: 'Laura',
        extractedCustomerCity: 'Bogotá',
        extractedCustomerCountryCode: 'CO',
      },
    ]),
  );
  assert.equal(resConsultativeDiscovery.validatorPassed, true);
  assert.equal(resConsultativeDiscovery.mediaError, undefined);

  // ---------------------------------------------------------------------------
  // 3. Aislamiento multiproducto: 2 productos distintos y validación de propiedad
  // ---------------------------------------------------------------------------
  const resProductB = await generateValidatedSalesReply(
    {
      product: PRODUCT_MANICURA,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-manicura'),
      otherProducts: [PRODUCT_POSTRES],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola quiero info del curso de manicura' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cuál es tu nombre y ciudad?' },
        { direction: 'entrante', sender: 'cliente', body: 'Camila de Medellín' },
        { direction: 'saliente', sender: 'ia', body: '¿Tienes experiencia previa en manicura?' },
      ],
      customerName: 'Camila',
      customerCity: 'Medellín',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: false,
      priceFlow: 'ask_first',
      // Incluso si llegara media mezclada en availableMedia, debe aislar al producto activo
      availableMedia: [
        MEDIA_PORTADA_POSTRES,
        MEDIA_BONOS_POSTRES,
        MEDIA_PORTADA_MANICURA,
        MEDIA_BONOS_MANICURA,
      ],
      maxMediaForTurn: 3,
      latestCustomerMessages: ['Quiero empezar desde cero'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: true,
        presentationMessage1: [
          '¡Qué gusto, Camila! 💕 Te cuento cómo funciona el *curso de manicura profesional*, un *curso 100 % online* ideal para iniciar desde cero 😊',
          '✅ 35 clases HD paso a paso\n✅ Acceso inmediato\n✅ Técnicas modernas de salón',
        ].join('\n\n'),
        presentationMessage2: [
          'Y además te llevas 2 bonos especiales 🎁',
          '🎁 Plantillas de práctica en PDF\n🎁 Guía de proveedores',
        ].join('\n\n'),
        presentationMessage3: M3_PRICE_INVITE,
        replyText: '',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [CURRENT_PORTADA_ID], // Intento erróneo de usar portada de postres
      },
    ]),
  );

  assert.equal(resProductB.validatorPassed, true);
  assert.equal(resProductB.selectedMediaIds?.[0], OTHER_PORTADA_ID);
  assert.equal(resProductB.selectedMediaItems?.[0]?.mediaId, OTHER_PORTADA_ID);
  assert.ok(!resProductB.selectedMediaIds?.includes(CURRENT_PORTADA_ID));

  // Validador directo rechaza portada de otro producto o portada inactiva
  const crossProductCheck = validateMediaSelection({
    selectedMediaIds: [OTHER_PORTADA_ID],
    eligibleMedia: [MEDIA_PORTADA_POSTRES, MEDIA_PORTADA_MANICURA],
    productId: 'prod-postres',
    maxMediaForTurn: 3,
    replyText: SINGLE_PRESENTATION_TEXT,
    isCoursePresentation: true,
  });
  assert.equal(crossProductCheck.valid, false);
  assert.ok(crossProductCheck.reasons.some((r) => /pertenece a otro producto/i.test(r)));

  const inactivePortadaCheck = validateMediaSelection({
    selectedMediaIds: ['media-portada-inactiva'],
    eligibleMedia: [MEDIA_INACTIVE_PORTADA],
    productId: 'prod-postres',
    maxMediaForTurn: 3,
    replyText: SINGLE_PRESENTATION_TEXT,
    isCoursePresentation: true,
  });
  assert.equal(inactivePortadaCheck.valid, false);

  // ---------------------------------------------------------------------------
  // 4. Prevención de duplicados y reenvío explícito solo si el cliente lo pide
  // ---------------------------------------------------------------------------
  const resNoDuplicate = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Quiero info del curso' },
        { direction: 'saliente', sender: 'ia', body: SINGLE_PRESENTATION_TEXT },
        { direction: 'saliente', sender: 'ia', body: 'Curso Postres en Vaso', status: `image:${CURRENT_PORTADA_ID}` },
      ],
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      priceFlow: 'ask_first',
      // Simulamos incluso que portada viniera erróneamente en availableMedia: historial image:<id> debe bloquearla
      availableMedia: [MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES],
      portadaResendMedia: MEDIA_PORTADA_POSTRES,
      maxMediaForTurn: 2,
      latestCustomerMessages: ['¿Las clases quedan grabadas para ver a mi ritmo?'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: false,
        replyText:
          '¡Sí, Laura! 😊 Las clases son grabadas para que avances a tu propio ritmo y además tenemos una clase semanal en vivo por Zoom para resolver tus dudas.',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [CURRENT_PORTADA_ID],
      },
      {
        isThreePartPresentation: false,
        replyText:
          '¡Sí, Laura! 😊 Las clases son grabadas para que avances a tu propio ritmo y además tenemos una clase semanal en vivo por Zoom para resolver tus dudas.',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [],
      },
    ]),
  );

  assert.equal(resNoDuplicate.validatorPassed, true);
  assert.equal(resNoDuplicate.selectedMediaItems?.length ?? 0, 0);
  assert.deepEqual(resNoDuplicate.selectedMediaIds || [], []);

  // Si el cliente pide explicitamente ver la portada otra vez, sí se reenvía con isResend: true
  assert.equal(customerAskedForCourseCover(['¿Me envías de nuevo la portada del curso porfa?']), true);
  const resExplicitResend = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      productPrices: PRICES_ALL.filter((p) => p.productId === 'prod-postres'),
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Quiero info del curso' },
        { direction: 'saliente', sender: 'ia', body: SINGLE_PRESENTATION_TEXT },
        { direction: 'saliente', sender: 'ia', body: 'Curso Postres en Vaso', status: `image:${CURRENT_PORTADA_ID}` },
      ],
      customerName: 'Laura',
      customerCity: 'Bogotá',
      customerCountry: 'Colombia',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_BONOS_POSTRES],
      portadaResendMedia: MEDIA_PORTADA_POSTRES,
      maxMediaForTurn: 1,
      latestCustomerMessages: ['¿Me envías de nuevo la portada del curso porfa?'],
    },
    createSeqHooks([
      {
        isThreePartPresentation: false,
        replyText: '¡Claro, Laura! 😊 Aquí tienes nuevamente la imagen del curso.',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        selectedMediaIds: [],
      },
    ]),
  );

  assert.equal(resExplicitResend.validatorPassed, true);
  assert.equal(resExplicitResend.selectedMediaIds?.[0], CURRENT_PORTADA_ID);
  assert.equal(resExplicitResend.selectedMediaItems?.[0]?.mediaId, CURRENT_PORTADA_ID);
  assert.equal(resExplicitResend.selectedMediaItems?.[0]?.isResend, true);

  // Confirmar que replyDispatcher permite reenviar portada cuando isResend: true
  const sentImages: Array<{ url: string; caption?: string }> = [];
  const mockProvider: WhatsAppProvider = {
    providerName: 'mock-whatsapp',
    isConfigured: () => true,
    getMissingCredentials: () => [],
    verifyWebhookSignature: () => ({ valid: true }),
    sendTextMessage: async () => ({ sent: true, messageId: 'wamid-text-1' }),
    sendImageMessage: async (_to, imageUrl, caption) => {
      sentImages.push({ url: imageUrl, caption });
      return { sent: true, messageId: 'wamid-img-1' };
    },
    sendCtaUrlMessage: async () => ({ sent: true, messageId: 'wamid-cta-1' }),
  };
  const noopSavedMessage = {
    id: 'msg-1',
    conversationId: SIM_CONVERSATION.id,
    customerId: SIM_CUSTOMER.id,
    direction: 'saliente' as const,
    body: resExplicitResend.replyText,
    sender: 'ia' as const,
    createdAt: new Date().toISOString(),
  };
  const dispatchRes = await dispatchAndPersistWhatsAppReply({
    provider: mockProvider,
    conv: { ...SIM_CONVERSATION, isSimulator: false },
    aiResult: resExplicitResend,
    settings: SETTINGS_BASE,
    within24hWindow: true,
    maxMediaForTurn: 0,
    debounceMs: 0,
    dbReadMs: 0,
    checkImageUrl: async () => ({ accessible: true }),
    deps: {
      getRecentMessages: async () => [],
      saveMessageAndTouchConversation: async () => noopSavedMessage,
      markConversationHumanAttention: async () => {},
      recordConversationMediaError: async () => {},
      recordMediaSend: async () => {},
      recordResponseTiming: (entry) => ({
        ...entry,
        id: 'timing-1',
        createdAt: new Date().toISOString(),
        slowestStep: 'whatsappSend',
        exceeded20s: false,
      }),
      scheduleFollowupTasksForCustomer: async () => [],
      cancelAllPendingTasksForCustomer: async () => 0,
    },
  });
  assert.equal(dispatchRes.sent, true);
  assert.equal(sentImages.length, 1);
  assert.equal(sentImages[0].url, MEDIA_PORTADA_POSTRES.imageUrl);

  // Confirmar también que persistSimulatorAiReply type-checks y exporta bien junto con isResend portada
  assert.equal(typeof persistSimulatorAiReply, 'function');

  // ---------------------------------------------------------------------------
  // 5. generateIntroInfoMessage también pone 6580b903-5847-4d8a-83b0-6e70d1cb980b
  //    primero y respeta aislamiento de producto
  // ---------------------------------------------------------------------------
  const introRes = await generateIntroInfoMessage(
    {
      product: PRODUCT_POSTRES,
      otherProducts: [PRODUCT_MANICURA],
      history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola' }],
      customerName: 'Laura',
      sellerName: SETTINGS_BASE.sellerName,
      styleGuide: SETTINGS_BASE.styleGuide,
      priceFlow: 'ask_first',
      availableMedia: [MEDIA_PORTADA_MANICURA, MEDIA_PORTADA_POSTRES, MEDIA_BONOS_POSTRES],
      maxMediaForTurn: 3,
    },
    createSeqHooks([
      {
        message1Text: M1_POSTRES,
        message2Text: M2_POSTRES,
        message3Text: M3_PRICE_INVITE,
      },
    ]),
  );

  assert.equal(introRes.validatorPassed, true);
  assert.equal(introRes.selectedMediaIds?.[0], CURRENT_PORTADA_ID);
  assert.equal(introRes.selectedMediaItems?.[0]?.mediaId, CURRENT_PORTADA_ID);
  assert.ok(!introRes.selectedMediaIds?.includes(OTHER_PORTADA_ID));

  console.log('presentationPortadaMedia.test.ts: ALL PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
