import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { extractExplicitCountryFromMessages } from '../../shared/countries.ts';
import type { InboundImageAttachment } from '../../shared/types.ts';
import { getServerSecrets } from '../config/env.ts';
import {
  buildResponseTimingAttemptMeta,
  extractPendingInboundTurn,
  runWithConversationLock,
} from '../ai/geminiRecovery.ts';
import { defaultRecoveryStore } from '../ai/recoveryStore.ts';
import {
  enqueueSilentRecoveryForAiFailure,
  logTransientRecoveredTurnIfNeeded,
} from '../ai/silentRecoveryCoordinator.ts';
import {
  extractCustomerCityFromMessages,
  extractCustomerNameFromMessages,
} from '../ai/customerMemory.ts';
import { detectDeterministicOptOut, generateValidatedSalesReply } from '../ai/salesEngine.ts';
import { resolveTurnProductSelection } from '../ai/productResolver.ts';
import {
  cancelAllPendingTasksForCustomer,
  getActiveProductAndSettings,
  getEligibleMediaForTurn,
  getMultiProductRuntimeCatalog,
  getWebhookTurnContext,
  markConversationHumanAttention,
  recordResponseTiming,
  saveMessageAndTouchConversation,
  scheduleFollowupTasksForCustomer,
  scheduleIntroInfoTask,
  setConversationProduct,
  tryClaimProcessedMessage,
  updateMessageInboundImageAnalysis,
  uploadInboundCustomerImage,
  upsertWhatsAppCustomerAndConversation,
} from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/supabaseClient.ts';
import type { WhatsAppProvider } from './provider.ts';
import {
  dispatchAndPersistWhatsAppReply,
  sendCtaEnrollmentWithFallback,
  type CtaEnrollmentSendOutcome,
} from './replyDispatcher.ts';

export { sendCtaEnrollmentWithFallback };
export type CtaSendAttemptOutcome = CtaEnrollmentSendOutcome;

interface DebounceEntry {
  timer: ReturnType<typeof setTimeout>;
  firstReceivedAtMs: number;
  texts: string[];
  inboundImages: InboundImageAttachment[];
  savedMessageIds: string[];
  conversationId: string;
  customerId: string;
  customerName: string;
}

export function computeAdaptiveDebounceMs(texts: string[], debounceSeconds: number): number {
  const maxMs = Math.max(1000, Math.min(30_000, Math.round(debounceSeconds * 1000)));
  const combined = texts.join(' ').trim();
  if (!combined) return maxMs;
  const wordCount = combined.split(/\s+/).filter(Boolean).length;
  const looksComplete = /[?!.]$/.test(combined) || combined.length >= 28 || wordCount >= 5;
  if (looksComplete) {
    return Math.min(maxMs, 1500);
  }
  return maxMs;
}

export interface MetaWebhookBody {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        contacts?: Array<{
          wa_id?: string;
          profile?: { name?: string };
        }>;
        messages?: Array<{
          id?: string;
          from?: string;
          type?: string;
          timestamp?: string;
          text?: { body?: string };
          image?: {
            id?: string;
            mime_type?: string;
            sha256?: string;
            caption?: string;
          };
        }>;
      };
    }>;
  }>;
}

export interface WebhookCoordinatorDeps {
  isSupabaseConfigured: typeof isSupabaseConfigured;
  getActiveProductAndSettings: typeof getActiveProductAndSettings;
  tryClaimProcessedMessage: typeof tryClaimProcessedMessage;
  upsertWhatsAppCustomerAndConversation: typeof upsertWhatsAppCustomerAndConversation;
  cancelAllPendingTasksForCustomer: typeof cancelAllPendingTasksForCustomer;
  saveMessageAndTouchConversation: typeof saveMessageAndTouchConversation;
  uploadInboundCustomerImage: typeof uploadInboundCustomerImage;
  updateMessageInboundImageAnalysis: typeof updateMessageInboundImageAnalysis;
  getMultiProductRuntimeCatalog: typeof getMultiProductRuntimeCatalog;
  getWebhookTurnContext: typeof getWebhookTurnContext;
  setConversationProduct: typeof setConversationProduct;
  getEligibleMediaForTurn: typeof getEligibleMediaForTurn;
  generateValidatedSalesReply: typeof generateValidatedSalesReply;
  dispatchAndPersistWhatsAppReply: typeof dispatchAndPersistWhatsAppReply;
  markConversationHumanAttention: typeof markConversationHumanAttention;
  scheduleIntroInfoTask: typeof scheduleIntroInfoTask;
  scheduleFollowupTasksForCustomer: typeof scheduleFollowupTasksForCustomer;
  recordResponseTiming: typeof recordResponseTiming;
  enqueueSilentRecoveryForAiFailure: typeof enqueueSilentRecoveryForAiFailure;
  logTransientRecoveredTurnIfNeeded: typeof logTransientRecoveredTurnIfNeeded;
  markRecoverySuccessForConversation: typeof defaultRecoveryStore.markRecoverySuccessForConversation;
}

const DEFAULT_WEBHOOK_DEPS: WebhookCoordinatorDeps = {
  isSupabaseConfigured,
  getActiveProductAndSettings,
  tryClaimProcessedMessage,
  upsertWhatsAppCustomerAndConversation,
  cancelAllPendingTasksForCustomer,
  saveMessageAndTouchConversation,
  uploadInboundCustomerImage,
  updateMessageInboundImageAnalysis,
  getMultiProductRuntimeCatalog,
  getWebhookTurnContext,
  setConversationProduct,
  getEligibleMediaForTurn,
  generateValidatedSalesReply,
  dispatchAndPersistWhatsAppReply,
  markConversationHumanAttention,
  scheduleIntroInfoTask,
  scheduleFollowupTasksForCustomer,
  recordResponseTiming,
  enqueueSilentRecoveryForAiFailure,
  logTransientRecoveredTurnIfNeeded,
  markRecoverySuccessForConversation: (params) =>
    defaultRecoveryStore.markRecoverySuccessForConversation(params),
};

export class WhatsAppWebhookCoordinator {
  private provider: WhatsAppProvider;
  private deps: WebhookCoordinatorDeps;
  private debounceByPhone = new Map<string, DebounceEntry>();

  constructor(provider: WhatsAppProvider, deps?: Partial<WebhookCoordinatorDeps>) {
    this.provider = provider;
    this.deps = { ...DEFAULT_WEBHOOK_DEPS, ...(deps || {}) };
  }

  public handleVerify = (req: Request, res: Response): void => {
    const mode = String(req.query['hub.mode'] || '');
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');

    const { whatsappVerifyToken } = getServerSecrets();
    if (!whatsappVerifyToken) {
      res.status(503).send('Configuración pendiente: falta WHATSAPP_VERIFY_TOKEN.');
      return;
    }

    if (mode === 'subscribe' && token.length === whatsappVerifyToken.length) {
      const match = crypto.timingSafeEqual(
        Buffer.from(token, 'utf8'),
        Buffer.from(whatsappVerifyToken, 'utf8'),
      );
      if (match) {
        res.status(200).send(challenge);
        return;
      }
    }

    res.status(403).send('Token de verificación inválido.');
  };

  public handleIncoming = (req: Request, res: Response): void => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const signatureHeader = req.header('x-hub-signature-256');
    const sigCheck = this.provider.verifyWebhookSignature(rawBody, signatureHeader);

    if (!sigCheck.valid) {
      res.status(401).json({ error: sigCheck.reason || 'Firma de webhook inválida.' });
      return;
    }

    res.status(200).send('EVENT_RECEIVED');

    const body = req.body as MetaWebhookBody;
    if (!body || body.object !== 'whatsapp_business_account') {
      return;
    }

    setImmediate(() => {
      void this.processWebhookPayload(body).catch((err) => {
        console.error('Error procesando webhook de WhatsApp:', err);
      });
    });
  };

  public async processWebhookPayload(body: MetaWebhookBody): Promise<void> {
    if (!this.deps.isSupabaseConfigured()) {
      console.warn(
        'Webhook recibido pero Supabase no está configurado (faltan SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY).',
      );
      return;
    }

    const { activeProduct, settings } = await this.deps.getActiveProductAndSettings();

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field && change.field !== 'messages') continue;
        const value = change.value;
        if (!value || !Array.isArray(value.messages)) continue;

        const contactMap = new Map<string, string>();
        for (const c of value.contacts || []) {
          if (c.wa_id) {
            contactMap.set(c.wa_id.replace(/[^\d]/g, ''), c.profile?.name || '');
          }
        }

        for (const msg of value.messages) {
          const waMessageId = (msg.id || '').trim();
          const fromPhone = (msg.from || '').replace(/[^\d]/g, '');
          if (!waMessageId || !fromPhone) continue;

          const claimed = await this.deps.tryClaimProcessedMessage(waMessageId);
          if (!claimed) {
            continue;
          }

          const contactName = contactMap.get(fromPhone) || '';
          const { customer, conversation } = await this.deps.upsertWhatsAppCustomerAndConversation({
            phone: fromPhone,
            contactName,
            activeProduct,
            priceFlowSetting: settings.priceFlow,
          });

          if (msg.type === 'image') {
            const mediaId = (msg.image?.id || '').trim();
            const caption = (msg.image?.caption || '').trim();
            const inboundBody = caption || '[Imagen enviada por el cliente]';
            let runtimeInboundImage: InboundImageAttachment;
            let persistedInboundImage: InboundImageAttachment;

            if (!mediaId) {
              runtimeInboundImage = {
                mimeType: (msg.image?.mime_type || 'image/jpeg').toLowerCase(),
                caption: caption || undefined,
                downloadError: 'El mensaje de imagen no incluyó identificador multimedia.',
              };
              persistedInboundImage = { ...runtimeInboundImage };
            } else {
              const dl = this.provider.downloadMedia
                ? await this.provider.downloadMedia(mediaId)
                : {
                    ok: false,
                    error: 'El proveedor de WhatsApp no tiene configurada la descarga multimedia.',
                  };

              if (dl.ok && dl.base64Data) {
                const effectiveMime = (dl.mimeType || msg.image?.mime_type || 'image/jpeg').toLowerCase();
                let uploadedImageUrl: string | undefined;
                let finalMime = effectiveMime;
                let storageWarning: string | undefined;

                try {
                  const uploaded = await this.deps.uploadInboundCustomerImage({
                    conversationId: conversation.id,
                    fileName: `wa_${mediaId}`,
                    mimeType: effectiveMime,
                    base64Data: dl.base64Data,
                    buffer: dl.buffer,
                  });
                  uploadedImageUrl = uploaded.imageUrl;
                  finalMime = uploaded.mimeType;
                } catch (uploadErr) {
                  storageWarning =
                    uploadErr instanceof Error
                      ? uploadErr.message
                      : 'No se pudo almacenar temporalmente la imagen.';
                }

                persistedInboundImage = {
                  imageUrl: uploadedImageUrl,
                  mimeType: finalMime,
                  waMediaId: mediaId,
                  caption: caption || undefined,
                  ...(storageWarning && !uploadedImageUrl ? { downloadError: storageWarning } : {}),
                };
                runtimeInboundImage = {
                  ...persistedInboundImage,
                  base64Data: dl.base64Data,
                };
              } else {
                persistedInboundImage = {
                  mimeType: (msg.image?.mime_type || 'image/jpeg').toLowerCase(),
                  waMediaId: mediaId,
                  caption: caption || undefined,
                  downloadError:
                    dl.error || 'No se pudo descargar la imagen enviada por WhatsApp.',
                };
                runtimeInboundImage = { ...persistedInboundImage };
              }
            }

            const [, savedMsg] = await Promise.all([
              this.deps.cancelAllPendingTasksForCustomer(customer.id),
              this.deps.saveMessageAndTouchConversation({
                conversationId: conversation.id,
                customerId: customer.id,
                direction: 'entrante',
                body: inboundBody,
                waMessageId,
                sender: 'cliente',
                status: 'customer_image',
                commercialStatus: conversation.commercialStatus,
                inboundImage: persistedInboundImage,
              }),
            ]);

            if (conversation.optOut) {
              continue;
            }

            if (caption && detectDeterministicOptOut([caption])) {
              const farewell =
                'Entendido, sin problema. No te enviaremos más mensajes automáticos. ¡Que tengas un buen día!';
              const sendRes = await this.provider.sendTextMessage(fromPhone, farewell);
              await this.deps.saveMessageAndTouchConversation({
                conversationId: conversation.id,
                customerId: customer.id,
                direction: 'saliente',
                body: sendRes.sent
                  ? farewell
                  : '[Opt-out registrado sin envío por WhatsApp pendiente]',
                waMessageId: sendRes.messageId,
                sender: 'ia',
                commercialStatus: 'no_interesado',
                optOut: true,
                aiActive: false,
              });
              continue;
            }

            if (!conversation.aiActive) {
              continue;
            }

            this.scheduleDebouncedReply({
              phone: fromPhone,
              conversationId: conversation.id,
              customerId: customer.id,
              customerName: conversation.customerName || contactName,
              textBody: inboundBody,
              inboundImage: runtimeInboundImage,
              savedMessageId: savedMsg.id,
              debounceSeconds: settings.debounceSeconds,
            });
            continue;
          }

          if (msg.type !== 'text') {
            const incomingDesc = `[Mensaje no textual recibido: ${msg.type || 'desconocido'}]`;
            await Promise.all([
              this.deps.cancelAllPendingTasksForCustomer(customer.id),
              this.deps.saveMessageAndTouchConversation({
                conversationId: conversation.id,
                customerId: customer.id,
                direction: 'entrante',
                body: incomingDesc,
                waMessageId,
                sender: 'cliente',
                commercialStatus: conversation.commercialStatus,
              }),
            ]);

            if (conversation.aiActive && !conversation.optOut) {
              const sendRes = await this.provider.sendTextMessage(
                fromPhone,
                settings.autoReplyNonTextMessage,
              );
              if (sendRes.sent) {
                await this.deps.saveMessageAndTouchConversation({
                  conversationId: conversation.id,
                  customerId: customer.id,
                  direction: 'saliente',
                  body: settings.autoReplyNonTextMessage,
                  waMessageId: sendRes.messageId,
                  sender: 'ia',
                  commercialStatus: conversation.commercialStatus,
                });
              }
            }
            continue;
          }

          const textBody = (msg.text?.body || '').trim();
          if (!textBody) continue;

          const [, savedMsg] = await Promise.all([
            this.deps.cancelAllPendingTasksForCustomer(customer.id),
            this.deps.saveMessageAndTouchConversation({
              conversationId: conversation.id,
              customerId: customer.id,
              direction: 'entrante',
              body: textBody,
              waMessageId,
              sender: 'cliente',
              commercialStatus: conversation.commercialStatus,
            }),
          ]);

          if (conversation.optOut) {
            continue;
          }

          if (detectDeterministicOptOut([textBody])) {
            const farewell =
              'Entendido, sin problema. No te enviaremos más mensajes automáticos. ¡Que tengas un buen día!';
            const sendRes = await this.provider.sendTextMessage(fromPhone, farewell);
            await this.deps.saveMessageAndTouchConversation({
              conversationId: conversation.id,
              customerId: customer.id,
              direction: 'saliente',
              body: sendRes.sent
                ? farewell
                : '[Opt-out registrado sin envío por WhatsApp pendiente]',
              waMessageId: sendRes.messageId,
              sender: 'ia',
              commercialStatus: 'no_interesado',
              optOut: true,
              aiActive: false,
            });
            continue;
          }

          if (!conversation.aiActive) {
            continue;
          }

          this.scheduleDebouncedReply({
            phone: fromPhone,
            conversationId: conversation.id,
            customerId: customer.id,
            customerName: conversation.customerName || contactName,
            textBody,
            savedMessageId: savedMsg.id,
            debounceSeconds: settings.debounceSeconds,
          });
        }
      }
    }
  }

  private scheduleDebouncedReply(params: {
    phone: string;
    conversationId: string;
    customerId: string;
    customerName: string;
    textBody: string;
    inboundImage?: InboundImageAttachment;
    savedMessageId?: string;
    debounceSeconds: number;
  }): void {
    const existing = this.debounceByPhone.get(params.phone);
    if (existing) {
      clearTimeout(existing.timer);
      existing.texts.push(params.textBody);
      if (params.inboundImage) {
        existing.inboundImages.push(params.inboundImage);
      }
      if (params.savedMessageId) {
        existing.savedMessageIds.push(params.savedMessageId);
      }
      if (params.customerName && !existing.customerName) {
        existing.customerName = params.customerName;
      }
      const delayMs = computeAdaptiveDebounceMs(existing.texts, params.debounceSeconds);
      existing.timer = setTimeout(() => {
        void this.flushDebouncedTurn(params.phone);
      }, delayMs);
      return;
    }

    const texts = [params.textBody];
    const delayMs = computeAdaptiveDebounceMs(texts, params.debounceSeconds);
    this.debounceByPhone.set(params.phone, {
      firstReceivedAtMs: Date.now(),
      texts,
      inboundImages: params.inboundImage ? [params.inboundImage] : [],
      savedMessageIds: params.savedMessageId ? [params.savedMessageId] : [],
      conversationId: params.conversationId,
      customerId: params.customerId,
      customerName: params.customerName,
      timer: setTimeout(() => {
        void this.flushDebouncedTurn(params.phone);
      }, delayMs),
    });
  }

  public async flushDebouncedTurn(phone: string): Promise<void> {
    const entry = this.debounceByPhone.get(phone);
    if (!entry) return;
    this.debounceByPhone.delete(phone);

    const debounceMs = Math.max(0, Math.round(Date.now() - entry.firstReceivedAtMs));

    await runWithConversationLock(entry.conversationId, async () => {
    try {
      const dbReadStartedAt = performance.now();
      const { activeProduct, allProducts, activeCatalog, allPrices, settings } =
        await this.deps.getMultiProductRuntimeCatalog();
      const turnCtx = await this.deps.getWebhookTurnContext({
        conversationId: entry.conversationId,
        customerId: entry.customerId,
        activeProductId: activeProduct.id,
        messageLimit: 20,
      });
      let conv = turnCtx.conversation;
      const {
        recentMessages,
        isReactivatedConversation,
        timeSinceLastCustomerMessageHours,
      } = turnCtx;
      let customerMemory = turnCtx.customerMemory;
      let eligibleMedia = turnCtx.eligibleMedia;
      let guaranteeResendMedia = turnCtx.guaranteeResendMedia;
      let portadaResendMedia = turnCtx.portadaResendMedia;
      let linkButtonMedia = turnCtx.linkButtonMedia;
      let maxMediaForTurn = turnCtx.maxMediaForTurn;

      if (!conv || !conv.aiActive || conv.optOut) {
        return;
      }

      const pendingTurn = extractPendingInboundTurn(recentMessages);
      const historyBeforeTurn = pendingTurn.hasPendingInbound
        ? pendingTurn.historyBefore
        : recentMessages
            .slice(0, Math.max(0, recentMessages.length - entry.texts.length))
            .filter((m) => m.status !== 'fallback_wait_notice')
            .map((m) => ({
              direction: m.direction,
              sender: m.sender,
              body: m.body,
              ...(m.inboundImage ? { inboundImage: m.inboundImage } : {}),
            }));
      const latestCustomerMessages = pendingTurn.hasPendingInbound
        ? pendingTurn.pendingMessages.map((m) => m.body)
        : entry.texts;

      const hydratedPendingImages = pendingTurn.hasPendingInbound
        ? pendingTurn.pendingMessages
            .map((m) => m.inboundImage)
            .filter((img): img is InboundImageAttachment => Boolean(img))
        : [];
      const runtimeImagesByKey = new Map<string, InboundImageAttachment>();
      for (const img of entry.inboundImages) {
        const key = img.waMediaId || img.imageUrl || '';
        if (key) runtimeImagesByKey.set(key, img);
      }
      const inboundImages: InboundImageAttachment[] = [];
      const seenImageKeys = new Set<string>();
      for (const img of [...hydratedPendingImages, ...entry.inboundImages]) {
        const key = img.waMediaId || img.imageUrl || `${img.mimeType}:${img.caption || ''}`;
        const enriched = runtimeImagesByKey.get(img.waMediaId || img.imageUrl || '') || img;
        if (!seenImageKeys.has(key)) {
          seenImageKeys.add(key);
          inboundImages.push(enriched);
        }
      }
      const hasInboundImages = inboundImages.length > 0;

      const selection = resolveTurnProductSelection({
        allProducts,
        activeProduct,
        conversationProductId: conv.productId,
        customerMemory,
        latestCustomerMessages,
        history: historyBeforeTurn,
      });
      const resolvedProduct = selection.resolvedProduct;

      if (
        selection.switchedFromProductId ||
        resolvedProduct.id !== conv.productId ||
        selection.productConfirmed !== Boolean(customerMemory?.productConfirmed)
      ) {
        const syncedConv = await this.deps
          .setConversationProduct({
            conversationId: conv.id,
            customerId: conv.customerId,
            productId: resolvedProduct.id,
            productName: resolvedProduct.name,
            productConfirmed: selection.productConfirmed,
          })
          .catch(() => null);
        if (syncedConv) {
          conv = syncedConv;
          customerMemory = syncedConv.customerMemory || customerMemory;
        }
        const lastCustomerMsForMedia = conv.lastCustomerMessageAt
          ? new Date(conv.lastCustomerMessageAt).getTime()
          : Date.now();
        const within24hForMedia =
          Number.isFinite(lastCustomerMsForMedia) &&
          Date.now() - lastCustomerMsForMedia <= 24 * 60 * 60 * 1000;
        const refreshedMedia = await this.deps.getEligibleMediaForTurn({
          productId: resolvedProduct.id,
          customerId: conv.customerId,
          conversationId: conv.id,
          aiActive: conv.aiActive,
          optOut: conv.optOut,
          within24hWindow: within24hForMedia,
        });
        eligibleMedia = refreshedMedia.eligibleMedia;
        guaranteeResendMedia = refreshedMedia.guaranteeResendMedia;
        portadaResendMedia = refreshedMedia.portadaResendMedia;
        linkButtonMedia = refreshedMedia.linkButtonMedia;
        maxMediaForTurn = refreshedMedia.maxMediaForTurn;
      }

      const productPrices = allPrices.filter((pp) => pp.productId === resolvedProduct.id);
      const otherProducts = allProducts.filter((p) => p.id !== resolvedProduct.id);
      const dbReadMs = Math.round(performance.now() - dbReadStartedAt);

      // Step 1: First-time customer -> send welcome_message WITHOUT calling Gemini
      // Nunca reenviar bienvenida si ya tiene historial, memoria, fue reactivada o envió una imagen para analizar.
      if (
        historyBeforeTurn.length === 0 &&
        !conv.welcomeSent &&
        !customerMemory?.welcomeSent &&
        !isReactivatedConversation &&
        !hasInboundImages
      ) {
        const welcomeText = settings.welcomeMessage;
        const waStart = performance.now();
        const sendRes = await this.provider.sendTextMessage(phone, welcomeText);
        const whatsappSendMs = Math.round(performance.now() - waStart);

        this.deps.recordResponseTiming({
          source: 'whatsapp',
          taskType: 'welcome_message',
          conversationId: conv.id,
          customerLabel: conv.customerName || phone,
          modelUsed: 'sin_ia',
          debounceMs,
          dbReadMs,
          geminiMs: 0,
          validatorMs: 0,
          retryWaitMs: 0,
          whatsappSendMs,
          totalMs: debounceMs + dbReadMs + whatsappSendMs,
          regenerated: false,
          retriesCount: 0,
          ok: sendRes.sent,
        });

        if (sendRes.sent) {
          const explicitCountryOnWelcome =
            extractExplicitCountryFromMessages(latestCustomerMessages) || undefined;
          const extractedNameOnWelcome =
            extractCustomerNameFromMessages(latestCustomerMessages) || undefined;
          const extractedCityOnWelcome =
            extractCustomerCityFromMessages(latestCustomerMessages) || undefined;
          await Promise.all([
            this.deps.saveMessageAndTouchConversation({
              conversationId: conv.id,
              customerId: conv.customerId,
              direction: 'saliente',
              body: welcomeText,
              waMessageId: sendRes.messageId,
              sender: 'ia',
              status: 'welcome_message',
              commercialStatus: 'en_conversacion',
              productId: resolvedProduct.id,
              productConfirmed: selection.productConfirmed,
              extractedCustomerName: extractedNameOnWelcome,
              extractedCustomerCity: extractedCityOnWelcome,
              extractedCustomerCountry: explicitCountryOnWelcome,
            }),
            this.deps.scheduleIntroInfoTask({
              customerId: conv.customerId,
              conversationId: conv.id,
              delayMinutes: settings.introDelayMinutes,
              isSimulator: false,
            }),
            conv.commercialStatus !== 'compra_confirmada' &&
            conv.commercialStatus !== 'no_interesado'
              ? this.deps.scheduleFollowupTasksForCustomer({
                  customerId: conv.customerId,
                  conversationId: conv.id,
                  lastCustomerMessageAtIso: conv.lastCustomerMessageAt,
                  settings,
                  isSimulator: false,
                })
              : Promise.resolve([]),
          ]);
        } else {
          await this.deps.markConversationHumanAttention({
            conversationId: conv.id,
            customerId: conv.customerId,
            commercialStatus: 'seguimiento_pendiente',
            needsHuman: true,
            humanReason:
              sendRes.error || 'No se pudo enviar el mensaje de bienvenida por WhatsApp.',
          });
        }
        return;
      }

      const introInfoAlreadySent =
        recentMessages.some((m) => m.status === 'intro_info') ||
        Boolean(customerMemory?.introInfoSent);
      const lastCustomerMs = conv.lastCustomerMessageAt
        ? new Date(conv.lastCustomerMessageAt).getTime()
        : Date.now();
      const within24hWindow =
        Number.isFinite(lastCustomerMs) && Date.now() - lastCustomerMs <= 24 * 60 * 60 * 1000;

      const aiResult = await this.deps.generateValidatedSalesReply({
        product: resolvedProduct,
        productPrices,
        availableProducts: activeCatalog.map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          isActive: p.isActive,
        })),
        needsProductClarification: selection.needsClarification,
        switchedFromProductName: selection.switchedFromProductName || undefined,
        otherProducts,
        history: historyBeforeTurn,
        customerName: conv.customerName || entry.customerName,
        customerCity: conv.customerCity,
        customerCountry: conv.customerCountry,
        sellerName: settings.sellerName,
        styleGuide: settings.styleGuide,
        currentStatus: conv.commercialStatus,
        linkAlreadySent: conv.linkSent,
        introInfoAlreadySent,
        customerMemory,
        lifecycleState: conv.lifecycleState,
        isReactivatedConversation,
        timeSinceLastCustomerMessageHours,
        priceFlow: conv.priceFlow,
        availableMedia: eligibleMedia,
        guaranteeResendMedia,
        portadaResendMedia,
        linkButtonMedia,
        maxMediaForTurn,
        latestCustomerMessages,
        ...(hasInboundImages ? { inboundImages } : {}),
        primaryModel: settings.primaryGeminiModel,
        fallbackModel: settings.fallbackGeminiModel,
        maxAttemptsPerModel: settings.maxAttemptsPerModel,
      });

      const geminiMs = aiResult.timings?.geminiMs ?? 0;
      const validatorMs = aiResult.timings?.validatorMs ?? 0;
      const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
      const retriesCount = aiResult.timings?.retriesCount ?? 0;

      const pendingInboundIds = Array.from(
        new Set([
          ...pendingTurn.pendingMessages.map((m) => m.id).filter(Boolean),
          ...entry.savedMessageIds.filter(Boolean),
        ]),
      );
      const pendingQueueItems = pendingTurn.pendingMessages.map((m) => ({
        id: m.id,
        body: m.body,
        createdAt: m.createdAt || new Date().toISOString(),
      }));

      if (aiResult.aiUnavailable) {
        // Silencioso para el cliente: jamás enviamos mensajes de error ni avisos de espera.
        // Guardamos la recuperación en cola persistente con reintentos progresivos y alerta en panel admin.
        await this.deps.enqueueSilentRecoveryForAiFailure({
          conv,
          source: 'whatsapp',
          aiResult,
          pendingMessagePreview: latestCustomerMessages.join(' | '),
          inboundMessageIds: pendingInboundIds,
          pendingMessages: pendingQueueItems,
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          maxAttemptsPerModel: settings.maxAttemptsPerModel,
          maxRecoveryCycles: settings.maxRecoveryCycles,
        });

        this.deps.recordResponseTiming({
          source: 'whatsapp',
          taskType: 'normal',
          conversationId: conv.id,
          customerLabel: conv.customerName || phone,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
          debounceMs,
          dbReadMs,
          geminiMs,
          validatorMs,
          retryWaitMs,
          whatsappSendMs: 0,
          totalMs: debounceMs + dbReadMs + geminiMs + validatorMs + retryWaitMs,
          regenerated: aiResult.regenerated,
          retriesCount,
          ok: false,
        });

        return;
      }

      if (aiResult.inboundImageAnalysis && pendingInboundIds.length > 0) {
        await this.deps
          .updateMessageInboundImageAnalysis({
            messageIds: pendingInboundIds,
            analysis: aiResult.inboundImageAnalysis,
          })
          .catch(() => undefined);
      }

      if (aiResult.escalatedToHuman || !aiResult.replyText) {
        this.deps.recordResponseTiming({
          source: 'whatsapp',
          taskType: 'normal',
          conversationId: conv.id,
          customerLabel: conv.customerName || phone,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
          debounceMs,
          dbReadMs,
          geminiMs,
          validatorMs,
          retryWaitMs,
          whatsappSendMs: 0,
          totalMs: debounceMs + dbReadMs + geminiMs + validatorMs + retryWaitMs,
          regenerated: aiResult.regenerated,
          retriesCount,
          ok: false,
        });

        await this.deps.markConversationHumanAttention({
          conversationId: conv.id,
          customerId: conv.customerId,
          commercialStatus: conv.commercialStatus,
          needsHuman: true,
          humanReason:
            aiResult.validatorReasons.join(' ') ||
            'El validador bloqueó la respuesta automática para revisión humana.',
        });
        return;
      }

      const dispatchOutcome = await this.deps.dispatchAndPersistWhatsAppReply({
        provider: this.provider,
        conv,
        aiResult,
        settings,
        within24hWindow,
        maxMediaForTurn,
        lastCustomerMessageAtIso: conv.lastCustomerMessageAt,
        debounceMs,
        dbReadMs,
        productId: resolvedProduct.id,
        productConfirmed: selection.productConfirmed,
        existingMessages: recentMessages,
      });

      if (dispatchOutcome.sent) {
        await this.deps.markRecoverySuccessForConversation({
          conversationId: conv.id,
          modelUsed: aiResult.modelUsed,
          attemptedModels: aiResult.attemptedModels,
          incrementDeliveryAttempt: true,
        });
        await this.deps.logTransientRecoveredTurnIfNeeded({
          conv,
          source: 'whatsapp',
          aiResult,
          pendingMessagePreview: latestCustomerMessages.join(' | '),
          inboundMessageIds: pendingInboundIds,
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          maxAttemptsPerModel: settings.maxAttemptsPerModel,
          maxRecoveryCycles: settings.maxRecoveryCycles,
        });
      }
    } catch (err) {
      console.error('Error en flushDebouncedTurn:', err instanceof Error ? err.message : String(err));
    }
    });
  }
}


