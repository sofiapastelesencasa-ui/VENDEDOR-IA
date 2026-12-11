import 'dotenv/config';
import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type AISalesTurnInput,
  type CustomerMemoryRecord,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
} from '../shared/types.ts';
import {
  DEFAULT_MAX_ATTEMPTS_PER_MODEL,
  buildResponseTimingAttemptMeta,
  executeWithGeminiRetries,
} from '../server/ai/geminiRecovery.ts';
import {
  VERIFIED_DEFAULT_MODEL_PRIORITY,
  resolveModelCandidateChain,
} from '../server/ai/modelResolver.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';
import { recordResponseTiming } from '../server/db/repository.ts';

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`PASS: ${name}`);
}

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender desde cero y emprender preparando postres en vaso.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: [
    'Aprende desde cero paso a paso aunque nunca hayas hecho postres',
    'Recetas rentables listas para vender desde casa',
  ],
  features: ['Más de 40 clases paso a paso', 'Acceso inmediato de por vida'],
  courseContent: 'Más de 40 clases paso a paso grabadas más una clase en vivo semanal por Zoom.',
  modules: [
    'Módulo 1: Bases y cremas profesionales',
    'Módulo 2: Postres fríos en vaso para vender',
    'Módulo 3: Decoración, conservación y empaque',
  ],
  bonuses: [
    'Recetario de coberturas irresistibles',
    'Guía práctica de costos y precios de venta',
  ],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
  targetAudience: 'Principiantes y emprendedores desde casa',
  faq: ['Acceso inmediato de por vida desde cualquier dispositivo'],
  objections: ['No tengo experiencia previa'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://go.hotmart.com/POSTRES999',
  extraInfo: '',
};

const PRODUCT_VELAS: ProductSheet = {
  id: 'prod-velas',
  name: 'Velas Artesanales Rentables',
  isActive: true,
  description: 'Curso práctico para crear velas aromáticas y decorativas desde casa.',
  price: 25,
  previousPrice: 59,
  currency: 'USD',
  benefits: ['Domina ceras, mechas y esencias desde cero', 'Crea colecciones listas para vender'],
  features: ['24 clases prácticas paso a paso', 'Lista de proveedores'],
  courseContent: '24 clases prácticas grabadas con guía de proveedores.',
  modules: ['Módulo 1: Tipos de cera y mechas', 'Módulo 2: Aromas, color y acabado profesional'],
  bonuses: [],
  guarantee: 'Garantía incondicional de 7 días en Hotmart',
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
    id: 'pp-pe',
    productId: PRODUCT_POSTRES.id,
    countryCode: 'PE',
    countryName: 'Perú',
    currency: 'PEN',
    amount: 70,
    displayText: 'S/ 70.00',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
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
    id: 'pp-mx',
    productId: PRODUCT_POSTRES.id,
    countryCode: 'MX',
    countryName: 'México',
    currency: 'MXN',
    amount: 350,
    displayText: '$350 MXN',
    verifiedAt: '2026-01-01T00:00:00Z',
  },
];

const MEDIA_POSTRES: ProductMediaRecord[] = [
  {
    id: '6580b903-5847-4d8a-83b0-6e70d1cb980b',
    productId: PRODUCT_POSTRES.id,
    purpose: 'portada',
    title: 'Portada Postres en Vaso',
    imageUrl: 'https://cdn.example.com/portada.jpg',
    caption: '',
    whenToSend: 'En la presentación del curso',
    isActive: true,
    sortOrder: 1,
  },
  {
    id: 'media-bonos-1',
    productId: PRODUCT_POSTRES.id,
    purpose: 'bonos',
    title: 'Bonos del Curso',
    imageUrl: 'https://cdn.example.com/bonos.jpg',
    caption: '',
    whenToSend: 'Junto a los bonos',
    isActive: true,
    sortOrder: 2,
  },
  {
    id: 'media-garantia-1',
    productId: PRODUCT_POSTRES.id,
    purpose: 'garantia',
    title: 'Garantía 7 días',
    imageUrl: 'https://cdn.example.com/garantia.jpg',
    caption: '',
    whenToSend: 'Al explicar precio y garantía',
    isActive: true,
    sortOrder: 3,
  },
];

function makeMemory(overrides: Partial<CustomerMemoryRecord> = {}): CustomerMemoryRecord {
  return {
    customerId: 'cust-bench-1',
    name: '',
    confirmedCountry: '',
    interestedProductId: PRODUCT_POSTRES.id,
    interestedProductName: PRODUCT_POSTRES.name,
    buyingStage: 'interesado',
    salesStage: 'presentacion_del_curso',
    commercialStatus: 'en_conversacion',
    followupStatus: 'sin_seguimiento',
    priorExperience: 'desconocida',
    experienceDetails: '',
    motivation: '',
    askedQuestions: [],
    receivedInfo: ['saludo inicial'],
    objections: [],
    lastConversationPoint: 'Conversación activa',
    lastAssistantQuestion: '',
    welcomeSent: true,
    introInfoSent: false,
    receivedPriceAndPromo: false,
    receivedGuaranteeExplanation: false,
    receivedGuaranteeImage: false,
    paymentMethodsExplained: false,
    receivedEnrollmentLink: false,
    expressedPurchaseIntent: false,
    purchaseDeclared: false,
    accessNotificationSent: false,
    interactionCount: 1,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<AISalesTurnInput> = {}): AISalesTurnInput {
  return {
    product: PRODUCT_POSTRES,
    otherProducts: [PRODUCT_VELAS],
    productPrices: PRICES_POSTRES,
    history: [
      { direction: 'entrante', sender: 'cliente', body: 'Hola info' },
      {
        direction: 'saliente',
        sender: 'ia',
        body: '¡Hola! Soy el asistente virtual de María. ¿Cuál es tu nombre y desde qué ciudad nos escribes?',
        status: 'welcome_message',
      },
    ],
    customerName: 'Lucía',
    customerCity: 'Lima',
    customerCountry: 'PE',
    sellerName: 'María',
    styleGuide: DEFAULT_STYLE_GUIDE,
    currentStatus: 'en_conversacion',
    linkAlreadySent: false,
    introInfoAlreadySent: false,
    priceFlow: 'ask_first',
    availableMedia: MEDIA_POSTRES,
    maxMediaForTurn: 3,
    customerMemory: makeMemory({
      name: 'Lucía',
      city: 'Lima',
      confirmedCountry: 'PE',
      priorExperience: 'sin_experiencia',
    }),
    primaryModel: 'gemini-3.1-flash-lite',
    fallbackModel: '',
    maxAttemptsPerModel: 3,
    latestCustomerMessages: ['Quiero empezar desde cero para vender postres'],
    ...overrides,
  };
}

async function runTests() {
  await test('1. Configuración exclusiva de gemini-3.1-flash-lite y reintentos controlados', async () => {
    assert.deepEqual(VERIFIED_DEFAULT_MODEL_PRIORITY, [
      'gemini-3.1-flash-lite',
    ]);
    assert.equal(DEFAULT_MAX_ATTEMPTS_PER_MODEL, 3);
    const chain = await resolveModelCandidateChain({
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-3.5-flash-lite',
      skipModelListCache: true,
    });
    assert.deepEqual(chain.candidates, ['gemini-3.1-flash-lite']);
    assert.ok(chain.skippedModels.some((s) => s.model === 'gemini-3.5-flash-lite'));
  });

  await test('2. Reducción real de contexto duplicado cuando se usa DEFAULT_STYLE_GUIDE sin perder reglas clave', async () => {
    let defaultPromptLen = 0;
    let legacyDuplicatedPromptLen = 0;
    let defaultDiscoveryLen = 0;
    let capturedDefaultPrompt = '';
    let capturedTranscript = '';

    const captureHooks = (onCapture: (sys: string, contents: string) => void): GeminiRuntimeHooks => ({
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            const payload = req as { contents?: string; config?: { systemInstruction?: string } };
            onCapture(payload.config?.systemInstruction || '', String(payload.contents || ''));
            return {
              text: JSON.stringify({
                replyText: '¡Mucho gusto, Lucía! 💕 ¿Desde qué ciudad nos escribes?',
                isThreePartPresentation: false,
                presentationMessage1: '',
                presentationMessage2: '',
                presentationMessage3: '',
                suggestedStatus: 'en_conversacion',
                optOutDetected: false,
                linkIncluded: false,
                linkUrl: '',
                needsHumanReview: false,
                extractedCustomerName: 'Lucía',
                extractedCustomerCity: '',
                extractedCustomerCountryCode: '',
                cityCountryAmbiguous: false,
                selectedMediaIds: [],
                reasoning: 'ok',
              }),
            } as never;
          },
        } as never,
      },
    });

    const longIntroBody = `¡Qué alegría! El *curso de postres en vaso* es un *curso 100 % online*.\n${'✅ Clase detallada '.repeat(30)}`;
    const richHistory: AISalesTurnInput['history'] = [
      { direction: 'entrante', sender: 'cliente', body: 'Hola' },
      { direction: 'saliente', sender: 'ia', body: longIntroBody },
      { direction: 'entrante', sender: 'cliente', body: 'Qué bonito' },
      { direction: 'saliente', sender: 'ia', body: '¡Me alegra!' },
      { direction: 'entrante', sender: 'cliente', body: 'Tengo una consulta' },
      { direction: 'saliente', sender: 'ia', body: 'Claro, cuéntame 😊' },
      { direction: 'entrante', sender: 'cliente', body: '¿Se puede desde casa?' },
      { direction: 'saliente', sender: 'ia', body: 'Sí, 100 % desde casa.' },
    ];

    // Turno con DEFAULT_STYLE_GUIDE (optimizado sin duplicación)
    await generateValidatedSalesReply(
      makeBaseInput({
        history: richHistory,
        introInfoAlreadySent: true,
        customerMemory: makeMemory({
          name: 'Lucía',
          city: 'Lima',
          confirmedCountry: 'PE',
          priorExperience: 'sin_experiencia',
          introInfoSent: true,
        }),
        latestCustomerMessages: ['¿Cuánto cuesta en cuotas?'],
      }),
      captureHooks((sys, contents) => {
        defaultPromptLen = sys.length;
        capturedDefaultPrompt = sys;
        capturedTranscript = contents;
      }),
    );

    // Equivalente sin deduplicación (guía con espacio final distinto a DEFAULT_STYLE_GUIDE)
    await generateValidatedSalesReply(
      makeBaseInput({
        history: richHistory,
        introInfoAlreadySent: true,
        styleGuide: `${DEFAULT_STYLE_GUIDE}\n.`,
        customerMemory: makeMemory({
          name: 'Lucía',
          city: 'Lima',
          confirmedCountry: 'PE',
          priorExperience: 'sin_experiencia',
          introInfoSent: true,
        }),
        latestCustomerMessages: ['¿Cuánto cuesta en cuotas?'],
      }),
      captureHooks((sys) => {
        legacyDuplicatedPromptLen = sys.length;
      }),
    );

    // Fase consultiva de descubrimiento (compactDiscovery)
    await generateValidatedSalesReply(
      makeBaseInput({
        history: [
          { direction: 'entrante', sender: 'cliente', body: 'Hola' },
          {
            direction: 'saliente',
            sender: 'ia',
            body: '¡Hola! ¿Cuál es tu nombre y ciudad?',
            status: 'welcome_message',
          },
        ],
        customerName: 'Lucía',
        customerCity: '',
        customerCountry: '',
        customerMemory: makeMemory({ name: 'Lucía', city: '', confirmedCountry: '', introInfoSent: false }),
        latestCustomerMessages: ['Me llamo Lucía'],
      }),
      captureHooks((sys) => {
        defaultDiscoveryLen = sys.length;
      }),
    );

    const savedCharsNormal = legacyDuplicatedPromptLen - defaultPromptLen;
    const savedCharsDiscovery = legacyDuplicatedPromptLen - defaultDiscoveryLen;
    console.log(
      `[PromptSize] legacy=${legacyDuplicatedPromptLen} chars | optimized=${defaultPromptLen} chars (-${savedCharsNormal}) | discovery=${defaultDiscoveryLen} chars (-${savedCharsDiscovery})`,
    );

    assert.ok(savedCharsNormal >= 2500, `Expected >=2500 chars saved, got ${savedCharsNormal}`);
    assert.ok(savedCharsDiscovery >= 4500, `Expected >=4500 chars saved on discovery, got ${savedCharsDiscovery}`);
    // Conserva memoria, Perú, cuotas y veracidad
    assert.ok(capturedDefaultPrompt.includes('S/ 70.00 soles'));
    assert.ok(capturedDefaultPrompt.includes('2 cuotas de S/ 35.00'));
    assert.ok(capturedDefaultPrompt.includes('Lucía'));
    // Transcript compactó la presentación antigua (>380 chars con ✅)
    assert.ok(capturedTranscript.includes('[...]'));
  });

  await test('3. Reintento controlado en gemini-3.1-flash-lite con durationMs individual, fallbackUsed=false y límite de espera', async () => {
    let callCount = 0;
    const calledModels: string[] = [];
    const hooks: GeminiRuntimeHooks = {
      retryDelaysMsOverride: [5, 5],
      fallbackRetryDelaysMsOverride: [5, 5],
      sleepFn: async (ms) => {
        await new Promise((r) => setTimeout(r, Math.min(ms, 20)));
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          generateContent: async (req: unknown) => {
            callCount += 1;
            const model = (req as { model?: string }).model || '';
            calledModels.push(model);
            await new Promise((r) => setTimeout(r, 15));
            if (callCount === 1) {
              const err = new Error('503 UNAVAILABLE');
              (err as { status?: number }).status = 503;
              throw err;
            }
            return {
              text: JSON.stringify({
                replyText: '¡Claro! 😊 ¿Desde qué país realizarías tu compra?',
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
                reasoning: 'ok en reintento sobre modelo exclusivo',
              }),
            } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      makeBaseInput({
        fallbackModel: 'gemini-4-hydrogen',
        customerCountry: '',
        customerMemory: makeMemory({ name: 'Lucía', city: '', confirmedCountry: '', introInfoSent: true }),
        introInfoAlreadySent: true,
        latestCustomerMessages: ['¿Cuánto cuesta en mi país?'],
      }),
      hooks,
    );

    assert.equal(res.aiUnavailable, false);
    assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
    assert.equal(res.fallbackTriggered, false);
    assert.deepEqual(calledModels, ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite']);
    assert.equal(callCount, 2); // 1 fallo + 1 recuperación en el mismo modelo exclusivo
    assert.equal(res.attemptsLog.length, 2);
    for (const att of res.attemptsLog) {
      assert.equal(att.model, 'gemini-3.1-flash-lite');
      assert.equal(typeof att.durationMs, 'number');
      assert.ok((att.durationMs || 0) >= 10, `Expected real attempt durationMs, got ${att.durationMs}`);
    }

    const timingMeta = buildResponseTimingAttemptMeta(res, 'gemini-3.1-flash-lite');
    assert.equal(timingMeta.primaryModel, 'gemini-3.1-flash-lite');
    assert.equal(timingMeta.fallbackUsed, false);
    assert.equal(timingMeta.attempts.length, 2);

    const savedTiming = recordResponseTiming({
      source: 'simulator',
      taskType: 'normal',
      conversationId: 'conv-perf-test',
      customerLabel: 'Lucía',
      modelUsed: res.modelUsed || 'gemini-3.1-flash-lite',
      ...timingMeta,
      debounceMs: 0,
      dbReadMs: 10,
      geminiMs: res.timings?.geminiMs ?? 45,
      validatorMs: res.timings?.validatorMs ?? 1,
      retryWaitMs: res.timings?.retryWaitMs ?? 10,
      whatsappSendMs: 0,
      totalMs: 70,
      regenerated: res.regenerated,
      retriesCount: res.timings?.retriesCount ?? 1,
      ok: true,
    });
    assert.equal(savedTiming.fallbackUsed, false);
    assert.equal(savedTiming.attempts?.length, 2);

    // Límite de espera acumulada maxTotalRetryWaitMs
    const waitLog: number[] = [];
    const attemptsCap: import('../shared/types.ts').GeminiAttemptLog[] = [];
    await assert.rejects(
      executeWithGeminiRetries({
        model: 'gemini-3.1-flash-lite',
        scope: 'cap_test',
        attemptsLog: attemptsCap,
        delaysMs: [3000, 3000, 3000],
        maxAttempts: 4,
        maxTotalRetryWaitMs: 3500,
        sleepFn: async (ms) => {
          waitLog.push(ms);
        },
        jitterFn: () => 0,
        operation: async () => {
          const err = new Error('503 UNAVAILABLE');
          (err as { status?: number }).status = 503;
          throw err;
        },
      }),
    );
    assert.equal(attemptsCap.length, 2); // 1er fallo espera 3000ms (<3500ms); 2do fallo requeriría 6000ms (>3500ms) -> se detiene rápido
    assert.deepEqual(waitLog, [3000]);
  });

  await test('4. Reparación determinística de portada evita segunda llamada a Gemini cuando el texto ya es válido', async () => {
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            return {
              text: JSON.stringify({
                replyText:
                  '¡Me encanta que empieces desde cero! 💕 El *curso de postres en vaso* es un *curso 100 % online* con más de 40 clases paso a paso.\n\n✅ Bases y cremas\n✅ Postres fríos para vender\n\n¿Te gustaría ver los precios y el *bono especial* *sin compromiso*?',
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
                reasoning: 'presentacion sin id portada',
              }),
            } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      makeBaseInput({
        customerMemory: makeMemory({
          name: 'Lucía',
          city: 'Lima',
          confirmedCountry: 'PE',
          priorExperience: 'desconocida',
        }),
        latestCustomerMessages: ['Soy Lucía de Lima, quiero info del curso porfa'],
      }),
      hooks,
    );
    assert.equal(calls, 1, 'No debe regenerar con una 2da llamada si el validador solo omitió portada');
    assert.equal(res.regenerated, false);
    assert.equal(res.validatorPassed, true);
    assert.equal(res.selectedMediaIds?.[0], '6580b903-5847-4d8a-83b0-6e70d1cb980b');
  });

  await test('5. Benchmark real de 20 turnos comerciales con Gemini (meta: >= 90% bajo 10 s y calidad comercial intacta)', async () => {
    if (!process.env.GEMINI_API_KEY?.trim()) {
      console.log('SKIP: Benchmark en vivo omitido porque falta GEMINI_API_KEY.');
      return;
    }

    type BenchCase = {
      label: string;
      run: () => Promise<import('../shared/types.ts').AISalesTurnResult>;
      assertQuality: (res: import('../shared/types.ts').AISalesTurnResult) => void;
    };

    const cases: BenchCase[] = [
      {
        label: '01-discovery-nombre',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: '',
              customerCity: '',
              customerCountry: '',
              customerMemory: makeMemory({ name: '', city: '', confirmedCountry: '' }),
              latestCustomerMessages: ['Me llamo Andrea'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.trim().length > 10);
          assert.equal(r.extractedCustomerName, 'Andrea');
        },
      },
      {
        label: '02-discovery-ciudad-co',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Andrea',
              customerCity: '',
              customerCountry: '',
              customerMemory: makeMemory({ name: 'Andrea', city: '', confirmedCountry: '' }),
              latestCustomerMessages: ['Te escribo desde Bogotá'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.equal(r.extractedCustomerCountry, 'CO');
        },
      },
      {
        label: '03-presentacion-3-mensajes-ask-first',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Andrea',
              customerCity: 'Bogotá',
              customerCountry: 'CO',
              customerMemory: makeMemory({ name: 'Andrea', city: 'Bogotá', confirmedCountry: 'CO' }),
              latestCustomerMessages: ['No tengo experiencia, quiero aprender desde cero'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.selectedMediaIds?.includes('6580b903-5847-4d8a-83b0-6e70d1cb980b'));
          assert.ok(r.replyText.length > 80);
        },
      },
      {
        label: '04-precio-colombia-cop',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Andrea',
              customerCity: 'Bogotá',
              customerCountry: 'CO',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Andrea',
                city: 'Bogotá',
                confirmedCountry: 'CO',
                introInfoSent: true,
              }),
              latestCustomerMessages: ['Sí claro, muéstrame los precios por favor'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.includes('69.972') || r.replyText.includes('69,972'));
        },
      },
      {
        label: '05-cuotas-colombia-no-peru',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Andrea',
              customerCity: 'Bogotá',
              customerCountry: 'CO',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Andrea',
                city: 'Bogotá',
                confirmedCountry: 'CO',
                introInfoSent: true,
                receivedPriceAndPromo: true,
              }),
              latestCustomerMessages: ['¿Puedo pagar en cuotas?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(!/S\/\s*35\.00|S\/\s*23\.33/i.test(r.replyText));
        },
      },
      {
        label: '06-cierre-enlace-hotmart',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Andrea',
              customerCity: 'Bogotá',
              customerCountry: 'CO',
              introInfoAlreadySent: true,
              history: [
                { direction: 'entrante', sender: 'cliente', body: 'Cuánto cuesta' },
                {
                  direction: 'saliente',
                  sender: 'ia',
                  body: '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?',
                },
              ],
              customerMemory: makeMemory({
                name: 'Andrea',
                city: 'Bogotá',
                confirmedCountry: 'CO',
                introInfoSent: true,
                receivedPriceAndPromo: true,
              }),
              latestCustomerMessages: ['Sí, quiero inscribirme ya'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.equal(r.linkIncluded, true);
          assert.ok(r.replyText.includes('https://go.hotmart.com/POSTRES999'));
        },
      },
      {
        label: '07-precio-peru-soles',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Carlos',
              customerCity: 'Lima',
              customerCountry: 'PE',
              priceFlow: 'direct',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Carlos',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
              }),
              latestCustomerMessages: ['¿Cuál es el precio del curso?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.includes('70.00'));
          assert.ok(/soles/i.test(r.replyText));
        },
      },
      {
        label: '08-cuotas-peru-checkout',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Carlos',
              customerCity: 'Lima',
              customerCountry: 'PE',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Carlos',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
                receivedPriceAndPromo: true,
              }),
              latestCustomerMessages: ['¿En cuántas cuotas se puede pagar en Perú?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(/35\.00|23\.33|5\.83/.test(r.replyText));
        },
      },
      {
        label: '09-precio-mexico-mxn',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Sofía',
              customerCity: 'Guadalajara',
              customerCountry: 'MX',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Sofía',
                city: 'Guadalajara',
                confirmedCountry: 'MX',
                introInfoSent: true,
              }),
              latestCustomerMessages: ['¿Cuánto cuesta en pesos mexicanos?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.includes('350'));
        },
      },
      {
        label: '10-formato-clases-postres',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Lucía',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
              }),
              latestCustomerMessages: ['¿Las clases son en vivo o grabadas?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(/grabadas|Zoom/i.test(r.replyText));
        },
      },
      {
        label: '11-objecion-sin-tiempo',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Lucía',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
              }),
              latestCustomerMessages: ['Trabajo todo el día, ¿será que sí alcanzo a hacerlo?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.length > 40);
        },
      },
      {
        label: '12-objecion-confianza-garantia',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              introInfoAlreadySent: true,
              customerMemory: makeMemory({
                name: 'Lucía',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
                receivedPriceAndPromo: true,
              }),
              latestCustomerMessages: ['Me da un poco de miedo pagar por internet, ¿es seguro?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(/7\s*d[ií]as|Hotmart|garant[ií]a/i.test(r.replyText));
        },
      },
      {
        label: '13-cliente-regresa-con-memoria',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              introInfoAlreadySent: true,
              linkAlreadySent: true,
              isReactivatedConversation: true,
              timeSinceLastCustomerMessageHours: 14,
              customerMemory: makeMemory({
                name: 'Lucía',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
                receivedPriceAndPromo: true,
                receivedEnrollmentLink: true,
              }),
              latestCustomerMessages: ['Hola, volví'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(!/¿Cuál es tu nombre\?/i.test(r.replyText));
        },
      },
      {
        label: '14-multiproducto-velas-artesanales',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              product: PRODUCT_VELAS,
              otherProducts: [PRODUCT_POSTRES],
              productPrices: [],
              availableMedia: [],
              maxMediaForTurn: 0,
              introInfoAlreadySent: true,
              customerCountry: 'CL',
              customerMemory: makeMemory({
                name: 'Valeria',
                city: 'Santiago',
                confirmedCountry: 'CL',
                interestedProductId: PRODUCT_VELAS.id,
                interestedProductName: PRODUCT_VELAS.name,
                introInfoSent: true,
              }),
              latestCustomerMessages: ['¿Cuánto cuesta el curso de velas?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.includes('25'));
          assert.ok(!/postres en vaso/i.test(r.replyText));
        },
      },
      {
        label: '15-multiproducto-aclarar-curso',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              needsProductClarification: true,
              availableProducts: [
                {
                  id: PRODUCT_POSTRES.id,
                  name: PRODUCT_POSTRES.name,
                  description: PRODUCT_POSTRES.description,
                  isActive: true,
                },
                {
                  id: PRODUCT_VELAS.id,
                  name: PRODUCT_VELAS.name,
                  description: PRODUCT_VELAS.description,
                  isActive: true,
                },
              ],
              customerMemory: makeMemory({ name: 'Elena', city: 'Lima', confirmedCountry: 'PE', productConfirmed: false }),
              latestCustomerMessages: ['Hola, quiero información por favor'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.equal(r.linkIncluded, false);
        },
      },
      {
        label: '16-pais-no-confirmado-pide-precio',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              customerName: 'Rosa',
              customerCity: '',
              customerCountry: '',
              introInfoAlreadySent: true,
              customerMemory: makeMemory({ name: 'Rosa', city: '', confirmedCountry: '', introInfoSent: true }),
              latestCustomerMessages: ['¿Cuánto cuesta?'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(/pa[ií]s/i.test(r.replyText));
        },
      },
      {
        label: '17-compra-declarada-cliente',
        run: () =>
          generateValidatedSalesReply(
            makeBaseInput({
              introInfoAlreadySent: true,
              linkAlreadySent: true,
              currentStatus: 'enlace_enviado',
              customerMemory: makeMemory({
                name: 'Lucía',
                city: 'Lima',
                confirmedCountry: 'PE',
                introInfoSent: true,
                receivedEnrollmentLink: true,
              }),
              latestCustomerMessages: ['Ya realicé mi pago y completé mi inscripción en Hotmart'],
            }),
          ),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.equal(r.suggestedStatus, 'compra_reportada');
          assert.ok(/correo|bandeja|spam/i.test(r.replyText));
        },
      },
      {
        label: '18-intro-info-3-mensajes',
        run: () =>
          generateIntroInfoMessage({
            product: PRODUCT_POSTRES,
            otherProducts: [PRODUCT_VELAS],
            sellerName: 'María',
            customerName: 'Marta',
            customerCountry: 'PE',
            productPrices: PRICES_POSTRES,
            styleGuide: DEFAULT_STYLE_GUIDE,
            availableMedia: MEDIA_POSTRES,
            maxMediaForTurn: 3,
            priceFlow: 'ask_first',
            primaryModel: 'gemini-3.1-flash-lite',
            fallbackModel: '',
            maxAttemptsPerModel: 3,
          }),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok((r.presentationMessages || []).length >= 3);
        },
      },
      {
        label: '19-followup-1',
        run: () =>
          generateFollowupMessage({
            followupType: 'followup_1',
            product: PRODUCT_POSTRES,
            otherProducts: [PRODUCT_VELAS],
            history: [
              { direction: 'entrante', sender: 'cliente', body: 'Hola info' },
              {
                direction: 'saliente',
                sender: 'ia',
                body: 'El *curso de postres en vaso* es un *curso 100 % online* ideal para emprender.',
              },
            ],
            customerName: 'Marta',
            customerCountry: 'CO',
            productPrices: PRICES_POSTRES,
            sellerName: 'María',
            styleGuide: DEFAULT_STYLE_GUIDE,
            linkAlreadySent: false,
            currentStatus: 'en_conversacion',
            customerMemory: makeMemory({
              name: 'Marta',
              confirmedCountry: 'CO',
              introInfoSent: true,
            }),
            primaryModel: 'gemini-3.1-flash-lite',
            fallbackModel: '',
            maxAttemptsPerModel: 3,
          }),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.trim().length > 15);
        },
      },
      {
        label: '20-followup-2-enlace-enviado',
        run: () =>
          generateFollowupMessage({
            followupType: 'followup_2',
            product: PRODUCT_POSTRES,
            otherProducts: [PRODUCT_VELAS],
            history: [
              { direction: 'entrante', sender: 'cliente', body: 'Sí, dame el enlace' },
              {
                direction: 'saliente',
                sender: 'ia',
                body: 'Aquí tienes el enlace: https://go.hotmart.com/POSTRES999',
              },
            ],
            customerName: 'Andrea',
            customerCountry: 'CO',
            productPrices: PRICES_POSTRES,
            sellerName: 'María',
            styleGuide: DEFAULT_STYLE_GUIDE,
            linkAlreadySent: true,
            currentStatus: 'enlace_enviado',
            customerMemory: makeMemory({
              name: 'Andrea',
              confirmedCountry: 'CO',
              introInfoSent: true,
              receivedEnrollmentLink: true,
            }),
            primaryModel: 'gemini-3.1-flash-lite',
            fallbackModel: '',
            maxAttemptsPerModel: 3,
          }),
        assertQuality: (r) => {
          assert.equal(r.aiUnavailable, false);
          assert.ok(r.replyText.trim().length > 15);
          assert.ok(!/https?:\/\//i.test(r.replyText));
        },
      },
    ];

    const results: Array<{
      label: string;
      totalMs: number;
      geminiMs: number;
      validatorMs: number;
      retryWaitMs: number;
      retries: number;
      modelUsed: string;
      validatorPassed: boolean;
    }> = [];

    let lastUsedApi = false;
    for (const c of cases) {
      if (lastUsedApi) {
        await new Promise((r) => setTimeout(r, 2200));
      }
      const t0 = performance.now();
      const res = await c.run();
      const totalMs = Math.round(performance.now() - t0);
      lastUsedApi = (res.attemptsLog?.length || 0) > 0;
      console.log(
        `[Turn] ${c.label.padEnd(36)} | ${(totalMs / 1000).toFixed(2)}s | model=${res.modelUsed || '-'} | fallback=${Boolean(res.fallbackTriggered)} | regen=${res.regenerated} | valid=${res.validatorPassed}${res.validatorPassed ? '' : ` | reasons=${res.validatorReasons.join(' ; ')}`}`,
      );
      if (res.attemptsLog.length > 0 || res.modelUsed) {
        assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
      }
      assert.equal(Boolean(res.fallbackTriggered), false);
      for (const att of res.attemptsLog) {
        assert.equal(att.model, 'gemini-3.1-flash-lite');
      }
      c.assertQuality(res);

      const saved = recordResponseTiming({
        source: 'simulator',
        taskType: res.isIntroInfoMessage
          ? 'intro_info'
          : res.isFollowupMessage
            ? res.followupType || 'followup_1'
            : 'normal',
        conversationId: 'conv-benchmark-20',
        customerLabel: c.label,
        modelUsed: res.modelUsed || VERIFIED_DEFAULT_MODEL_PRIORITY[0],
        ...buildResponseTimingAttemptMeta(res, VERIFIED_DEFAULT_MODEL_PRIORITY[0]),
        debounceMs: 0,
        dbReadMs: 0,
        geminiMs: res.timings?.geminiMs ?? totalMs,
        validatorMs: res.timings?.validatorMs ?? 0,
        retryWaitMs: res.timings?.retryWaitMs ?? 0,
        whatsappSendMs: 0,
        totalMs,
        regenerated: res.regenerated,
        retriesCount: res.timings?.retriesCount ?? 0,
        ok: !res.aiUnavailable && res.validatorPassed,
      });

      results.push({
        label: c.label,
        totalMs: saved.totalMs,
        geminiMs: saved.geminiMs,
        validatorMs: saved.validatorMs,
        retryWaitMs: saved.retryWaitMs,
        retries: saved.retriesCount,
        modelUsed: saved.modelUsed,
        validatorPassed: res.validatorPassed,
      });
    }

    const avgMs = Math.round(results.reduce((s, r) => s + r.totalMs, 0) / results.length);
    const maxMs = Math.max(...results.map((r) => r.totalMs));
    const under10Count = results.filter((r) => r.totalMs <= 10_000).length;
    const over20Count = results.filter((r) => r.totalMs > 20_000).length;
    const under10Pct = Math.round((under10Count / results.length) * 100);

    console.log('\n=== BENCHMARK 20 TURNOS EN VIVO ===');
    for (const row of results) {
      console.log(
        `${row.label.padEnd(36)} | ${(row.totalMs / 1000).toFixed(2)}s | model=${row.modelUsed} | retries=${row.retries} | valid=${row.validatorPassed}`,
      );
    }
    console.log(
      `RESUMEN: promedio=${(avgMs / 1000).toFixed(2)}s | max=${(maxMs / 1000).toFixed(2)}s | <10s=${under10Pct}% (${under10Count}/${results.length}) | >20s=${over20Count}\n`,
    );

    assert.ok(
      under10Pct >= 90,
      `Se requiere >= 90% de respuestas bajo 10 s, obtenido ${under10Pct}% (${under10Count}/${results.length})`,
    );
    assert.equal(over20Count, 0, `Se esperaban 0 respuestas > 20 s, hubo ${over20Count}`);
  });
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
