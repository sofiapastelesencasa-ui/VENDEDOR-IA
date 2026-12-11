import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import type {
  CommercialStatus,
  InboundImageAttachment,
  MediaPurpose,
  PriceFlowSetting,
  ProductSheet,
} from './shared/types.ts';
import { COMMERCIAL_STATUS_LIST, MEDIA_PURPOSE_LIST } from './shared/types.ts';
import { extractExplicitCountryFromMessages } from './shared/countries.ts';
import { requireFirebaseAuth } from './server/auth/verifyToken.ts';
import { buildIntegrationStatus } from './server/config/env.ts';
import {
  computeTimeSinceLastInboundHours,
  extractCustomerCityFromMessages,
  extractCustomerNameFromMessages,
} from './server/ai/customerMemory.ts';
import {
  buildResponseTimingAttemptMeta,
  extractPendingInboundTurn,
  isConversationProcessing,
  runIdempotentRequest,
  runWithConversationLock,
  sanitizeErrorMessage,
} from './server/ai/geminiRecovery.ts';
import { defaultRecoveryStore } from './server/ai/recoveryStore.ts';
import { resolveTurnProductSelection } from './server/ai/productResolver.ts';
import { generateValidatedSalesReply } from './server/ai/salesEngine.ts';
import {
  buildSimulatorRecoveryStatus,
  enqueueSilentRecoveryForAiFailure,
  logTransientRecoveredTurnIfNeeded,
  processDueAiRecoveryJobs,
  reconcileOrphanedSimulatorInboundOnBoot,
  triggerAdminRecoveryNow,
} from './server/ai/silentRecoveryCoordinator.ts';
import { persistSimulatorAiReply } from './server/ai/simulatorReplyPersistence.ts';
import {
  activateProductSheet,
  advanceSimulatorFollowupToNow,
  advanceSimulatorIntroTaskToNow,
  cancelAllPendingTasksForCustomer,
  cancelPendingFollowupTasksForCustomer,
  closeConversationTemporarily,
  createProductSheet,
  DatabasePendingConfigError,
  deleteProductMedia,
  deleteProductPrice,
  getActiveProductAndSettings,
  getBootstrapData,
  getConversationById,
  getEligibleMediaForTurn,
  getMultiProductRuntimeCatalog,
  getOrCreateSimulatorConversation,
  getRecentMessages,
  markConversationHumanAttention,
  needsConversationsPriceFlowColumnSql,
  reactivateConversationIfInactive,
  recordResponseTiming,
  reorderProductMedia,
  resetSimulatorConversation,
  saveMessageAndTouchConversation,
  saveProductPrice,
  scheduleFollowupTasksForCustomer,
  scheduleIntroInfoTask,
  setConversationProduct,
  toggleConversationAI,
  updateConversationStatus,
  updateMessageInboundImageAnalysis,
  updatePlatformSettings,
  updateProductMedia,
  updateProductSheet,
  updateSimulatorCustomerCountry,
  uploadInboundCustomerImage,
  uploadProductMedia,
} from './server/db/repository.ts';
import { verifySupabaseConnection } from './server/db/supabaseClient.ts';
import {
  processDueScheduledTasks,
  processSingleScheduledTask,
  startScheduledTasksWorker,
} from './server/tasks/scheduler.ts';
import { MetaWhatsAppProvider } from './server/whatsapp/metaProvider.ts';
import { dispatchAndPersistWhatsAppReply } from './server/whatsapp/replyDispatcher.ts';
import { WhatsAppWebhookCoordinator } from './server/whatsapp/webhookHandler.ts';

function handleRouteError(res: express.Response, err: unknown): void {
  if (err instanceof DatabasePendingConfigError) {
    res.status(503).json({
      error: err.message,
      pendingConfig: true,
    });
    return;
  }
  const rawMsg = err instanceof Error ? err.message : 'Error interno del servidor.';
  const sanitized = sanitizeErrorMessage(rawMsg) || 'Error interno del servidor.';
  console.error('[ServerRouteError]', sanitized);
  res.status(500).json({ error: sanitized });
}

function toStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === 'string') {
    return val
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(String(val).replace(',', '.').trim());
  return Number.isFinite(n) ? n : null;
}

async function bootstrap() {
  const app = express();
  app.set('trust proxy', 1);

  const whatsappProvider = new MetaWhatsAppProvider();
  const webhookCoordinator = new WhatsAppWebhookCoordinator(whatsappProvider);

  app.use(
    express.json({
      limit: '10mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // Meta WhatsApp Webhook endpoints (24/7 autonomous, no browser required)
  app.get('/webhook/whatsapp', webhookCoordinator.handleVerify);
  app.post('/webhook/whatsapp', webhookCoordinator.handleIncoming);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Protected admin session verification
  app.get('/api/auth/session', requireFirebaseAuth, (req, res) => {
    const user = (req as express.Request & { user?: { email?: string; name?: string } }).user;
    res.json({
      authorized: true,
      email: user?.email || '',
      name: user?.name || '',
    });
  });

  // Protected Integrations status + live Supabase connectivity test (no secrets exposed)
  app.get('/api/integrations/status', requireFirebaseAuth, async (req, res) => {
    const host = req.get('x-forwarded-host') || req.get('host') || '';
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const origin = host ? `${proto}://${host}` : undefined;
    const supabaseCheck = await verifySupabaseConnection();
    res.json({
      ...buildIntegrationStatus(origin, supabaseCheck),
      supabaseNeedsPriceFlowSql: needsConversationsPriceFlowColumnSql(),
    });
  });

  // Bootstrap all workspace data from Supabase PostgreSQL
  app.get('/api/bootstrap', requireFirebaseAuth, async (_req, res) => {
    try {
      const data = await getBootstrapData();
      res.json(data);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Products CRUD
  app.post('/api/products', requireFirebaseAuth, async (req, res) => {
    const body = req.body as Partial<ProductSheet>;
    if (!body?.name?.trim()) {
      res.status(400).json({ error: 'El nombre del producto es obligatorio.' });
      return;
    }
    try {
      const created = await createProductSheet({
        name: body.name,
        isActive: Boolean(body.isActive),
        description: body.description || '',
        price: toNullableNumber(body.price),
        previousPrice: toNullableNumber(body.previousPrice),
        currency: body.currency || '',
        benefits: toStringArray(body.benefits),
        features: toStringArray(body.features),
        courseContent: body.courseContent || '',
        modules: toStringArray(body.modules),
        bonuses: toStringArray(body.bonuses),
        guarantee: body.guarantee || '',
        targetAudience: body.targetAudience || '',
        faq: toStringArray(body.faq),
        objections: toStringArray(body.objections),
        testimonials: toStringArray(body.testimonials),
        activePromotions: body.activePromotions || '',
        affiliateLink: body.affiliateLink || '',
        extraInfo: body.extraInfo || '',
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.put('/api/products/:id', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    const body = req.body as Partial<ProductSheet>;
    if (!id || !body?.name?.trim()) {
      res.status(400).json({ error: 'ID y nombre del producto son obligatorios.' });
      return;
    }
    try {
      const updated = await updateProductSheet(id, {
        name: body.name,
        isActive: Boolean(body.isActive),
        description: body.description || '',
        price: toNullableNumber(body.price),
        previousPrice: toNullableNumber(body.previousPrice),
        currency: body.currency || '',
        benefits: toStringArray(body.benefits),
        features: toStringArray(body.features),
        courseContent: body.courseContent || '',
        modules: toStringArray(body.modules),
        bonuses: toStringArray(body.bonuses),
        guarantee: body.guarantee || '',
        targetAudience: body.targetAudience || '',
        faq: toStringArray(body.faq),
        objections: toStringArray(body.objections),
        testimonials: toStringArray(body.testimonials),
        activePromotions: body.activePromotions || '',
        affiliateLink: body.affiliateLink || '',
        extraInfo: body.extraInfo || '',
      });
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/products/:id/activate', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: 'ID de producto requerido.' });
      return;
    }
    const body = (req.body || {}) as { exclusive?: boolean };
    try {
      await activateProductSheet(id, { exclusive: Boolean(body.exclusive) });
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Product Prices CRUD (product_prices)
  app.post('/api/products/:id/prices', requireFirebaseAuth, async (req, res) => {
    const productId = req.params.id;
    const body = (req.body || {}) as {
      id?: string;
      countryCode?: string;
      countryName?: string;
      currency?: string;
      amount?: number | string | null;
      displayText?: string;
      verifiedAt?: string;
    };

    if (!productId || !body.countryCode?.trim() || !body.countryName?.trim() || !body.currency?.trim() || !body.displayText?.trim()) {
      res.status(400).json({
        error: 'Código de país, nombre del país, moneda y texto mostrado (display_text) son obligatorios.',
      });
      return;
    }

    try {
      const saved = await saveProductPrice({
        id: body.id,
        productId,
        countryCode: body.countryCode,
        countryName: body.countryName,
        currency: body.currency,
        amount: toNullableNumber(body.amount),
        displayText: body.displayText,
        verifiedAt: body.verifiedAt,
      });
      res.status(201).json(saved);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.put('/api/products/:id/prices/:priceId', requireFirebaseAuth, async (req, res) => {
    const productId = req.params.id;
    const priceId = req.params.priceId;
    const body = (req.body || {}) as {
      countryCode?: string;
      countryName?: string;
      currency?: string;
      amount?: number | string | null;
      displayText?: string;
      verifiedAt?: string;
    };

    if (!productId || !priceId || !body.countryCode?.trim() || !body.countryName?.trim() || !body.currency?.trim() || !body.displayText?.trim()) {
      res.status(400).json({
        error: 'ID, país, moneda y texto mostrado (display_text) son obligatorios.',
      });
      return;
    }

    try {
      const saved = await saveProductPrice({
        id: priceId,
        productId,
        countryCode: body.countryCode,
        countryName: body.countryName,
        currency: body.currency,
        amount: toNullableNumber(body.amount),
        displayText: body.displayText,
        verifiedAt: body.verifiedAt,
      });
      res.json(saved);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.delete('/api/products/:id/prices/:priceId', requireFirebaseAuth, async (req, res) => {
    const productId = req.params.id;
    const priceId = req.params.priceId;
    const countryCode = typeof req.query.countryCode === 'string' ? req.query.countryCode : undefined;
    if (!productId || !priceId) {
      res.status(400).json({ error: 'ID de producto y precio requeridos.' });
      return;
    }
    try {
      await deleteProductPrice({
        id: priceId,
        productId,
        countryCode: countryCode || (priceId.includes(':') ? priceId.split(':')[1] : undefined),
      });
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Product Media CRUD + Supabase Storage upload
  app.post('/api/products/:id/media', requireFirebaseAuth, async (req, res) => {
    const productId = req.params.id;
    const body = (req.body || {}) as {
      fileName?: string;
      mimeType?: string;
      base64Data?: string;
      purpose?: MediaPurpose;
      title?: string;
      caption?: string;
      whenToSend?: string;
      isActive?: boolean;
      sortOrder?: number;
    };

    if (!productId || !body.base64Data || !body.mimeType) {
      res.status(400).json({ error: 'Faltan los datos del archivo de imagen.' });
      return;
    }
    if (!body.title || !body.title.trim()) {
      res.status(400).json({ error: 'El título de la imagen es obligatorio.' });
      return;
    }
    if (!body.purpose || !(MEDIA_PURPOSE_LIST as string[]).includes(body.purpose)) {
      res.status(400).json({ error: 'Propósito de imagen inválido.' });
      return;
    }

    try {
      const created = await uploadProductMedia({
        productId,
        fileName: body.fileName || 'imagen.jpg',
        mimeType: body.mimeType,
        base64Data: body.base64Data,
        purpose: body.purpose,
        title: body.title,
        caption: body.caption || '',
        whenToSend: body.whenToSend || '',
        isActive: body.isActive ?? true,
        sortOrder: body.sortOrder,
      });
      res.status(201).json(created);
    } catch (err) {
      if (
        err instanceof Error &&
        /máximo permitido|Formato inválido|vacío/i.test(err.message)
      ) {
        res.status(400).json({ error: err.message });
        return;
      }
      handleRouteError(res, err);
    }
  });

  app.post('/api/products/:id/media/reorder', requireFirebaseAuth, async (req, res) => {
    const productId = req.params.id;
    const { orderedIds } = (req.body || {}) as { orderedIds?: string[] };
    if (!productId || !Array.isArray(orderedIds)) {
      res.status(400).json({ error: 'Se requiere orderedIds (arreglo de IDs).' });
      return;
    }
    try {
      const list = await reorderProductMedia(productId, orderedIds);
      res.json({ media: list });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.patch('/api/media/:mediaId', requireFirebaseAuth, async (req, res) => {
    const mediaId = req.params.mediaId;
    const body = (req.body || {}) as {
      purpose?: MediaPurpose;
      title?: string;
      caption?: string;
      whenToSend?: string;
      isActive?: boolean;
      sortOrder?: number;
    };

    if (!mediaId) {
      res.status(400).json({ error: 'ID de imagen requerido.' });
      return;
    }
    if (body.purpose && !(MEDIA_PURPOSE_LIST as string[]).includes(body.purpose)) {
      res.status(400).json({ error: 'Propósito de imagen inválido.' });
      return;
    }

    try {
      const updated = await updateProductMedia(mediaId, body);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.delete('/api/media/:mediaId', requireFirebaseAuth, async (req, res) => {
    const mediaId = req.params.mediaId;
    if (!mediaId) {
      res.status(400).json({ error: 'ID de imagen requerido.' });
      return;
    }
    try {
      await deleteProductMedia(mediaId);
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Conversations management
  app.patch('/api/conversations/:id/ai', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    const { aiActive } = (req.body || {}) as { aiActive?: boolean };
    if (typeof aiActive !== 'boolean') {
      res.status(400).json({ error: 'Se requiere aiActive (booleano).' });
      return;
    }
    try {
      const updated = await toggleConversationAI(id, aiActive);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.patch('/api/conversations/:id/status', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    const { commercialStatus, needsHuman } = (req.body || {}) as {
      commercialStatus?: CommercialStatus;
      needsHuman?: boolean;
    };

    if (commercialStatus && !(COMMERCIAL_STATUS_LIST as string[]).includes(commercialStatus)) {
      res.status(400).json({ error: 'Estado comercial inválido.' });
      return;
    }

    try {
      const updated = await updateConversationStatus({
        conversationId: id,
        commercialStatus,
        needsHuman,
      });
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/conversations/:id/manual', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    const { text } = (req.body || {}) as { text?: string };
    if (!text || !text.trim()) {
      res.status(400).json({ error: 'El texto del mensaje es obligatorio.' });
      return;
    }

    try {
      const conv = await getConversationById(id);
      if (!conv) {
        res.status(404).json({ error: 'Conversación no encontrada.' });
        return;
      }

      const sendResult = await whatsappProvider.sendTextMessage(conv.phone, text.trim());
      if (!sendResult.sent) {
        res.status(sendResult.pendingConfig ? 503 : 502).json(sendResult);
        return;
      }

      const savedMsg = await saveMessageAndTouchConversation({
        conversationId: conv.id,
        customerId: conv.customerId,
        direction: 'saliente',
        body: text.trim(),
        waMessageId: sendResult.messageId,
        sender: 'humano',
        status: 'sent',
        commercialStatus: conv.commercialStatus,
        needsHuman: false,
        humanReason: '',
      });

      await Promise.all([
        cancelAllPendingTasksForCustomer(conv.customerId),
        defaultRecoveryStore.cancelRecoveryForConversation({
          conversationId: conv.id,
          resolution: 'resolved',
        }),
      ]);

      res.json({ sent: true, message: savedMsg });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/conversations/:id/followups/cancel', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    try {
      const conv = await getConversationById(id);
      if (!conv) {
        res.status(404).json({ error: 'Conversación no encontrada.' });
        return;
      }
      const cancelled = await cancelPendingFollowupTasksForCustomer(
        conv.customerId,
        conv.isSimulator ? conv.id : undefined,
      );
      res.json({ ok: true, cancelled });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/conversations/:id/close', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    try {
      const updated = await closeConversationTemporarily(id);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/conversations/:id/reactivate', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    try {
      const existing = await getConversationById(id);
      if (!existing) {
        res.status(404).json({ error: 'Conversación no encontrada.' });
        return;
      }
      await reactivateConversationIfInactive(existing.id, existing.customerId, {
        throwOnError: true,
      });
      const updated = await getConversationById(id);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/conversations/:id/product', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    const body = (req.body || {}) as { productId?: string; productConfirmed?: boolean };
    if (!id || !body.productId?.trim()) {
      res.status(400).json({ error: 'ID de conversación y productId son obligatorios.' });
      return;
    }
    try {
      const [conv, catalog] = await Promise.all([
        getConversationById(id),
        getMultiProductRuntimeCatalog(),
      ]);
      if (!conv) {
        res.status(404).json({ error: 'Conversación no encontrada.' });
        return;
      }
      const targetProduct = catalog.allProducts.find((p) => p.id === body.productId);
      if (!targetProduct) {
        res.status(404).json({ error: 'Producto no encontrado.' });
        return;
      }
      const updated = await setConversationProduct({
        conversationId: conv.id,
        customerId: conv.customerId,
        productId: targetProduct.id,
        productName: targetProduct.name,
        productConfirmed: body.productConfirmed ?? true,
      });
      res.json({ conversation: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Recover unanswered inbound customer message in a real WhatsApp conversation.
  // Strictly separates AI generation from WhatsApp dispatch so retries never duplicate WhatsApp sends.
  app.post('/api/conversations/:id/retry-ai', requireFirebaseAuth, async (req, res) => {
    const id = req.params.id;
    try {
      const convSnapshot = await getConversationById(id);
      if (!convSnapshot) {
        res.status(404).json({ error: 'Conversación no encontrada.' });
        return;
      }

      const payload = await runWithConversationLock(convSnapshot.id, async () => {
        const dbReadStartedAt = performance.now();
        const [{ activeProduct, allProducts, activeCatalog, allPrices, settings }, convRaw, recentMessages] =
          await Promise.all([
            getMultiProductRuntimeCatalog(),
            getConversationById(convSnapshot.id),
            getRecentMessages(convSnapshot.id, 15),
          ]);

        let conv = convRaw;
        if (!conv) {
          return { status: 404 as const, body: { error: 'Conversación no encontrada.' } };
        }
        if (conv.optOut) {
          return {
            status: 409 as const,
            body: { error: 'La conversación tiene opt_out activo y no puede responderse.' },
          };
        }

        const lockedConvId = conv.id;
        const pendingTurn = extractPendingInboundTurn(recentMessages);
        const pendingInboundIds = pendingTurn.pendingMessages.map((m) => m.id).filter(Boolean);
        const alreadyCompletedByInboundId =
          pendingInboundIds.length > 0 &&
          (
            await Promise.all(
              pendingInboundIds.map((msgId) =>
                defaultRecoveryStore.hasCompletedJobForInboundId(lockedConvId, msgId),
              ),
            )
          ).every(Boolean);

        if (!pendingTurn.hasPendingInbound || alreadyCompletedByInboundId) {
          return {
            status: 200 as const,
            body: {
              ok: true,
              alreadyAnswered: true,
              aiResult: null,
              savedReply: pendingTurn.latestAnsweredReply || null,
            },
          };
        }

        const pendingQueueItems = pendingTurn.pendingMessages.map((m) => ({
          id: m.id,
          body: m.body,
          createdAt: m.createdAt || new Date().toISOString(),
        }));
        const latestCustomerMessages = pendingTurn.pendingMessages.map((m) => m.body);
        const selection = resolveTurnProductSelection({
          allProducts,
          activeProduct,
          conversationProductId: conv.productId,
          customerMemory: conv.customerMemory,
          latestCustomerMessages,
          history: pendingTurn.historyBefore,
        });
        const resolvedProduct = selection.resolvedProduct;

        if (
          selection.switchedFromProductId ||
          resolvedProduct.id !== conv.productId ||
          selection.productConfirmed !== Boolean(conv.customerMemory?.productConfirmed)
        ) {
          const synced = await setConversationProduct({
            conversationId: conv.id,
            customerId: conv.customerId,
            productId: resolvedProduct.id,
            productName: resolvedProduct.name,
            productConfirmed: selection.productConfirmed,
          }).catch(() => null);
          if (synced) conv = synced;
        }

        const productPrices = allPrices.filter((pp) => pp.productId === resolvedProduct.id);
        const otherProducts = allProducts.filter((p) => p.id !== resolvedProduct.id);

        const lastInbound = pendingTurn.pendingMessages[pendingTurn.pendingMessages.length - 1];
        const lastCustomerMs = conv.lastCustomerMessageAt
          ? new Date(conv.lastCustomerMessageAt).getTime()
          : Date.now();
        const within24hWindow =
          Number.isFinite(lastCustomerMs) && Date.now() - lastCustomerMs <= 24 * 60 * 60 * 1000;

        const mediaEligibility = await getEligibleMediaForTurn({
          productId: resolvedProduct.id,
          customerId: conv.customerId,
          conversationId: conv.id,
          aiActive: conv.aiActive,
          optOut: conv.optOut,
          within24hWindow,
        });
        const dbReadMs = Math.round(performance.now() - dbReadStartedAt);
        const introInfoAlreadySent =
          recentMessages.some((m) => m.status === 'intro_info') ||
          Boolean(conv.customerMemory?.introInfoSent);
        const timeSinceLastCustomerMessageHours = computeTimeSinceLastInboundHours(recentMessages);
        const inboundImages = pendingTurn.pendingMessages
          .map((m) => m.inboundImage)
          .filter((img): img is InboundImageAttachment =>
            Boolean(img && (img.imageUrl || img.base64Data || img.downloadError)),
          );

        // Step 1: Generate AI reply first (NO WhatsApp call yet)
        const aiResult = await generateValidatedSalesReply({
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
          history: pendingTurn.historyBefore,
          customerName: conv.customerName,
          customerCity: conv.customerCity,
          customerCountry: conv.customerCountry,
          sellerName: settings.sellerName,
          styleGuide: settings.styleGuide,
          currentStatus: conv.commercialStatus,
          linkAlreadySent: conv.linkSent,
          introInfoAlreadySent,
          customerMemory: conv.customerMemory,
          lifecycleState: conv.lifecycleState,
          timeSinceLastCustomerMessageHours,
          priceFlow: conv.priceFlow,
          availableMedia: mediaEligibility.eligibleMedia,
          guaranteeResendMedia: mediaEligibility.guaranteeResendMedia,
          portadaResendMedia: mediaEligibility.portadaResendMedia,
          linkButtonMedia: mediaEligibility.linkButtonMedia,
          maxMediaForTurn: mediaEligibility.maxMediaForTurn,
          latestCustomerMessages,
          ...(inboundImages.length > 0 ? { inboundImages } : {}),
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          maxAttemptsPerModel: settings.maxAttemptsPerModel,
        });

        const geminiMs = aiResult.timings?.geminiMs ?? 0;
        const validatorMs = aiResult.timings?.validatorMs ?? 0;
        const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
        const retriesCount = aiResult.timings?.retriesCount ?? 0;

        if (aiResult.aiUnavailable) {
          await enqueueSilentRecoveryForAiFailure({
            conv,
            source: conv.isSimulator ? 'simulator' : 'whatsapp',
            aiResult,
            pendingMessagePreview: pendingTurn.pendingMessages.map((m) => m.body).join(' | '),
            inboundMessageIds: pendingInboundIds,
            pendingMessages: pendingQueueItems,
            primaryModel: settings.primaryGeminiModel,
            fallbackModel: settings.fallbackGeminiModel,
            maxAttemptsPerModel: settings.maxAttemptsPerModel,
            maxRecoveryCycles: settings.maxRecoveryCycles,
          });

          recordResponseTiming({
            source: conv.isSimulator ? 'simulator' : 'whatsapp',
            taskType: 'normal',
            conversationId: conv.id,
            customerLabel: conv.customerName || conv.phone,
            modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
            ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
            debounceMs: 0,
            dbReadMs,
            geminiMs,
            validatorMs,
            retryWaitMs,
            whatsappSendMs: 0,
            totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
            regenerated: aiResult.regenerated,
            retriesCount,
            ok: false,
          });
          return {
            status: 200 as const,
            body: {
              ok: false,
              alreadyAnswered: false,
              aiResult,
              savedReply: null,
            },
          };
        }

        if (aiResult.inboundImageAnalysis && pendingInboundIds.length > 0) {
          await updateMessageInboundImageAnalysis({
            messageIds: pendingInboundIds,
            analysis: aiResult.inboundImageAnalysis,
          }).catch(() => undefined);
        }

        if (aiResult.escalatedToHuman || !aiResult.replyText) {
          await markConversationHumanAttention({
            conversationId: conv.id,
            customerId: conv.customerId,
            commercialStatus: conv.commercialStatus,
            needsHuman: true,
            humanReason:
              aiResult.validatorReasons.join(' ') || 'Respuesta bloqueada por el validador.',
          });
          return {
            status: 200 as const,
            body: {
              ok: false,
              alreadyAnswered: false,
              aiResult,
              savedReply: null,
            },
          };
        }

        // Step 2: AI succeeded -> dispatch via WhatsApp (only if real WhatsApp conversation)
        if (conv.isSimulator) {
          return {
            status: 400 as const,
            body: { error: 'Usa /api/simulator/retry para conversaciones del simulador.' },
          };
        }

        const dispatchOutcome = await dispatchAndPersistWhatsAppReply({
          provider: whatsappProvider,
          conv,
          aiResult,
          settings,
          within24hWindow,
          maxMediaForTurn: mediaEligibility.maxMediaForTurn,
          lastCustomerMessageAtIso: lastInbound?.createdAt || conv.lastCustomerMessageAt,
          debounceMs: 0,
          dbReadMs,
          productId: resolvedProduct.id,
          productConfirmed: selection.productConfirmed,
        });

        if (!dispatchOutcome.sent) {
          return {
            status: 502 as const,
            body: {
              error: dispatchOutcome.error || 'No se pudo enviar la respuesta por WhatsApp.',
              aiResult,
            },
          };
        }

        await defaultRecoveryStore.markRecoverySuccessForConversation({
          conversationId: conv.id,
          modelUsed: aiResult.modelUsed,
          attemptedModels: aiResult.attemptedModels,
          incrementDeliveryAttempt: true,
        });
        await logTransientRecoveredTurnIfNeeded({
          conv,
          source: 'whatsapp',
          aiResult,
          pendingMessagePreview: pendingTurn.pendingMessages.map((m) => m.body).join(' | '),
          inboundMessageIds: pendingInboundIds,
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          maxAttemptsPerModel: settings.maxAttemptsPerModel,
          maxRecoveryCycles: settings.maxRecoveryCycles,
        });
        if (
          conv.needsHuman &&
          !aiResult.needsHumanReview &&
          /Recuperaci[oó]n Gemini|Error Gemini/i.test(conv.humanReason || '')
        ) {
          await updateConversationStatus({ conversationId: conv.id, needsHuman: false });
        }

        return {
          status: 200 as const,
          body: {
            ok: true,
            alreadyAnswered: false,
            aiResult,
            savedReply: dispatchOutcome.savedReply,
          },
        };
      });

      res.status(payload.status).json(payload.body);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Admin recovery actions for Gemini error alerts
  app.post('/api/recovery/:alertId/retry', requireFirebaseAuth, async (req, res) => {
    const alertId = req.params.alertId;
    try {
      const alert = await defaultRecoveryStore.getAlertById(alertId);
      if (!alert) {
        res.status(404).json({ error: 'Alerta de recuperación no encontrada.' });
        return;
      }

      if (alert.taskType !== 'normal') {
        await processDueScheduledTasks(whatsappProvider);
        const updatedAlert = await defaultRecoveryStore.getAlertById(alertId);
        res.json({
          ok: updatedAlert?.recoveryStatus === 'recovered',
          reason:
            updatedAlert?.recoveryStatus === 'recovered'
              ? 'Tarea programada ejecutada y recuperada.'
              : 'La tarea programada continúa pendiente o en reintento.',
          alert: updatedAlert,
        });
        return;
      }

      const outcome = await triggerAdminRecoveryNow(alert.conversationId, whatsappProvider);
      const updatedAlert = await defaultRecoveryStore.getAlertById(alertId);
      res.json({
        ok: outcome.recovered,
        alreadyAnswered: outcome.alreadyAnswered,
        exhausted: outcome.exhausted,
        reason: outcome.reason,
        alert: updatedAlert,
        savedReply: outcome.savedReply,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/recovery/:alertId/resolve', requireFirebaseAuth, async (req, res) => {
    const alertId = req.params.alertId;
    try {
      const updated = await defaultRecoveryStore.resolveAlertById(alertId, 'resolved');
      if (!updated) {
        res.status(404).json({ error: 'Alerta de recuperación no encontrada.' });
        return;
      }
      const conv = await getConversationById(updated.conversationId);
      if (
        conv?.needsHuman &&
        /Recuperaci[oó]n Gemini|Error Gemini/i.test(conv.humanReason || '')
      ) {
        await updateConversationStatus({ conversationId: conv.id, needsHuman: false });
      }
      res.json({ ok: true, alert: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Platform settings
  app.patch('/api/settings', requireFirebaseAuth, async (req, res) => {
    const body = (req.body || {}) as {
      debounceSeconds?: number;
      introDelayMinutes?: number;
      followup1Hours?: number;
      followup2Hours?: number;
      followup3Hours?: number;
      followup4Hours?: number;
      maxFollowups?: number;
      quietHoursStart?: string;
      quietHoursEnd?: string;
      quietHoursTimezone?: string;
      primaryGeminiModel?: string;
      fallbackGeminiModel?: string;
      sendFallbackWaitMessage?: boolean;
      fallbackWaitMessage?: string;
      welcomeMessage?: string;
      sellerName?: string;
      styleGuide?: string;
      priceFlow?: PriceFlowSetting;
      maxAttemptsPerModel?: number;
      maxRecoveryCycles?: number;
    };
    try {
      if (
        typeof body.primaryGeminiModel === 'string' &&
        body.primaryGeminiModel.trim() &&
        body.primaryGeminiModel.trim().replace(/^models\//i, '') !== 'gemini-3.1-flash-lite'
      ) {
        res.status(400).json({
          error:
            'Solo está permitido el modelo exclusivo gemini-3.1-flash-lite para la generación de respuestas.',
        });
        return;
      }
      if (typeof body.fallbackGeminiModel === 'string' && body.fallbackGeminiModel.trim() !== '') {
        res.status(400).json({
          error:
            'El modelo alternativo está deshabilitado: solo se utiliza gemini-3.1-flash-lite sin cambios automáticos.',
        });
        return;
      }
      const updated = await updatePlatformSettings(body);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Simulator endpoints (PostgreSQL-backed, zero WhatsApp dispatch)
  app.get('/api/simulator/status', requireFirebaseAuth, async (req, res) => {
    const inboundMessageId =
      typeof req.query.inboundMessageId === 'string'
        ? req.query.inboundMessageId.trim()
        : undefined;
    try {
      const { activeProduct, settings } = await getActiveProductAndSettings();
      const { conversation } = await getOrCreateSimulatorConversation(
        activeProduct,
        settings.priceFlow,
      );
      const [recentMessages, recoveryState] = await Promise.all([
        getRecentMessages(conversation.id, 40),
        defaultRecoveryStore.getConversationRecoveryState(conversation.id),
      ]);
      const processingNow = isConversationProcessing(conversation.id);
      const payload = buildSimulatorRecoveryStatus({
        conversationId: conversation.id,
        recentMessages,
        job: recoveryState.job,
        alert: recoveryState.alert,
        inboundMessageId: inboundMessageId || null,
        processingNow,
      });

      if (
        !processingNow &&
        payload.recoveryStatus === 'pending' &&
        recoveryState.job?.status === 'pending'
      ) {
        const nextRunMs = Date.parse(recoveryState.job.nextRunAt);
        if (!Number.isFinite(nextRunMs) || nextRunMs <= Date.now()) {
          void processDueAiRecoveryJobs(whatsappProvider).catch(() => undefined);
        }
      } else if (
        !processingNow &&
        payload.pendingInbound &&
        (!recoveryState.job ||
          (recoveryState.job.status !== 'pending' &&
            recoveryState.job.status !== 'processing' &&
            recoveryState.job.status !== 'failed'))
      ) {
        void reconcileOrphanedSimulatorInboundOnBoot(whatsappProvider).catch(() => undefined);
      }

      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/simulator/reset', requireFirebaseAuth, async (_req, res) => {
    try {
      const { activeProduct, settings } = await getActiveProductAndSettings();
      const existing = await getOrCreateSimulatorConversation(activeProduct, settings.priceFlow);
      await defaultRecoveryStore.cancelRecoveryForConversation({
        conversationId: existing.conversation.id,
        resolution: 'resolved',
      });
      const conv = await resetSimulatorConversation(activeProduct, settings.priceFlow);
      res.json({ conversation: conv });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.patch('/api/simulator/country', requireFirebaseAuth, async (req, res) => {
    const { country } = (req.body || {}) as { country?: string };
    try {
      const { activeProduct } = await getActiveProductAndSettings();
      const conv = await updateSimulatorCustomerCountry(activeProduct, country || '');
      res.json({ conversation: conv });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/simulator/message', requireFirebaseAuth, async (req, res) => {
    const { text, imageBase64, imageMimeType, fileName, clientRequestId } = (req.body || {}) as {
      text?: string;
      imageBase64?: string;
      imageMimeType?: string;
      fileName?: string;
      clientRequestId?: string;
    };
    const trimmedText = (text || '').trim();
    const trimmedBase64 = (imageBase64 || '').trim();
    const hasIncomingImage = Boolean(trimmedBase64);

    if (!trimmedText && !hasIncomingImage) {
      res.status(400).json({ error: 'Escribe un mensaje o adjunta una imagen para probar.' });
      return;
    }

    const cleanClientRequestId = (clientRequestId || '').trim();
    const inboundWaMessageId = cleanClientRequestId ? `sim_req:${cleanClientRequestId}` : undefined;

    try {
      const result = await runIdempotentRequest(
        cleanClientRequestId ? `sim_msg:${cleanClientRequestId}` : null,
        async () => {
          const { activeProduct, allProducts, activeCatalog, allPrices, settings } =
            await getMultiProductRuntimeCatalog();
          const { customer, conversation: initialConv } = await getOrCreateSimulatorConversation(
            activeProduct,
            settings.priceFlow,
          );

          return runWithConversationLock(initialConv.id, async () => {
            let conversation = initialConv;
            const dbReadStartedAt = performance.now();
            const historyRaw = await getRecentMessages(conversation.id, 12);
            const historyBefore = historyRaw.filter((m) => m.status !== 'fallback_wait_notice');

            const existingInboundIdx = inboundWaMessageId
              ? historyRaw.findIndex(
                  (m) => m.direction === 'entrante' && m.waMessageId === inboundWaMessageId,
                )
              : -1;
            const existingInboundMsg = existingInboundIdx >= 0 ? historyRaw[existingInboundIdx] : null;
            const completedForReqId = inboundWaMessageId
              ? await defaultRecoveryStore.hasCompletedJobForInboundId(
                  conversation.id,
                  inboundWaMessageId,
                )
              : false;
            const replyAfterExistingInbound =
              existingInboundIdx >= 0
                ? historyRaw
                    .slice(existingInboundIdx + 1)
                    .find(
                      (m) => m.direction === 'saliente' && m.status !== 'fallback_wait_notice',
                    )
                : undefined;

            if (existingInboundMsg && (replyAfterExistingInbound || completedForReqId)) {
              return {
                status: 200 as const,
                body: {
                  aiResult: null,
                  conversationId: conversation.id,
                  savedReply: replyAfterExistingInbound || null,
                  alreadyAnswered: true,
                },
              };
            }

            if (!existingInboundMsg && conversation.optOut) {
              await cancelAllPendingTasksForCustomer(customer.id, conversation.id);
              return {
                status: 409 as const,
                body: {
                  error:
                    'Esta conversación de prueba tiene opt_out = true. Presiona "Nueva prueba" para reiniciar.',
                },
              };
            }

            let persistedInboundImage: InboundImageAttachment | undefined;
            let runtimeUploadedImage: InboundImageAttachment | undefined;
            if (!existingInboundMsg && hasIncomingImage) {
              try {
                const uploaded = await uploadInboundCustomerImage({
                  conversationId: conversation.id,
                  fileName: fileName || 'simulador-cliente.jpg',
                  mimeType: imageMimeType || 'image/jpeg',
                  base64Data: trimmedBase64,
                });
                persistedInboundImage = {
                  imageUrl: uploaded.imageUrl,
                  mimeType: uploaded.mimeType,
                  ...(trimmedText ? { caption: trimmedText } : {}),
                };
                runtimeUploadedImage = {
                  ...persistedInboundImage,
                  base64Data: uploaded.base64Data,
                };
              } catch (uploadErr) {
                return {
                  status: 400 as const,
                  body: {
                    error:
                      uploadErr instanceof Error
                        ? uploadErr.message
                        : 'Imagen inválida. Solo se permiten JPG, PNG o WebP de hasta 5 MB.',
                  },
                };
              }
            }

            const effectiveInboundBody = trimmedText || '[Imagen enviada por el cliente]';
            const wasInactive = conversation.lifecycleState === 'inactiva';
            const savedInbound =
              existingInboundMsg ||
              (await saveMessageAndTouchConversation({
                conversationId: conversation.id,
                customerId: customer.id,
                direction: 'entrante',
                body: effectiveInboundBody,
                waMessageId: inboundWaMessageId,
                sender: 'cliente',
                ...(hasIncomingImage ? { status: 'customer_image' } : {}),
                commercialStatus: conversation.commercialStatus,
                ...(persistedInboundImage ? { inboundImage: persistedInboundImage } : {}),
              }));

            if (conversation.optOut) {
              await cancelAllPendingTasksForCustomer(customer.id, conversation.id);
              return {
                status: 409 as const,
                body: {
                  error:
                    'Esta conversación de prueba tiene opt_out = true. Presiona "Nueva prueba" para reiniciar.',
                },
              };
            }

            const introInfoAlreadySent =
              historyBefore.some((m) => m.status === 'intro_info') ||
              Boolean(conversation.customerMemory?.introInfoSent);
            const allMsgsWithLatest = existingInboundMsg ? historyRaw : [...historyRaw, savedInbound];
            const pendingTurn = extractPendingInboundTurn(allMsgsWithLatest);
            const historyForAi = pendingTurn.hasPendingInbound
              ? pendingTurn.historyBefore
              : historyBefore.map((m) => ({
                  direction: m.direction,
                  sender: m.sender,
                  body: m.body,
                  ...(m.inboundImage ? { inboundImage: m.inboundImage } : {}),
                }));
            const latestCustomerMessages = pendingTurn.hasPendingInbound
              ? pendingTurn.pendingMessages.map((m) => m.body)
              : [effectiveInboundBody];
            const pendingSourceMessages =
              pendingTurn.hasPendingInbound && pendingTurn.pendingMessages.length > 0
                ? pendingTurn.pendingMessages
                : [savedInbound];
            const inboundImages: InboundImageAttachment[] = [];
            for (const msg of pendingSourceMessages) {
              if (msg.id === savedInbound.id && runtimeUploadedImage) {
                inboundImages.push(runtimeUploadedImage);
              } else if (msg.inboundImage) {
                inboundImages.push(msg.inboundImage);
              }
            }
            const hasAnyInboundImages = inboundImages.length > 0;
            const pendingInboundIds = Array.from(
              new Set(
                [
                  ...pendingTurn.pendingMessages.map((m) => m.id),
                  savedInbound.id,
                  inboundWaMessageId || '',
                ].filter(Boolean),
              ),
            );
            const pendingQueueItems = (
              pendingTurn.hasPendingInbound && pendingTurn.pendingMessages.length > 0
                ? pendingTurn.pendingMessages
                : [savedInbound]
            ).map((m) => ({
              id: m.id,
              body: m.body,
              createdAt: m.createdAt || new Date().toISOString(),
              ...(m.id === savedInbound.id && inboundWaMessageId
                ? { requestId: inboundWaMessageId }
                : {}),
            }));

            const selection = resolveTurnProductSelection({
              allProducts,
              activeProduct,
              conversationProductId: conversation.productId,
              customerMemory: conversation.customerMemory,
              latestCustomerMessages,
              history: historyForAi,
            });
            const resolvedProduct = selection.resolvedProduct;

            if (
              selection.switchedFromProductId ||
              resolvedProduct.id !== conversation.productId ||
              selection.productConfirmed !== Boolean(conversation.customerMemory?.productConfirmed)
            ) {
              const synced = await setConversationProduct({
                conversationId: conversation.id,
                customerId: customer.id,
                productId: resolvedProduct.id,
                productName: resolvedProduct.name,
                productConfirmed: selection.productConfirmed,
              }).catch(() => null);
              if (synced) {
                conversation = synced;
              }
            }

            // First message in conversation -> send welcome_message automatically WITHOUT calling Gemini
            // (si el primer mensaje trae una imagen, analizamos la imagen directamente con Gemini multimodal)
            if (
              historyBefore.length === 0 &&
              !conversation.welcomeSent &&
              !conversation.customerMemory?.welcomeSent &&
              !wasInactive &&
              !hasAnyInboundImages
            ) {
              const dbReadMs = Math.round(performance.now() - dbReadStartedAt);
              const welcomeText = settings.welcomeMessage;
              recordResponseTiming({
                source: 'simulator',
                taskType: 'welcome_message',
                conversationId: conversation.id,
                customerLabel: 'SIMULADOR',
                modelUsed: 'sin_ia',
                debounceMs: 0,
                dbReadMs,
                geminiMs: 0,
                validatorMs: 0,
                retryWaitMs: 0,
                whatsappSendMs: 0,
                totalMs: dbReadMs,
                regenerated: false,
                retriesCount: 0,
                ok: true,
              });

              const explicitCountryOnWelcome =
                extractExplicitCountryFromMessages([effectiveInboundBody]) || undefined;
              const extractedNameOnWelcome =
                extractCustomerNameFromMessages([effectiveInboundBody]) || undefined;
              const extractedCityOnWelcome =
                extractCustomerCityFromMessages([effectiveInboundBody]) || undefined;

              const [savedReply] = await Promise.all([
                saveMessageAndTouchConversation({
                  conversationId: conversation.id,
                  customerId: customer.id,
                  direction: 'saliente',
                  body: welcomeText,
                  sender: 'ia',
                  status: 'welcome_message',
                  commercialStatus: 'en_conversacion',
                  productId: resolvedProduct.id,
                  productConfirmed: selection.productConfirmed,
                  extractedCustomerName: extractedNameOnWelcome,
                  extractedCustomerCity: extractedCityOnWelcome,
                  extractedCustomerCountry: explicitCountryOnWelcome,
                }),
                scheduleIntroInfoTask({
                  customerId: customer.id,
                  conversationId: conversation.id,
                  delayMinutes: settings.introDelayMinutes,
                  isSimulator: true,
                }),
                scheduleFollowupTasksForCustomer({
                  customerId: customer.id,
                  conversationId: conversation.id,
                  lastCustomerMessageAtIso: savedInbound.createdAt,
                  settings,
                  isSimulator: true,
                }),
              ]);

              return {
                status: 200 as const,
                body: {
                  aiResult: {
                    replyText: welcomeText,
                    suggestedStatus: 'en_conversacion',
                    optOutDetected: false,
                    linkIncluded: false,
                    needsHumanReview: false,
                    escalatedToHuman: false,
                    aiUnavailable: false,
                    isWelcomeMessage: true,
                    attemptsLog: [],
                    validatorPassed: true,
                    validatorReasons: [],
                    regenerated: false,
                    reasoning: `Primer mensaje del cliente: se envió welcome_message automáticamente sin llamar a Gemini y se programaron intro_info (${settings.introDelayMinutes} min) y seguimientos automáticos.`,
                  },
                  conversationId: conversation.id,
                  savedReply,
                },
              };
            }

            const mediaEligibility = await getEligibleMediaForTurn({
              productId: resolvedProduct.id,
              customerId: customer.id,
              conversationId: conversation.id,
              aiActive: conversation.aiActive,
              optOut: conversation.optOut,
              within24hWindow: true,
            });
            const {
              eligibleMedia,
              guaranteeResendMedia,
              portadaResendMedia,
              linkButtonMedia,
              maxMediaForTurn,
            } = mediaEligibility;
            const dbReadMs = Math.round(performance.now() - dbReadStartedAt);
            const timeSinceLastCustomerMessageHours =
              computeTimeSinceLastInboundHours(allMsgsWithLatest);
            const productPrices = allPrices.filter((pp) => pp.productId === resolvedProduct.id);
            const otherProducts = allProducts.filter((p) => p.id !== resolvedProduct.id);

            const [, aiResult] = await Promise.all([
              cancelAllPendingTasksForCustomer(customer.id, conversation.id),
              generateValidatedSalesReply({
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
                history: historyForAi,
                customerName: conversation.customerName,
                customerCity: conversation.customerCity,
                customerCountry: conversation.customerCountry,
                sellerName: settings.sellerName,
                styleGuide: settings.styleGuide,
                currentStatus: conversation.commercialStatus,
                linkAlreadySent: conversation.linkSent,
                introInfoAlreadySent,
                customerMemory: conversation.customerMemory,
                lifecycleState: wasInactive ? 'activa' : conversation.lifecycleState,
                isReactivatedConversation: wasInactive,
                timeSinceLastCustomerMessageHours,
                priceFlow: conversation.priceFlow,
                availableMedia: eligibleMedia,
                guaranteeResendMedia,
                portadaResendMedia,
                linkButtonMedia,
                maxMediaForTurn,
                latestCustomerMessages,
                ...(hasAnyInboundImages ? { inboundImages } : {}),
                primaryModel: settings.primaryGeminiModel,
                fallbackModel: settings.fallbackGeminiModel,
                maxAttemptsPerModel: settings.maxAttemptsPerModel,
              }),
            ]);

            const geminiMs = aiResult.timings?.geminiMs ?? 0;
            const validatorMs = aiResult.timings?.validatorMs ?? 0;
            const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
            const retriesCount = aiResult.timings?.retriesCount ?? 0;

            if (aiResult.aiUnavailable) {
              await enqueueSilentRecoveryForAiFailure({
                conv: conversation,
                source: 'simulator',
                aiResult,
                pendingMessagePreview: latestCustomerMessages.join(' | '),
                inboundMessageIds: pendingInboundIds,
                pendingMessages: pendingQueueItems,
                primaryModel: settings.primaryGeminiModel,
                fallbackModel: settings.fallbackGeminiModel,
                maxAttemptsPerModel: settings.maxAttemptsPerModel,
                maxRecoveryCycles: settings.maxRecoveryCycles,
              });

              recordResponseTiming({
                source: 'simulator',
                taskType: 'normal',
                conversationId: conversation.id,
                customerLabel: conversation.customerName || 'SIMULADOR',
                modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
                ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
                debounceMs: 0,
                dbReadMs,
                geminiMs,
                validatorMs,
                retryWaitMs,
                whatsappSendMs: 0,
                totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
                regenerated: aiResult.regenerated,
                retriesCount,
                ok: false,
              });

              return {
                status: 200 as const,
                body: {
                  aiResult,
                  conversationId: conversation.id,
                  savedReply: null,
                  recoveryQueued: true,
                  failedInboundMessageId: savedInbound.id,
                },
              };
            }

            if (aiResult.inboundImageAnalysis && pendingInboundIds.length > 0) {
              await updateMessageInboundImageAnalysis({
                messageIds: pendingInboundIds,
                analysis: aiResult.inboundImageAnalysis,
              }).catch(() => undefined);
            }

            if (aiResult.escalatedToHuman || !aiResult.replyText) {
              recordResponseTiming({
                source: 'simulator',
                taskType: 'normal',
                conversationId: conversation.id,
                customerLabel: conversation.customerName || 'SIMULADOR',
                modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
                ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
                debounceMs: 0,
                dbReadMs,
                geminiMs,
                validatorMs,
                retryWaitMs,
                whatsappSendMs: 0,
                totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
                regenerated: aiResult.regenerated,
                retriesCount,
                ok: false,
              });

              await markConversationHumanAttention({
                conversationId: conversation.id,
                customerId: customer.id,
                commercialStatus: conversation.commercialStatus,
                needsHuman: true,
                humanReason:
                  aiResult.validatorReasons.join(' ') || 'Respuesta bloqueada por el validador.',
              });

              return {
                status: 200 as const,
                body: {
                  aiResult,
                  conversationId: conversation.id,
                  savedReply: null,
                },
              };
            }

            recordResponseTiming({
              source: 'simulator',
              taskType: 'normal',
              conversationId: conversation.id,
              customerLabel: conversation.customerName || 'SIMULADOR',
              modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
              ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
              debounceMs: 0,
              dbReadMs,
              geminiMs,
              validatorMs,
              retryWaitMs,
              whatsappSendMs: 0,
              totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
              regenerated: aiResult.regenerated,
              retriesCount,
              ok: true,
            });

            const savedReply = await persistSimulatorAiReply({
              aiResult,
              conversation,
              customer,
              settings,
              maxMediaForTurn,
              lastInboundCreatedAt:
                pendingTurn.pendingMessages[pendingTurn.pendingMessages.length - 1]?.createdAt ||
                savedInbound.createdAt,
              productId: resolvedProduct.id,
              productConfirmed: selection.productConfirmed,
            });

            await defaultRecoveryStore.markRecoverySuccessForConversation({
              conversationId: conversation.id,
              modelUsed: aiResult.modelUsed,
              attemptedModels: aiResult.attemptedModels,
              incrementDeliveryAttempt: true,
            });
            await logTransientRecoveredTurnIfNeeded({
              conv: conversation,
              source: 'simulator',
              aiResult,
              pendingMessagePreview: latestCustomerMessages.join(' | '),
              inboundMessageIds: pendingInboundIds,
              primaryModel: settings.primaryGeminiModel,
              fallbackModel: settings.fallbackGeminiModel,
              maxAttemptsPerModel: settings.maxAttemptsPerModel,
              maxRecoveryCycles: settings.maxRecoveryCycles,
            });

            return {
              status: 200 as const,
              body: {
                aiResult,
                conversationId: conversation.id,
                savedReply,
              },
            };
          });
        },
      );

      res.status(result.status).json(result.body);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/simulator/retry', requireFirebaseAuth, async (req, res) => {
    const { clientRequestId } = (req.body || {}) as {
      messageId?: string;
      clientRequestId?: string;
    };

    try {
      const result = await runIdempotentRequest(
        clientRequestId ? `sim_retry:${clientRequestId}` : null,
        async () => {
          const { activeProduct, allProducts, activeCatalog, allPrices, settings } =
            await getMultiProductRuntimeCatalog();
          const { customer, conversation: initialConv } = await getOrCreateSimulatorConversation(
            activeProduct,
            settings.priceFlow,
          );

          return runWithConversationLock(initialConv.id, async () => {
            let conversation = initialConv;
            if (conversation.optOut) {
              return {
                status: 409 as const,
                body: {
                  error:
                    'Esta conversación de prueba tiene opt_out = true. Presiona "Nueva prueba" para reiniciar.',
                },
              };
            }

            const dbReadStartedAt = performance.now();
            const recentMessages = await getRecentMessages(conversation.id, 15);
            const pendingTurn = extractPendingInboundTurn(recentMessages);
            const pendingInboundIds = pendingTurn.pendingMessages.map((m) => m.id).filter(Boolean);
            const alreadyCompletedByInboundId =
              pendingInboundIds.length > 0 &&
              (
                await Promise.all(
                  pendingInboundIds.map((msgId) =>
                    defaultRecoveryStore.hasCompletedJobForInboundId(conversation.id, msgId),
                  ),
                )
              ).every(Boolean);

            if (!pendingTurn.hasPendingInbound || alreadyCompletedByInboundId) {
              return {
                status: 200 as const,
                body: {
                  aiResult: null,
                  conversationId: conversation.id,
                  savedReply: pendingTurn.latestAnsweredReply || null,
                  alreadyAnswered: true,
                },
              };
            }

            const pendingQueueItems = pendingTurn.pendingMessages.map((m) => ({
              id: m.id,
              body: m.body,
              createdAt: m.createdAt || new Date().toISOString(),
            }));
            const latestCustomerMessages = pendingTurn.pendingMessages.map((m) => m.body);
            const selection = resolveTurnProductSelection({
              allProducts,
              activeProduct,
              conversationProductId: conversation.productId,
              customerMemory: conversation.customerMemory,
              latestCustomerMessages,
              history: pendingTurn.historyBefore,
            });
            const resolvedProduct = selection.resolvedProduct;

            if (
              selection.switchedFromProductId ||
              resolvedProduct.id !== conversation.productId ||
              selection.productConfirmed !== Boolean(conversation.customerMemory?.productConfirmed)
            ) {
              const synced = await setConversationProduct({
                conversationId: conversation.id,
                customerId: customer.id,
                productId: resolvedProduct.id,
                productName: resolvedProduct.name,
                productConfirmed: selection.productConfirmed,
              }).catch(() => null);
              if (synced) conversation = synced;
            }

            const mediaEligibility = await getEligibleMediaForTurn({
              productId: resolvedProduct.id,
              customerId: customer.id,
              conversationId: conversation.id,
              aiActive: conversation.aiActive,
              optOut: conversation.optOut,
              within24hWindow: true,
            });
            const dbReadMs = Math.round(performance.now() - dbReadStartedAt);

            const productPrices = allPrices.filter((pp) => pp.productId === resolvedProduct.id);
            const otherProducts = allProducts.filter((p) => p.id !== resolvedProduct.id);
            const lastInbound = pendingTurn.pendingMessages[pendingTurn.pendingMessages.length - 1];
            const introInfoAlreadySent =
              recentMessages.some((m) => m.status === 'intro_info') ||
              Boolean(conversation.customerMemory?.introInfoSent);
            const timeSinceLastCustomerMessageHours =
              computeTimeSinceLastInboundHours(recentMessages);
            const inboundImages = pendingTurn.pendingMessages
              .map((m) => m.inboundImage)
              .filter((img): img is InboundImageAttachment =>
                Boolean(img && (img.imageUrl || img.base64Data || img.downloadError)),
              );

            const aiResult = await generateValidatedSalesReply({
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
              history: pendingTurn.historyBefore,
              customerName: conversation.customerName,
              customerCity: conversation.customerCity,
              customerCountry: conversation.customerCountry,
              sellerName: settings.sellerName,
              styleGuide: settings.styleGuide,
              currentStatus: conversation.commercialStatus,
              linkAlreadySent: conversation.linkSent,
              introInfoAlreadySent,
              customerMemory: conversation.customerMemory,
              lifecycleState: conversation.lifecycleState,
              timeSinceLastCustomerMessageHours,
              priceFlow: conversation.priceFlow,
              availableMedia: mediaEligibility.eligibleMedia,
              guaranteeResendMedia: mediaEligibility.guaranteeResendMedia,
              portadaResendMedia: mediaEligibility.portadaResendMedia,
              linkButtonMedia: mediaEligibility.linkButtonMedia,
              maxMediaForTurn: mediaEligibility.maxMediaForTurn,
              latestCustomerMessages,
              ...(inboundImages.length > 0 ? { inboundImages } : {}),
              primaryModel: settings.primaryGeminiModel,
              fallbackModel: settings.fallbackGeminiModel,
              maxAttemptsPerModel: settings.maxAttemptsPerModel,
            });

            const geminiMs = aiResult.timings?.geminiMs ?? 0;
            const validatorMs = aiResult.timings?.validatorMs ?? 0;
            const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
            const retriesCount = aiResult.timings?.retriesCount ?? 0;

            if (aiResult.aiUnavailable) {
              await enqueueSilentRecoveryForAiFailure({
                conv: conversation,
                source: 'simulator',
                aiResult,
                pendingMessagePreview: pendingTurn.pendingMessages.map((m) => m.body).join(' | '),
                inboundMessageIds: pendingInboundIds,
                pendingMessages: pendingQueueItems,
                primaryModel: settings.primaryGeminiModel,
                fallbackModel: settings.fallbackGeminiModel,
                maxAttemptsPerModel: settings.maxAttemptsPerModel,
                maxRecoveryCycles: settings.maxRecoveryCycles,
              });

              recordResponseTiming({
                source: 'simulator',
                taskType: 'normal',
                conversationId: conversation.id,
                customerLabel: conversation.customerName || 'SIMULADOR',
                modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
                ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
                debounceMs: 0,
                dbReadMs,
                geminiMs,
                validatorMs,
                retryWaitMs,
                whatsappSendMs: 0,
                totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
                regenerated: aiResult.regenerated,
                retriesCount,
                ok: false,
              });
              return {
                status: 200 as const,
                body: {
                  aiResult,
                  conversationId: conversation.id,
                  savedReply: null,
                  recoveryQueued: true,
                  failedInboundMessageId: lastInbound?.id,
                },
              };
            }

            if (aiResult.inboundImageAnalysis && pendingInboundIds.length > 0) {
              await updateMessageInboundImageAnalysis({
                messageIds: pendingInboundIds,
                analysis: aiResult.inboundImageAnalysis,
              }).catch(() => undefined);
            }

            if (aiResult.escalatedToHuman || !aiResult.replyText) {
              recordResponseTiming({
                source: 'simulator',
                taskType: 'normal',
                conversationId: conversation.id,
                customerLabel: conversation.customerName || 'SIMULADOR',
                modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
                ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
                debounceMs: 0,
                dbReadMs,
                geminiMs,
                validatorMs,
                retryWaitMs,
                whatsappSendMs: 0,
                totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
                regenerated: aiResult.regenerated,
                retriesCount,
                ok: false,
              });

              await markConversationHumanAttention({
                conversationId: conversation.id,
                customerId: customer.id,
                commercialStatus: conversation.commercialStatus,
                needsHuman: true,
                humanReason:
                  aiResult.validatorReasons.join(' ') || 'Respuesta bloqueada por el validador.',
              });
              return {
                status: 200 as const,
                body: {
                  aiResult,
                  conversationId: conversation.id,
                  savedReply: null,
                },
              };
            }

            recordResponseTiming({
              source: 'simulator',
              taskType: 'normal',
              conversationId: conversation.id,
              customerLabel: conversation.customerName || 'SIMULADOR',
              modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
              ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
              debounceMs: 0,
              dbReadMs,
              geminiMs,
              validatorMs,
              retryWaitMs,
              whatsappSendMs: 0,
              totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
              regenerated: aiResult.regenerated,
              retriesCount,
              ok: true,
            });

            const savedReply = await persistSimulatorAiReply({
              aiResult,
              conversation,
              customer,
              settings,
              maxMediaForTurn: mediaEligibility.maxMediaForTurn,
              lastInboundCreatedAt:
                recentMessages.find((m) => m.id === lastInbound?.id)?.createdAt,
              productId: resolvedProduct.id,
              productConfirmed: selection.productConfirmed,
            });

            await defaultRecoveryStore.markRecoverySuccessForConversation({
              conversationId: conversation.id,
              modelUsed: aiResult.modelUsed,
              attemptedModels: aiResult.attemptedModels,
              incrementDeliveryAttempt: true,
            });
            await logTransientRecoveredTurnIfNeeded({
              conv: conversation,
              source: 'simulator',
              aiResult,
              pendingMessagePreview: pendingTurn.pendingMessages.map((m) => m.body).join(' | '),
              inboundMessageIds: pendingInboundIds,
              primaryModel: settings.primaryGeminiModel,
              fallbackModel: settings.fallbackGeminiModel,
              maxAttemptsPerModel: settings.maxAttemptsPerModel,
              maxRecoveryCycles: settings.maxRecoveryCycles,
            });

            return {
              status: 200 as const,
              body: {
                aiResult,
                conversationId: conversation.id,
                savedReply,
              },
            };
          });
        },
      );

      res.status(result.status).json(result.body);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  app.post('/api/simulator/advance-time', requireFirebaseAuth, async (req, res) => {
    const body = (req.body || {}) as { target?: 'intro_info' | 'followup' };
    const target = body.target === 'followup' ? 'followup' : 'intro_info';

    try {
      const { activeProduct, settings } = await getActiveProductAndSettings();
      const { conversation } = await getOrCreateSimulatorConversation(
        activeProduct,
        settings.priceFlow,
      );

      if (target === 'followup') {
        const dueTask = await advanceSimulatorFollowupToNow(conversation.id);
        if (!dueTask) {
          res.json({
            executed: false,
            reason:
              'No hay ningún seguimiento pendiente (followup_1, followup_2, followup_3 o followup_4) en esta conversación del simulador.',
            taskType: null,
            aiResult: null,
            savedReply: null,
          });
          return;
        }

        const outcome = await processSingleScheduledTask(dueTask, whatsappProvider, {
          ignoreQuietHoursCheck: true,
        });
        res.json({
          executed: outcome.executed,
          reason: outcome.reason,
          taskType: dueTask.taskType,
          aiResult: outcome.aiResult || null,
          savedReply: outcome.savedReply || null,
        });
        return;
      }

      const dueTask = await advanceSimulatorIntroTaskToNow(conversation.id);

      if (!dueTask) {
        res.json({
          executed: false,
          reason:
            'No hay ninguna tarea intro_info pendiente para esta conversación del simulador (envía el primer mensaje para disparar la bienvenida, o la tarea ya fue cancelada/ejecutada).',
          taskType: null,
          aiResult: null,
          savedReply: null,
        });
        return;
      }

      const outcome = await processSingleScheduledTask(dueTask, whatsappProvider);
      res.json({
        executed: outcome.executed,
        reason: outcome.reason,
        taskType: dueTask.taskType,
        aiResult: outcome.aiResult || null,
        savedReply: outcome.savedReply || null,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Optional external cron endpoint (e.g., Cloud Scheduler) secured by CRON_SECRET
  app.post('/api/cron/run-tasks', async (req, res) => {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    if (!cronSecret) {
      res.status(503).json({ error: 'CRON_SECRET no configurado en el servidor.' });
      return;
    }
    const authHeader = req.header('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const valid =
      token.length === cronSecret.length &&
      crypto.timingSafeEqual(Buffer.from(token, 'utf8'), Buffer.from(cronSecret, 'utf8'));

    if (!valid) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    try {
      const executed = await processDueScheduledTasks(whatsappProvider);
      res.json({ ok: true, executed });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build no encontrado. Ejecuta npm run build.');
      }
    });
  }

  const port = 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Servidor AfiliadoWA activo en http://0.0.0.0:${port}`);
    startScheduledTasksWorker(whatsappProvider);
  });
}

void bootstrap();
