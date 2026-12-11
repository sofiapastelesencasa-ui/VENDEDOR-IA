import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE_GUIDE,
  type MessageRecord,
  type PlatformSettings,
  type ProductSheet,
} from '../shared/types.ts';
import { extractPendingInboundTurn } from '../server/ai/geminiRecovery.ts';
import {
  buildImageInlineDataParts,
  sanitizeVisualAnalysisText,
} from '../server/ai/imageAnalyzer.ts';
import { generateValidatedSalesReply, type GeminiRuntimeHooks } from '../server/ai/salesEngine.ts';
import { validateSalesReply } from '../server/ai/validator.ts';
import { detectInboundImageFormatFromBuffer } from '../server/db/repository.ts';
import { isAllowedMetaMediaUrl } from '../server/whatsapp/metaProvider.ts';
import type { WhatsAppProvider } from '../server/whatsapp/provider.ts';
import { WhatsAppWebhookCoordinator } from '../server/whatsapp/webhookHandler.ts';

// Minimal valid 1x1 PNG & JPEG magic headers for testing
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const SAMPLE_JPEG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const PRODUCT_POSTRES: ProductSheet = {
  id: 'prod-postres',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online de postres en vaso.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero'],
  features: ['Más de 40 clases paso a paso'],
  courseContent: 'Clases grabadas.',
  modules: ['Módulo 1: Bases'],
  bonuses: ['Recetario'],
  guarantee: '7 días de garantía.',
  targetAudience: 'Emprendedores',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: 'Precio promocional',
  affiliateLink: 'https://go.hotmart.com/POSTRES123',
  extraInfo: '',
};

const PRODUCT_MANICURA: ProductSheet = {
  id: 'prod-manicura',
  name: 'Curso de Manicura Rusa Profesional',
  isActive: true,
  description: 'Domina la técnica de manicura rusa desde cero.',
  price: 29,
  previousPrice: 59.9,
  currency: 'USD',
  benefits: ['Acabado limpio profesional'],
  features: ['Clases paso a paso'],
  courseContent: 'Técnica combinada y rusa.',
  modules: ['Módulo 1: Cutícula'],
  bonuses: ['Guía de fresas'],
  guarantee: '7 días de garantía.',
  targetAudience: 'Estilistas',
  faq: [],
  objections: [],
  testimonials: [],
  activePromotions: 'Precio promocional',
  affiliateLink: 'https://go.hotmart.com/MANICURA456',
  extraInfo: '',
};

const BASE_SETTINGS: PlatformSettings = {
  debounceSeconds: 1,
  introDelayMinutes: 5,
  followup1Hours: 3,
  followup2Hours: 20,
  maxFollowups: 2,
  quietHoursStart: '22:00',
  quietHoursEnd: '07:00',
  quietHoursTimezone: 'America/Lima',
  activeProductId: PRODUCT_POSTRES.id,
  primaryGeminiModel: 'gemini-2.5-flash',
  fallbackGeminiModel: 'gemini-2.5-flash-lite',
  sendFallbackWaitMessage: false,
  fallbackWaitMessage: '',
  welcomeMessage: 'HOLA',
  autoReplyNonTextMessage: 'Solo texto por ahora',
  sellerName: 'María Gutiérrez',
  styleGuide: DEFAULT_STYLE_GUIDE,
  priceFlow: 'ask_first',
  maxAttemptsPerModel: 2,
  maxRecoveryCycles: 4,
};

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}

await test('1. sanitizeVisualAnalysisText protege datos financieros y personales sensibles', () => {
  const raw =
    'Voucher con tarjeta 4532 8910 2233 7788, CVV 419, DNI: A88291033, cuenta CLABE 012180015012345678, correo laura.gomez@gmail.com.';
  const sanitized = sanitizeVisualAnalysisText(raw);

  assert.equal(sanitized.includes('4532 8910 2233 7788'), false);
  assert.equal(sanitized.includes('419'), false);
  assert.equal(sanitized.includes('A88291033'), false);
  assert.equal(sanitized.includes('012180015012345678'), false);
  assert.equal(sanitized.includes('laura.gomez@gmail.com'), false);
  assert.match(sanitized, /\*\*\*\*7788/);
  assert.match(sanitized, /\[oculto\]/i);
  assert.match(sanitized, /\[protegido\]/i);
  assert.match(sanitized, /l\*\*\*@gmail\.com/);
});

await test('2. isAllowedMetaMediaUrl y detectInboundImageFormatFromBuffer validan descargas seguras', () => {
  assert.equal(
    isAllowedMetaMediaUrl('https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123'),
    true,
  );
  assert.equal(isAllowedMetaMediaUrl('https://scontent.whatsapp.net/v/t61/abc.jpg'), true);
  assert.equal(isAllowedMetaMediaUrl('http://lookaside.fbsbx.com/insecure.jpg'), false);
  assert.equal(isAllowedMetaMediaUrl('https://evil.example.com/payload.jpg'), false);
  assert.equal(isAllowedMetaMediaUrl('https://169.254.169.254/latest/meta-data'), false);

  const pngBuf = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
  assert.deepEqual(detectInboundImageFormatFromBuffer(pngBuf, 'image/png'), {
    ext: 'png',
    mimeType: 'image/png',
  });
  assert.deepEqual(detectInboundImageFormatFromBuffer(SAMPLE_JPEG_BUF, 'image/jpeg'), {
    ext: 'jpg',
    mimeType: 'image/jpeg',
  });
  assert.equal(detectInboundImageFormatFromBuffer(Buffer.from('not-an-image'), 'image/jpeg'), null);
});

await test('3. Validator Regla #7 bloquea confirmar compra únicamente con imagen de comprobante', () => {
  const invalidConfirmation = validateSalesReply({
    replyText:
      '¡Pago confirmado! Tu compra ya está aprobada y el acceso al curso ya fue enviado a tu correo.',
    product: PRODUCT_POSTRES,
    linkAlreadySent: true,
    latestCustomerMessages: ['Te envío mi comprobante de pago'],
    hasInboundImages: true,
    imageIsPaymentReceipt: true,
    welcomeAlreadySent: true,
  });
  assert.equal(invalidConfirmation.valid, false);
  assert.equal(
    invalidConfirmation.reasons.some((r) => /comprobante|Hotmart|confirmada/i.test(r)),
    true,
  );

  const validReply = validateSalesReply({
    replyText:
      '¡Muchas gracias por enviarnos tu comprobante! 💕 Ten en cuenta que una imagen por sí sola no confirma automáticamente el pago, ya que la inscripción requiere verificación real de Hotmart. Nuestro equipo validará la operación y te avisaremos por aquí.',
    product: PRODUCT_POSTRES,
    linkAlreadySent: true,
    latestCustomerMessages: ['Te envío mi comprobante de pago'],
    hasInboundImages: true,
    imageIsPaymentReceipt: true,
    welcomeAlreadySent: true,
  });
  assert.equal(validReply.valid, true, `Motivos inesperados: ${validReply.reasons.join('; ')}`);
});

await test('4. Validator Regla #5 exige pedir otra fotografía más clara cuando la imagen es borrosa', () => {
  const invalidUnclear = validateSalesReply({
    replyText: 'Veo que pagaste $19 dólares correctamente por el curso 😊',
    product: PRODUCT_POSTRES,
    linkAlreadySent: true,
    latestCustomerMessages: ['Mira la foto'],
    hasInboundImages: true,
    imageIsUnclear: true,
    welcomeAlreadySent: true,
  });
  assert.equal(invalidUnclear.valid, false);

  const validUnclear = validateSalesReply({
    replyText:
      '¡Gracias por enviarla! 💕 La fotografía se ve un poco borrosa y no alcanzo a distinguir bien el detalle. ¿Podrías enviarme otra foto más clara o nítida para ayudarte enseguida? 😊',
    product: PRODUCT_POSTRES,
    linkAlreadySent: true,
    latestCustomerMessages: ['Mira la foto'],
    hasInboundImages: true,
    imageIsUnclear: true,
    welcomeAlreadySent: true,
  });
  assert.equal(validUnclear.valid, true, `Motivos inesperados: ${validUnclear.reasons.join('; ')}`);
});

await test('5. generateValidatedSalesReply envía inlineData multimodal, nunca confirma compra con comprobante y sanitiza análisis', async () => {
  let capturedParts: Array<Record<string, unknown>> = [];

  const mockHooks: GeminiRuntimeHooks = {
    skipModelListCache: true,
    aiClientOverride: {
      models: {
        generateContent: async (req: unknown) => {
          const typedReq = req as {
            contents: { role: string; parts: Array<Record<string, unknown>> } | string;
          };
          if (typeof typedReq.contents !== 'string' && Array.isArray(typedReq.contents?.parts)) {
            capturedParts = typedReq.contents.parts;
          }
          return {
            text: JSON.stringify({
              replyText:
                '¡Gracias por compartir tu comprobante! 💕 Una imagen por sí sola no confirma automáticamente la compra, ya que el pago debe validarse mediante verificación real en Hotmart. Nuestro equipo revisará tu operación y en cuanto quede validada tu acceso oficial llegará al correo que registraste en Hotmart.',
              suggestedStatus: 'compra_confirmada', // El modelo intentó confirmar por error; el engine debe forzar compra_reportada + needsHumanReview
              optOutDetected: false,
              linkIncluded: false,
              selectedMediaIds: [],
              needsHumanReview: false,
              imageCategory: 'comprobante_pago',
              imageIsClear: true,
              imageIsPaymentReceipt: true,
              imageObservationSummary:
                'Captura de transferencia por $19 USD con tarjeta 4111 2222 3333 4444 y correo ana.perez@gmail.com.',
              reasoning: 'Se analizó comprobante enviado por la cliente.',
            }),
          };
        },
      },
    } as unknown as GeminiRuntimeHooks['aiClientOverride'],
  };

  const partsBuilt = buildImageInlineDataParts([
    { mimeType: 'image/png', base64Data: SAMPLE_PNG_BASE64 },
  ]);
  assert.equal(partsBuilt.length, 1);

  const result = await generateValidatedSalesReply(
    {
      product: PRODUCT_POSTRES,
      otherProducts: [PRODUCT_MANICURA],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Hola soy Ana' },
        { direction: 'saliente', sender: 'ia', body: '¡Hola Ana! ¿Cómo te ayudo?', status: 'welcome_message' },
      ],
      customerName: 'Ana',
      currentStatus: 'enlace_enviado',
      linkAlreadySent: true,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['Ya pagué mira mi comprobante'],
      inboundImages: [
        {
          imageUrl: 'https://example.supabase.co/storage/v1/object/public/product-media/voucher.png',
          mimeType: 'image/png',
          base64Data: SAMPLE_PNG_BASE64,
          caption: 'Ya pagué mira mi comprobante',
        },
      ],
    },
    mockHooks,
  );

  assert.equal(result.aiUnavailable, false);
  assert.equal(result.escalatedToHuman, false);
  assert.equal(result.isPurchaseAccessNotification, undefined);
  assert.equal(result.suggestedStatus, 'compra_reportada');
  assert.equal(result.needsHumanReview, true);
  assert.ok(capturedParts.some((p) => Boolean((p as { inlineData?: unknown }).inlineData)));
  assert.ok(capturedParts.some((p) => typeof (p as { text?: unknown }).text === 'string'));
  assert.equal(result.inboundImageAnalysis?.category, 'comprobante_pago');
  assert.equal(result.inboundImageAnalysis?.isPaymentReceipt, true);
  assert.equal(result.inboundImageAnalysis?.summary.includes('4111 2222 3333 4444'), false);
  assert.equal(result.inboundImageAnalysis?.summary.includes('ana.perez@gmail.com'), false);
});

await test('6. generateValidatedSalesReply maneja imagen borrosa y funciona en cualquier producto del catálogo', async () => {
  const mockHooks: GeminiRuntimeHooks = {
    skipModelListCache: true,
    aiClientOverride: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            replyText:
              '¡Gracias por enviarla! 😊 La foto salió un poquito borrosa y no alcanzo a ver los detalles. ¿Podrías tomar otra fotografía más nítida para ayudarte mejor con el *Curso de Manicura Rusa Profesional*? 💕',
            suggestedStatus: 'en_conversacion',
            optOutDetected: false,
            linkIncluded: false,
            selectedMediaIds: [],
            needsHumanReview: false,
            imageCategory: 'borrosa_ilegible',
            imageIsClear: false,
            imageIsPaymentReceipt: false,
            imageObservationSummary: 'Fotografía borrosa e ilegible enviada por el cliente.',
            reasoning: 'Imagen borrosa; se pide nueva fotografía.',
          }),
        }),
      },
    } as unknown as GeminiRuntimeHooks['aiClientOverride'],
  };

  const result = await generateValidatedSalesReply(
    {
      product: PRODUCT_MANICURA,
      otherProducts: [PRODUCT_POSTRES],
      history: [
        { direction: 'entrante', sender: 'cliente', body: 'Quiero el curso de manicura' },
        { direction: 'saliente', sender: 'ia', body: '¡Con gusto! Te cuento sobre Manicura Rusa.', status: 'welcome_message' },
      ],
      currentStatus: 'en_conversacion',
      linkAlreadySent: false,
      introInfoAlreadySent: true,
      latestCustomerMessages: ['Mira mis herramientas'],
      inboundImages: [
        {
          mimeType: 'image/png',
          base64Data: SAMPLE_PNG_BASE64,
          caption: 'Mira mis herramientas',
        },
      ],
    },
    mockHooks,
  );

  assert.equal(result.aiUnavailable, false);
  assert.equal(result.validatorPassed, true);
  assert.equal(result.inboundImageAnalysis?.category, 'borrosa_ilegible');
  assert.equal(result.inboundImageAnalysis?.isClear, false);
  assert.equal(result.inboundImageAnalysis?.relatedProductId, PRODUCT_MANICURA.id);
});

await test('7. WhatsAppWebhookCoordinator descarga imagen entrante, ejecuta Gemini multimodal y guarda análisis (y tolera fallo de descarga)', async () => {
  const savedMessages: Array<{ body: string; status?: string; inboundImage?: unknown }> = [];
  const analyzedUpdates: Array<{ messageIds: string[]; summary: string }> = [];
  let aiCalledWithImages = 0;

  const mockProvider: WhatsAppProvider = {
    providerName: 'meta-mock',
    isConfigured: () => true,
    getMissingCredentials: () => [],
    verifyWebhookSignature: () => ({ valid: true }),
    sendTextMessage: async () => ({ sent: true, messageId: 'wamid.out.1' }),
    sendImageMessage: async () => ({ sent: true, messageId: 'wamid.img.out.1' }),
    sendCtaUrlMessage: async () => ({ sent: true, messageId: 'wamid.cta.1' }),
    downloadMedia: async (mediaId: string) => {
      if (mediaId === 'media-fail') {
        return { ok: false, error: 'Timeout descargando archivo de Meta.' };
      }
      return {
        ok: true,
        buffer: Buffer.from(SAMPLE_PNG_BASE64, 'base64'),
        base64Data: SAMPLE_PNG_BASE64,
        mimeType: 'image/png',
        sha256: 'abc123',
      };
    },
  };

  let seqMsgId = 1;
  const mockConv = {
    id: 'conv-wa-img-1',
    customerId: 'cust-wa-img-1',
    phone: '51999888777',
    customerName: 'Laura',
    customerCity: 'Lima',
    customerCountry: 'PE',
    commercialStatus: 'en_conversacion' as const,
    productId: PRODUCT_MANICURA.id,
    aiActive: true,
    optOut: false,
    needsHuman: false,
    humanReason: '',
    waitNoticeSent: false,
    linkSent: false,
    welcomeSent: true,
    priceFlow: 'ask_first' as const,
    lastMessagePreview: '',
    isSimulator: false,
    lastCustomerMessageAt: new Date().toISOString(),
  };

  const coordinator = new WhatsAppWebhookCoordinator(mockProvider, {
    isSupabaseConfigured: () => true,
    getActiveProductAndSettings: async () => ({
      activeProduct: PRODUCT_MANICURA,
      productPrices: [],
      settings: BASE_SETTINGS,
    }),
    tryClaimProcessedMessage: async () => true,
    upsertWhatsAppCustomerAndConversation: async () => ({
      customer: {
        id: mockConv.customerId,
        phone: mockConv.phone,
        name: 'Laura',
        city: 'Lima',
        country: 'PE',
        commercialStatus: 'en_conversacion',
        interestedProductId: PRODUCT_MANICURA.id,
        aiActive: true,
        optOut: false,
        internalNotes: '',
        source: 'whatsapp',
      },
      conversation: mockConv,
      reactivatedFromInactive: false,
    }),
    cancelAllPendingTasksForCustomer: async () => 0,
    saveMessageAndTouchConversation: async (params) => {
      const rec: MessageRecord = {
        id: `msg-${seqMsgId++}`,
        conversationId: params.conversationId,
        customerId: params.customerId,
        direction: params.direction,
        body: params.body,
        waMessageId: params.waMessageId,
        sender: params.sender,
        status: params.status,
        createdAt: new Date().toISOString(),
        inboundImage: params.inboundImage,
      };
      savedMessages.push({
        body: params.body,
        status: params.status,
        inboundImage: params.inboundImage,
      });
      return rec;
    },
    uploadInboundCustomerImage: async (params) => ({
      imageUrl: `https://demo.supabase.co/storage/v1/object/public/product-media/customer-inbound/${params.conversationId}/test.png`,
      mimeType: params.mimeType,
      base64Data: params.base64Data || SAMPLE_PNG_BASE64,
    }),
    updateMessageInboundImageAnalysis: async ({ messageIds, analysis }) => {
      analyzedUpdates.push({ messageIds, summary: analysis.summary });
    },
    getMultiProductRuntimeCatalog: async () => ({
      activeProduct: PRODUCT_MANICURA,
      allProducts: [PRODUCT_MANICURA, PRODUCT_POSTRES],
      activeCatalog: [PRODUCT_MANICURA, PRODUCT_POSTRES],
      allPrices: [],
      settings: BASE_SETTINGS,
    }),
    getWebhookTurnContext: async () => ({
      conversation: mockConv,
      recentMessages: [
        {
          id: 'msg-0',
          conversationId: mockConv.id,
          customerId: mockConv.customerId,
          direction: 'saliente',
          body: '¡Hola Laura!',
          sender: 'ia',
          status: 'welcome_message',
          createdAt: new Date(Date.now() - 10_000).toISOString(),
        },
        {
          id: 'msg-1',
          conversationId: mockConv.id,
          customerId: mockConv.customerId,
          direction: 'entrante',
          body: '¿Este kit sirve para el curso?',
          sender: 'cliente',
          status: 'customer_image',
          createdAt: new Date().toISOString(),
          inboundImage: savedMessages[0]?.inboundImage as MessageRecord['inboundImage'],
        },
      ],
      customerMemory: null,
      isReactivatedConversation: false,
      timeSinceLastCustomerMessageHours: 0,
      eligibleMedia: [],
      guaranteeResendMedia: null,
      portadaResendMedia: null,
      linkButtonMedia: null,
      maxMediaForTurn: 0,
    }),
    generateValidatedSalesReply: async (input) => {
      aiCalledWithImages = input.inboundImages?.length || 0;
      return {
        replyText:
          '¡Qué buen kit tienes! 💕 Sí, con ese torno y tus fresas podrás aprovechar muchísimo el *Curso de Manicura Rusa Profesional*.',
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: false,
        attemptsLog: [],
        validatorPassed: true,
        validatorReasons: [],
        regenerated: false,
        reasoning: 'Imagen analizada correctamente.',
        inboundImageAnalysis: {
          category: 'producto_relacionado',
          isClear: true,
          isPaymentReceipt: false,
          relatedProductId: PRODUCT_MANICURA.id,
          relatedProductName: PRODUCT_MANICURA.name,
          summary: 'Foto de torno eléctrico y kit básico de manicura.',
          analyzedAt: new Date().toISOString(),
        },
      };
    },
    dispatchAndPersistWhatsAppReply: async () => ({
      sent: true,
      savedReply: {
        id: 'msg-reply-1',
        conversationId: mockConv.id,
        customerId: mockConv.customerId,
        direction: 'saliente',
        body: '¡Qué buen kit tienes!',
        sender: 'ia',
        status: 'sent',
      },
    }),
    recordResponseTiming: (entry) => ({
      ...entry,
      id: 'timing-1',
      createdAt: new Date().toISOString(),
      exceeded20s: false,
      slowestStep: 'gemini',
    }),
    markRecoverySuccessForConversation: async () => undefined,
    logTransientRecoveredTurnIfNeeded: async () => undefined,
  });

  await coordinator.processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              contacts: [{ wa_id: '51999888777', profile: { name: 'Laura' } }],
              messages: [
                {
                  id: 'wamid.in.img.1',
                  from: '51999888777',
                  type: 'image',
                  image: {
                    id: 'media-ok',
                    mime_type: 'image/png',
                    caption: '¿Este kit sirve para el curso?',
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  await coordinator.flushDebouncedTurn('51999888777');

  assert.equal(savedMessages.length, 1);
  assert.equal(savedMessages[0].status, 'customer_image');
  assert.equal(aiCalledWithImages, 1);
  assert.equal(analyzedUpdates.length, 1);
  assert.equal(analyzedUpdates[0].messageIds.includes('msg-1'), true);

  // Also test graceful download error handling
  await coordinator.processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messages: [
                {
                  id: 'wamid.in.img.fail',
                  from: '51999888777',
                  type: 'image',
                  image: { id: 'media-fail', mime_type: 'image/jpeg' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  await coordinator.flushDebouncedTurn('51999888777');
  assert.equal(savedMessages.length, 2);
  assert.match(
    (savedMessages[1].inboundImage as { downloadError?: string })?.downloadError || '',
    /Timeout descargando/,
  );
});

await test('8. extractPendingInboundTurn conserva inboundImage durante recuperación tras HTTP 503', () => {
  const pending = extractPendingInboundTurn([
    {
      id: 'm1',
      direction: 'saliente',
      sender: 'ia',
      body: '¿En qué te puedo ayudar?',
      status: 'sent',
      createdAt: '2026-01-01T10:00:00.000Z',
    },
    {
      id: 'm2',
      direction: 'entrante',
      sender: 'cliente',
      body: 'Aquí está la captura',
      status: 'customer_image',
      createdAt: '2026-01-01T10:01:00.000Z',
      inboundImage: {
        imageUrl: 'https://demo.supabase.co/storage/v1/object/public/product-media/cap.png',
        mimeType: 'image/png',
        caption: 'Aquí está la captura',
      },
    },
  ]);

  assert.equal(pending.hasPendingInbound, true);
  assert.equal(pending.pendingMessages.length, 1);
  assert.equal(
    pending.pendingMessages[0].inboundImage?.imageUrl,
    'https://demo.supabase.co/storage/v1/object/public/product-media/cap.png',
  );
});
