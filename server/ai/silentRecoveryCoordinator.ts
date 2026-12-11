import { GoogleGenAI } from '@google/genai';
import type {
  AISalesTurnInput,
  AISalesTurnResult,
  ConversationRecord,
  CustomerRecord,
  GeminiErrorAlertRecord,
  InboundImageAttachment,
  MessageRecord,
  PlatformSettings,
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
  SimulatorStatusResponse,
} from '../../shared/types.ts';
import { getServerSecrets } from '../config/env.ts';
import {
  getActiveProductAndSettings,
  getConversationById,
  getEligibleMediaForTurn,
  getMultiProductRuntimeCatalog,
  getOrCreateSimulatorConversation,
  getRecentMessages,
  markConversationHumanAttention,
  recordResponseTiming,
  setConversationProduct,
  updateConversationStatus,
  updateMessageInboundImageAnalysis,
} from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/supabaseClient.ts';
import type { WhatsAppProvider } from '../whatsapp/provider.ts';
import { dispatchAndPersistWhatsAppReply } from '../whatsapp/replyDispatcher.ts';
import {
  buildResponseTimingAttemptMeta,
  extractPendingInboundTurn,
  isConversationProcessing,
  resolveGeminiRetryPolicy,
  runWithConversationLock,
  summarizeModelAttemptsBreakdown,
} from './geminiRecovery.ts';
import { computeTimeSinceLastInboundHours } from './customerMemory.ts';
import { probeGeminiAvailability as runGeminiAvailabilityProbe } from './modelResolver.ts';
import { resolveTurnProductSelection } from './productResolver.ts';
import {
  defaultRecoveryStore,
  type AiRecoveryJobRecord,
  type RecoveryStore,
} from './recoveryStore.ts';
import { generateValidatedSalesReply } from './salesEngine.ts';
import { persistSimulatorAiReply } from './simulatorReplyPersistence.ts';

const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

export function summarizeFirstFailedError(
  aiResult: AISalesTurnResult,
  primaryModelHint?: string,
  fallbackModelHint?: string,
): {
  errorCode?: number;
  errorType: string;
  errorMessage: string;
  retriesCount: number;
  primaryAttempts: number;
  fallbackAttempts: number;
  isTemporary: boolean;
  retryAfterMs?: number;
  attemptedModels: string[];
} {
  const firstFail = aiResult.attemptsLog.find((a) => !a.ok);
  const failedCount = aiResult.attemptsLog.filter((a) => !a.ok).length;
  const breakdown = summarizeModelAttemptsBreakdown({
    attemptsLog: aiResult.attemptsLog,
    primaryModel: primaryModelHint,
    fallbackModel: fallbackModelHint,
  });
  let retryAfterMs = aiResult.retryAfterMs;
  const seenModels = new Set<string>();
  const attemptedModels: string[] = [];

  for (const m of [...(aiResult.attemptedModels || []), ...breakdown.attemptedModels]) {
    const clean = (m || '').trim();
    if (clean && !seenModels.has(clean)) {
      seenModels.add(clean);
      attemptedModels.push(clean);
    }
  }
  for (const a of aiResult.attemptsLog) {
    const clean = (a.model || '').trim();
    if (clean && !seenModels.has(clean)) {
      seenModels.add(clean);
      attemptedModels.push(clean);
    }
    if (!a.ok && typeof a.retryAfterMs === 'number' && Number.isFinite(a.retryAfterMs)) {
      retryAfterMs =
        retryAfterMs === undefined ? a.retryAfterMs : Math.max(retryAfterMs, a.retryAfterMs);
    }
  }
  if (aiResult.modelUsed && !seenModels.has(aiResult.modelUsed)) {
    attemptedModels.push(aiResult.modelUsed);
  }

  return {
    errorCode: aiResult.errorHttpStatus ?? firstFail?.statusCode,
    errorType: aiResult.errorType || 'TEMPORARY_ERROR',
    errorMessage:
      aiResult.technicalError ||
      firstFail?.error ||
      'Error temporal en Gemini al generar respuesta.',
    retriesCount: Math.max(failedCount, aiResult.timings?.retriesCount ?? 0),
    primaryAttempts: aiResult.primaryAttempts ?? breakdown.primaryAttempts,
    fallbackAttempts: aiResult.fallbackAttempts ?? breakdown.fallbackAttempts,
    isTemporary: aiResult.isTemporaryError !== false,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    attemptedModels,
  };
}

export async function enqueueSilentRecoveryForAiFailure(params: {
  store?: RecoveryStore;
  conv: ConversationRecord;
  source: 'whatsapp' | 'simulator';
  aiResult: AISalesTurnResult;
  pendingMessagePreview: string;
  inboundMessageIds?: string[];
  pendingMessages?: Array<{ id: string; body: string; createdAt: string; requestId?: string }>;
  primaryModel?: string;
  fallbackModel?: string;
  maxAttemptsPerModel?: number;
  maxRecoveryCycles?: number;
}): Promise<void> {
  const store = params.store || defaultRecoveryStore;
  const { conv, source, aiResult, pendingMessagePreview } = params;
  const errSummary = summarizeFirstFailedError(
    aiResult,
    params.primaryModel,
    params.fallbackModel,
  );

  const enqueued = await store.enqueueFailureForRecovery({
    conversationId: conv.id,
    customerId: conv.customerId,
    customerLabel: conv.customerName || conv.phone || (conv.isSimulator ? 'SIMULADOR' : conv.id),
    isSimulator: conv.isSimulator,
    source,
    errorCode: errSummary.errorCode,
    errorType: errSummary.errorType,
    errorMessage: errSummary.errorMessage,
    modelUsed: aiResult.modelUsed || params.primaryModel || 'gemini',
    primaryModel: params.primaryModel,
    fallbackModel: params.fallbackModel,
    attemptedModels: errSummary.attemptedModels,
    initialRetriesCount: errSummary.retriesCount,
    primaryAttemptsCount: errSummary.primaryAttempts,
    fallbackAttemptsCount: errSummary.fallbackAttempts,
    maxAttemptsPerModel: params.maxAttemptsPerModel,
    maxRecoveryCycles: params.maxRecoveryCycles,
    pendingMessagePreview,
    inboundMessageIds: params.inboundMessageIds,
    pendingMessages: params.pendingMessages,
    isTemporary: errSummary.isTemporary,
    retryAfterMs: errSummary.retryAfterMs,
  });

  if (enqueued.exhaustedImmediately) {
    await markConversationHumanAttention({
      conversationId: conv.id,
      customerId: conv.customerId,
      commercialStatus: conv.commercialStatus,
      needsHuman: true,
      humanReason: `[Error Gemini${errSummary.errorCode ? ` HTTP ${errSummary.errorCode}` : ''}] ${errSummary.errorMessage}. Requiere revisión del administrador.`,
    }).catch(() => undefined);
  }
}

export async function logTransientRecoveredTurnIfNeeded(params: {
  store?: RecoveryStore;
  conv: ConversationRecord;
  source: 'whatsapp' | 'simulator' | 'scheduler';
  taskType?: 'normal' | 'intro_info' | 'followup_1' | 'followup_2';
  aiResult: AISalesTurnResult;
  pendingMessagePreview: string;
  inboundMessageIds?: string[];
  primaryModel?: string;
  fallbackModel?: string;
  maxAttemptsPerModel?: number;
  maxRecoveryCycles?: number;
}): Promise<void> {
  const failedAttempts = params.aiResult.attemptsLog.filter((a) => !a.ok);
  if (failedAttempts.length === 0) {
    return;
  }
  const store = params.store || defaultRecoveryStore;
  const firstFail = failedAttempts[0];
  const errSummary = summarizeFirstFailedError(
    params.aiResult,
    params.primaryModel,
    params.fallbackModel,
  );
  await store
    .recordTransientRecoveredTurn({
      conversationId: params.conv.id,
      customerId: params.conv.customerId,
      customerLabel:
        params.conv.customerName ||
        params.conv.phone ||
        (params.conv.isSimulator ? 'SIMULADOR' : params.conv.id),
      isSimulator: params.conv.isSimulator,
      source: params.source,
      taskType: params.taskType || 'normal',
      errorCode: firstFail.statusCode,
      errorType: firstFail.statusCode ? `HTTP_${firstFail.statusCode}` : 'TRANSIENT_RECOVERY',
      errorMessage:
        firstFail.error || 'Error temporal recuperado automáticamente en los reintentos inmediatos.',
      modelUsed: params.aiResult.modelUsed || firstFail.model || params.primaryModel || 'gemini',
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      attemptedModels: errSummary.attemptedModels,
      inboundMessageIds: params.inboundMessageIds,
      retryCount: failedAttempts.length,
      primaryAttemptsCount: errSummary.primaryAttempts,
      fallbackAttemptsCount: errSummary.fallbackAttempts,
      maxAttemptsPerModel: params.maxAttemptsPerModel,
      maxRecoveryCycles: params.maxRecoveryCycles,
      pendingMessagePreview: params.pendingMessagePreview,
    })
    .catch(() => undefined);
}

export interface RecoveryExecutionDeps {
  store: RecoveryStore;
  loadConversationContext: (conversationId: string) => Promise<{
    activeProduct: ProductSheet;
    allProducts?: ProductSheet[];
    activeCatalog?: ProductSheet[];
    allPrices?: ProductPriceRecord[];
    productPrices: ProductPriceRecord[];
    settings: PlatformSettings;
    conv: ConversationRecord | null;
    customer: CustomerRecord | null;
    recentMessages: MessageRecord[];
    eligibleMedia: ProductMediaRecord[];
    guaranteeResendMedia?: ProductMediaRecord | null;
    portadaResendMedia?: ProductMediaRecord | null;
    linkButtonMedia: ProductMediaRecord | null;
    maxMediaForTurn: number;
  }>;
  generateSalesReply: (input: AISalesTurnInput) => Promise<AISalesTurnResult>;
  dispatchWhatsAppReply: (params: {
    conv: ConversationRecord;
    aiResult: AISalesTurnResult;
    settings: PlatformSettings;
    within24hWindow: boolean;
    maxMediaForTurn: number;
    lastCustomerMessageAtIso?: string;
    dbReadMs: number;
    productId?: string | null;
    productConfirmed?: boolean;
    existingMessages?: MessageRecord[];
  }) => Promise<{ sent: boolean; savedReply: MessageRecord | null; error?: string }>;
  persistSimulatorReply: (params: {
    aiResult: AISalesTurnResult;
    conversation: ConversationRecord;
    customer: CustomerRecord;
    settings: PlatformSettings;
    maxMediaForTurn: number;
    lastInboundCreatedAt?: string;
    productId?: string | null;
    productConfirmed?: boolean;
  }) => Promise<MessageRecord | null>;
  markHumanAttention: (params: {
    conversationId: string;
    customerId: string;
    commercialStatus: ConversationRecord['commercialStatus'];
    needsHuman: boolean;
    humanReason: string;
  }) => Promise<void>;
  clearHumanAttentionIfRecovery: (conversationId: string) => Promise<void>;
  probeGeminiAvailability?: () => Promise<boolean>;
  recordTiming?: typeof recordResponseTiming;
}

function createDefaultRecoveryDeps(provider: WhatsAppProvider): RecoveryExecutionDeps {
  return {
    store: defaultRecoveryStore,
    async loadConversationContext(conversationId: string) {
      const [{ activeProduct, allProducts, activeCatalog, allPrices, settings }, conv, recentMessages] =
        await Promise.all([
          getMultiProductRuntimeCatalog(),
          getConversationById(conversationId),
          getRecentMessages(conversationId, 20),
        ]);

      if (!conv) {
        return {
          activeProduct,
          allProducts,
          activeCatalog,
          allPrices,
          productPrices: allPrices.filter((pp) => pp.productId === activeProduct.id),
          settings,
          conv: null,
          customer: null,
          recentMessages: [],
          eligibleMedia: [],
          guaranteeResendMedia: null,
          portadaResendMedia: null,
          linkButtonMedia: null,
          maxMediaForTurn: 0,
        };
      }

      const pendingTurn = extractPendingInboundTurn(recentMessages);
      const selection = resolveTurnProductSelection({
        allProducts,
        activeProduct,
        conversationProductId: conv.productId,
        customerMemory: conv.customerMemory,
        latestCustomerMessages: pendingTurn.pendingMessages.map((m) => m.body),
        history: pendingTurn.historyBefore,
      });

      let effectiveConv = conv;
      if (
        selection.switchedFromProductId ||
        selection.resolvedProduct.id !== conv.productId ||
        selection.productConfirmed !== Boolean(conv.customerMemory?.productConfirmed)
      ) {
        const synced = await setConversationProduct({
          conversationId: conv.id,
          customerId: conv.customerId,
          productId: selection.resolvedProduct.id,
          productName: selection.resolvedProduct.name,
          productConfirmed: selection.productConfirmed,
        }).catch(() => null);
        if (synced) {
          effectiveConv = synced;
        }
      }

      const resolvedProduct = selection.resolvedProduct;
      const productPrices = allPrices.filter((pp) => pp.productId === resolvedProduct.id);

      const lastCustomerMs = effectiveConv.lastCustomerMessageAt
        ? new Date(effectiveConv.lastCustomerMessageAt).getTime()
        : Date.now();
      const within24hWindow =
        effectiveConv.isSimulator ||
        (Number.isFinite(lastCustomerMs) && Date.now() - lastCustomerMs <= WHATSAPP_WINDOW_MS);

      const mediaEligibility = await getEligibleMediaForTurn({
        productId: resolvedProduct.id,
        customerId: effectiveConv.customerId,
        conversationId: effectiveConv.id,
        aiActive: effectiveConv.aiActive,
        optOut: effectiveConv.optOut,
        within24hWindow,
      });

      const customer: CustomerRecord = {
        id: effectiveConv.customerId,
        phone: effectiveConv.phone,
        name: effectiveConv.customerName,
        city: effectiveConv.customerCity,
        country: effectiveConv.customerCountry,
        commercialStatus: effectiveConv.commercialStatus,
        interestedProductId: resolvedProduct.id,
        aiActive: effectiveConv.aiActive,
        optOut: effectiveConv.optOut,
        internalNotes: effectiveConv.humanReason,
        source: effectiveConv.isSimulator ? 'simulator' : 'whatsapp',
        lastMessageAt: effectiveConv.lastCustomerMessageAt,
      };

      return {
        activeProduct: resolvedProduct,
        allProducts,
        activeCatalog,
        allPrices,
        productPrices,
        settings,
        conv: effectiveConv,
        customer,
        recentMessages,
        eligibleMedia: mediaEligibility.eligibleMedia,
        guaranteeResendMedia: mediaEligibility.guaranteeResendMedia,
        portadaResendMedia: mediaEligibility.portadaResendMedia,
        linkButtonMedia: mediaEligibility.linkButtonMedia,
        maxMediaForTurn: mediaEligibility.maxMediaForTurn,
      };
    },
    generateSalesReply: (input) => generateValidatedSalesReply(input),
    dispatchWhatsAppReply: (params) =>
      dispatchAndPersistWhatsAppReply({
        provider,
        conv: params.conv,
        aiResult: params.aiResult,
        settings: params.settings,
        within24hWindow: params.within24hWindow,
        maxMediaForTurn: params.maxMediaForTurn,
        lastCustomerMessageAtIso: params.lastCustomerMessageAtIso,
        productId: params.productId,
        productConfirmed: params.productConfirmed,
        existingMessages: params.existingMessages,
        debounceMs: 0,
        dbReadMs: params.dbReadMs,
      }),
    persistSimulatorReply: (params) => persistSimulatorAiReply(params),
    markHumanAttention: (params) => markConversationHumanAttention(params),
    async clearHumanAttentionIfRecovery(conversationId: string) {
      const latest = await getConversationById(conversationId);
      if (latest?.needsHuman && /Recuperaci[oó]n Gemini|Error Gemini/i.test(latest.humanReason || '')) {
        await updateConversationStatus({ conversationId, needsHuman: false });
      }
    },
    async probeGeminiAvailability() {
      const secrets = getServerSecrets();
      if (!secrets.geminiApiKey) return false;
      const ai = new GoogleGenAI({ apiKey: secrets.geminiApiKey });
      const probe = await runGeminiAvailabilityProbe(ai, { skipCache: true });
      return probe.available;
    },
    recordTiming: recordResponseTiming,
  };
}

export interface RecoveryJobOutcome {
  recovered: boolean;
  cancelled: boolean;
  exhausted: boolean;
  alreadyAnswered: boolean;
  savedReply: MessageRecord | null;
  aiResult: AISalesTurnResult | null;
  reason: string;
}

async function executeSingleRecoveryForConversationUnlocked(params: {
  conversationId: string;
  job?: AiRecoveryJobRecord;
  deps: RecoveryExecutionDeps;
}): Promise<RecoveryJobOutcome> {
  const { conversationId, job, deps } = params;

  try {
    const dbReadStarted = performance.now();
    const ctx = await deps.loadConversationContext(conversationId);
    const dbReadMs = Math.round(performance.now() - dbReadStarted);
    const {
      activeProduct,
      productPrices,
      settings,
      conv,
      customer,
      recentMessages,
      eligibleMedia,
      guaranteeResendMedia,
      portadaResendMedia,
      linkButtonMedia,
      maxMediaForTurn,
    } = ctx;

    if (!conv || !customer) {
      await deps.store.cancelRecoveryForConversation({
        conversationId,
        resolution: 'resolved',
      });
      return {
        recovered: false,
        cancelled: true,
        exhausted: false,
        alreadyAnswered: false,
        savedReply: null,
        aiResult: null,
        reason: 'Conversación no encontrada; recuperación cancelada.',
      };
    }

    if (conv.optOut || (!conv.isSimulator && !conv.aiActive)) {
      await deps.store.cancelRecoveryForConversation({
        conversationId,
        resolution: 'resolved',
      });
      return {
        recovered: false,
        cancelled: true,
        exhausted: false,
        alreadyAnswered: false,
        savedReply: null,
        aiResult: null,
        reason: 'IA pausada u opt-out activo; recuperación cancelada.',
      };
    }

    const pendingTurn = extractPendingInboundTurn(recentMessages);
    const mergedPendingBodies = [...pendingTurn.pendingMessages];
    if (job?.pendingMessages && job.pendingMessages.length > 0) {
      const seenPendingIds = new Set(mergedPendingBodies.map((m) => m.id));
      for (const savedItem of job.pendingMessages) {
        if (!seenPendingIds.has(savedItem.id) && savedItem.body.trim()) {
          mergedPendingBodies.push({
            id: savedItem.id,
            direction: 'entrante',
            sender: 'cliente',
            body: savedItem.body,
            createdAt: savedItem.createdAt,
          });
          seenPendingIds.add(savedItem.id);
        }
      }
      mergedPendingBodies.sort(
        (a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''),
      );
    }

    const effectivePendingIds = mergedPendingBodies.map((m) => m.id).filter(Boolean);
    const alreadyCompletedByInboundId =
      effectivePendingIds.length > 0 &&
      (
        await Promise.all(
          effectivePendingIds.map((id) =>
            deps.store.hasCompletedJobForInboundId(conversationId, id),
          ),
        )
      ).every(Boolean);

    if (!pendingTurn.hasPendingInbound || alreadyCompletedByInboundId) {
      await deps.store.markRecoverySuccessForConversation({
        conversationId,
        jobId: job?.id,
        incrementDeliveryAttempt: false,
      });
      return {
        recovered: true,
        cancelled: false,
        exhausted: false,
        alreadyAnswered: true,
        savedReply: pendingTurn.latestAnsweredReply
          ? recentMessages.find((m) => m.id === pendingTurn.latestAnsweredReply?.id) || null
          : null,
        aiResult: null,
        reason: 'La conversación ya había sido respondida; sin duplicados.',
      };
    }

    const lastInbound = mergedPendingBodies[mergedPendingBodies.length - 1];
    const lastInboundMs = lastInbound?.createdAt
      ? new Date(lastInbound.createdAt).getTime()
      : conv.lastCustomerMessageAt
        ? new Date(conv.lastCustomerMessageAt).getTime()
        : Date.now();
    const within24hWindow =
      conv.isSimulator ||
      (Number.isFinite(lastInboundMs) && Date.now() - lastInboundMs <= WHATSAPP_WINDOW_MS);

    if (!within24hWindow) {
      if (job) {
        await deps.store.recordBackgroundRecoveryRetry({
          jobId: job.id,
          errorType: 'WINDOW_24H_EXPIRED',
          errorMessage: 'Ventana de 24 horas de WhatsApp expirada durante recuperación.',
          modelUsed: settings.primaryGeminiModel,
          attemptRetriesCount: 0,
          primaryAttemptsCount: 0,
          fallbackAttemptsCount: 0,
          isTemporary: false,
        });
      }
      await deps.markHumanAttention({
        conversationId: conv.id,
        customerId: conv.customerId,
        commercialStatus: conv.commercialStatus,
        needsHuman: true,
        humanReason:
          'Ventana de 24h expirada tras error temporal de Gemini. Requiere atención manual.',
      });
      return {
        recovered: false,
        cancelled: false,
        exhausted: true,
        alreadyAnswered: false,
        savedReply: null,
        aiResult: null,
        reason: 'Ventana de 24 horas de WhatsApp expirada.',
      };
    }

    const introInfoAlreadySent =
      recentMessages.some((m) => m.status === 'intro_info') ||
      Boolean(conv.customerMemory?.introInfoSent);
    const timeSinceLastCustomerMessageHours = computeTimeSinceLastInboundHours(recentMessages);

    const allProducts = ctx.allProducts && ctx.allProducts.length > 0 ? ctx.allProducts : [activeProduct];
    const activeCatalog = ctx.activeCatalog && ctx.activeCatalog.length > 0 ? ctx.activeCatalog : allProducts.filter((p) => p.isActive);
    const latestInboundTexts = mergedPendingBodies.map((m) => m.body);
    const selection = resolveTurnProductSelection({
      allProducts,
      activeProduct,
      conversationProductId: conv.productId,
      customerMemory: conv.customerMemory,
      latestCustomerMessages: latestInboundTexts,
      history: pendingTurn.historyBefore,
    });
    const resolvedProduct = selection.resolvedProduct;
    const turnPrices = ctx.allPrices
      ? ctx.allPrices.filter((pp) => pp.productId === resolvedProduct.id)
      : productPrices;
    const otherProducts = allProducts.filter((p) => p.id !== resolvedProduct.id);

    const effectiveMaxAttemptsPerModel =
      job?.maxAttemptsPerModel ?? settings.maxAttemptsPerModel;
    const inboundImages = mergedPendingBodies
      .map((m) => m.inboundImage)
      .filter((img): img is InboundImageAttachment =>
        Boolean(img && (img.imageUrl || img.base64Data || img.downloadError)),
      );

    const aiResult = await deps.generateSalesReply({
      product: resolvedProduct,
      productPrices: turnPrices,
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
      availableMedia: eligibleMedia,
      guaranteeResendMedia,
      portadaResendMedia,
      linkButtonMedia,
      maxMediaForTurn,
      latestCustomerMessages: latestInboundTexts,
      ...(inboundImages.length > 0 ? { inboundImages } : {}),
      primaryModel: settings.primaryGeminiModel,
      fallbackModel: settings.fallbackGeminiModel,
      maxAttemptsPerModel: effectiveMaxAttemptsPerModel,
    });

    const geminiMs = aiResult.timings?.geminiMs ?? 0;
    const validatorMs = aiResult.timings?.validatorMs ?? 0;
    const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
    const retriesCount = aiResult.timings?.retriesCount ?? 0;

    if (aiResult.aiUnavailable) {
      deps.recordTiming?.({
        source: conv.isSimulator ? 'simulator' : 'scheduler',
        taskType: 'normal',
        conversationId: conv.id,
        customerLabel: conv.customerName || conv.phone || 'SIMULADOR',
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

      const errSummary = summarizeFirstFailedError(
        aiResult,
        settings.primaryGeminiModel,
        settings.fallbackGeminiModel,
      );
      if (job) {
        const retryOutcome = await deps.store.recordBackgroundRecoveryRetry({
          jobId: job.id,
          errorCode: errSummary.errorCode,
          errorType: errSummary.errorType,
          errorMessage: errSummary.errorMessage,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          attemptedModels: errSummary.attemptedModels,
          attemptRetriesCount: Math.max(1, errSummary.retriesCount),
          primaryAttemptsCount: errSummary.primaryAttempts,
          fallbackAttemptsCount: errSummary.fallbackAttempts,
          isTemporary: errSummary.isTemporary,
          retryAfterMs: errSummary.retryAfterMs,
        });

        if (retryOutcome.exhausted) {
          await deps.markHumanAttention({
            conversationId: conv.id,
            customerId: conv.customerId,
            commercialStatus: conv.commercialStatus,
            needsHuman: true,
            humanReason: `[Recuperación Gemini agotada${errSummary.errorCode ? ` · HTTP ${errSummary.errorCode}` : ''}] ${errSummary.errorMessage}. Requiere intervención humana o reintento manual.`,
          });
        }

        return {
          recovered: false,
          cancelled: false,
          exhausted: retryOutcome.exhausted,
          alreadyAnswered: false,
          savedReply: null,
          aiResult,
          reason: retryOutcome.exhausted
            ? 'Reintentos de recuperación agotados; administrador alertado.'
            : 'Gemini sigue con error temporal; próximo reintento programado en segundo plano.',
        };
      }

      return {
        recovered: false,
        cancelled: false,
        exhausted: !errSummary.isTemporary,
        alreadyAnswered: false,
        savedReply: null,
        aiResult,
        reason: 'Gemini no disponible durante el reintento manual.',
      };
    }

    if (aiResult.inboundImageAnalysis && effectivePendingIds.length > 0) {
      await updateMessageInboundImageAnalysis({
        messageIds: effectivePendingIds,
        analysis: aiResult.inboundImageAnalysis,
      }).catch(() => undefined);
    }

    if (aiResult.escalatedToHuman || !aiResult.replyText) {
      const escalationBreakdown = summarizeModelAttemptsBreakdown({
        attemptsLog: aiResult.attemptsLog,
        primaryModel: settings.primaryGeminiModel,
        fallbackModel: settings.fallbackGeminiModel,
      });
      if (job) {
        await deps.store.recordBackgroundRecoveryRetry({
          jobId: job.id,
          errorType: 'VALIDATOR_ESCALATED',
          errorMessage:
            aiResult.validatorReasons.join(' ') || 'Respuesta bloqueada por el validador.',
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          attemptedModels: aiResult.attemptedModels,
          attemptRetriesCount: Math.max(1, escalationBreakdown.totalAttempts || 1),
          primaryAttemptsCount: aiResult.primaryAttempts ?? escalationBreakdown.primaryAttempts,
          fallbackAttemptsCount: aiResult.fallbackAttempts ?? escalationBreakdown.fallbackAttempts,
          isTemporary: false,
        });
      }
      await deps.markHumanAttention({
        conversationId: conv.id,
        customerId: conv.customerId,
        commercialStatus: conv.commercialStatus,
        needsHuman: true,
        humanReason:
          aiResult.validatorReasons.join(' ') || 'Respuesta bloqueada por el validador.',
      });
      return {
        recovered: false,
        cancelled: false,
        exhausted: true,
        alreadyAnswered: false,
        savedReply: null,
        aiResult,
        reason: 'Escalado a revisión humana por el validador.',
      };
    }

    const successBreakdown = summarizeModelAttemptsBreakdown({
      attemptsLog: aiResult.attemptsLog,
      primaryModel: settings.primaryGeminiModel,
      fallbackModel: settings.fallbackGeminiModel,
    });
    const successPrimary = aiResult.primaryAttempts ?? successBreakdown.primaryAttempts;
    const successFallback = aiResult.fallbackAttempts ?? successBreakdown.fallbackAttempts;

    let savedReply: MessageRecord | null = null;
    if (conv.isSimulator) {
      deps.recordTiming?.({
        source: 'simulator',
        taskType: 'normal',
        conversationId: conv.id,
        customerLabel: conv.customerName || 'SIMULADOR',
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

      savedReply = await deps.persistSimulatorReply({
        aiResult,
        conversation: conv,
        customer,
        settings,
        maxMediaForTurn,
        lastInboundCreatedAt: recentMessages.find((m) => m.id === lastInbound?.id)?.createdAt,
        productId: resolvedProduct.id,
        productConfirmed: selection.productConfirmed,
      });
      if (!savedReply) {
        let exhausted = false;
        if (job) {
          const retryOutcome = await deps.store
            .recordBackgroundRecoveryRetry({
              jobId: job.id,
              errorType: 'SIMULATOR_PERSISTENCE_FAILED',
              errorMessage: 'No se pudo guardar la respuesta recuperada en el simulador.',
              modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
              attemptedModels: aiResult.attemptedModels,
              attemptRetriesCount: 0,
              primaryAttemptsCount: successPrimary,
              fallbackAttemptsCount: successFallback,
              deliveryFailed: true,
              isTemporary: true,
            })
            .catch(() => ({ job: null, alert: null, exhausted: false }));
          exhausted = retryOutcome.exhausted;
          if (exhausted) {
            await deps
              .markHumanAttention({
                conversationId: conv.id,
                customerId: conv.customerId,
                commercialStatus: conv.commercialStatus,
                needsHuman: true,
                humanReason:
                  'No se pudo guardar la respuesta recuperada en el simulador tras varios intentos.',
              })
              .catch(() => undefined);
          }
        }
        return {
          recovered: false,
          cancelled: false,
          exhausted,
          alreadyAnswered: false,
          savedReply: null,
          aiResult,
          reason: 'No se pudo guardar la respuesta recuperada en el simulador.',
        };
      }
    } else {
      const dispatchOutcome = await deps.dispatchWhatsAppReply({
        conv,
        aiResult,
        settings,
        within24hWindow,
        maxMediaForTurn,
        lastCustomerMessageAtIso: lastInbound?.createdAt || conv.lastCustomerMessageAt,
        dbReadMs,
        productId: resolvedProduct.id,
        productConfirmed: selection.productConfirmed,
        existingMessages: recentMessages,
      });
      if (!dispatchOutcome.sent) {
        let exhausted = false;
        if (job) {
          const retryOutcome = await deps.store
            .recordBackgroundRecoveryRetry({
              jobId: job.id,
              errorType: 'WHATSAPP_DELIVERY_FAILED',
              errorMessage:
                dispatchOutcome.error || 'No se pudo enviar la respuesta recuperada por WhatsApp.',
              modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
              attemptedModels: aiResult.attemptedModels,
              attemptRetriesCount: 0,
              primaryAttemptsCount: successPrimary,
              fallbackAttemptsCount: successFallback,
              deliveryFailed: true,
              isTemporary: true,
            })
            .catch(() => ({ job: null, alert: null, exhausted: false }));
          exhausted = retryOutcome.exhausted;
          if (exhausted) {
            await deps
              .markHumanAttention({
                conversationId: conv.id,
                customerId: conv.customerId,
                commercialStatus: conv.commercialStatus,
                needsHuman: true,
                humanReason:
                  dispatchOutcome.error ||
                  'No se pudo entregar la respuesta recuperada por WhatsApp tras varios intentos.',
              })
              .catch(() => undefined);
          }
        }
        return {
          recovered: false,
          cancelled: false,
          exhausted,
          alreadyAnswered: false,
          savedReply: null,
          aiResult,
          reason: dispatchOutcome.error || 'No se pudo enviar la respuesta recuperada por WhatsApp.',
        };
      }
      savedReply = dispatchOutcome.savedReply;
    }

    await deps.store.markRecoverySuccessForConversation({
      conversationId: conv.id,
      jobId: job?.id,
      extraRetries: retriesCount > 0 ? retriesCount : 0,
      extraPrimaryAttempts: successPrimary,
      extraFallbackAttempts: successFallback,
      incrementDeliveryAttempt: true,
      modelUsed: aiResult.modelUsed,
      attemptedModels: aiResult.attemptedModels,
    });
    await deps.clearHumanAttentionIfRecovery(conv.id);

    return {
      recovered: true,
      cancelled: false,
      exhausted: false,
      alreadyAnswered: false,
      savedReply,
      aiResult,
      reason: 'Respuesta recuperada y enviada automáticamente.',
    };
  } catch (err) {
    const errMsg =
      err instanceof Error
        ? err.message
        : 'Error inesperado ejecutando recuperación automática.';
    let exhausted = false;
    if (job) {
      const retryOutcome = await deps.store
        .recordBackgroundRecoveryRetry({
          jobId: job.id,
          errorType: 'UNEXPECTED_RECOVERY_ERROR',
          errorMessage: errMsg,
          modelUsed: job.modelUsed || job.primaryModel || 'gemini',
          attemptRetriesCount: 1,
          primaryAttemptsCount: 1,
          fallbackAttemptsCount: 0,
          isTemporary: true,
        })
        .catch(() => ({ job: null, alert: null, exhausted: false }));
      exhausted = retryOutcome.exhausted;
      if (exhausted) {
        await deps
          .markHumanAttention({
            conversationId,
            customerId: job.customerId,
            commercialStatus: 'en_conversacion',
            needsHuman: true,
            humanReason: `[Recuperación Gemini agotada] ${errMsg}`,
          })
          .catch(() => undefined);
      }
    }
    return {
      recovered: false,
      cancelled: false,
      exhausted,
      alreadyAnswered: false,
      savedReply: null,
      aiResult: null,
      reason: errMsg,
    };
  }
}

export async function executeSingleRecoveryForConversation(params: {
  conversationId: string;
  job?: AiRecoveryJobRecord;
  deps: RecoveryExecutionDeps;
}): Promise<RecoveryJobOutcome> {
  return runWithConversationLock(params.conversationId, () =>
    executeSingleRecoveryForConversationUnlocked(params),
  );
}

const inFlightBatchByStore = new WeakMap<RecoveryStore, Promise<number>>();
const inFlightProbeByStore = new WeakMap<RecoveryStore, Promise<number>>();

export async function recoverFailedJobsWhenGeminiAvailable(
  provider: WhatsAppProvider,
  depsOverride?: RecoveryExecutionDeps,
): Promise<number> {
  if (!depsOverride && !isSupabaseConfigured()) {
    return 0;
  }
  const deps = depsOverride || createDefaultRecoveryDeps(provider);
  const existingProbe = inFlightProbeByStore.get(deps.store);
  if (existingProbe) {
    return existingProbe;
  }

  const runProbe = (async (): Promise<number> => {
    if (typeof deps.probeGeminiAvailability !== 'function') {
      return 0;
    }

    const candidates = await deps.store.getAvailabilityProbeCandidateJobs(Date.now());
    if (candidates.length === 0) {
      return 0;
    }

    const available = await deps.probeGeminiAvailability().catch(() => false);
    const cooldownMs = resolveGeminiRetryPolicy().availabilityProbeCooldownMs;
    const nextProbeIso = new Date(Date.now() + cooldownMs).toISOString();

    if (!available) {
      await Promise.all(
        candidates.map((job) =>
          deps.store.deferAvailabilityProbe(job.id, nextProbeIso).catch(() => undefined),
        ),
      );
      return 0;
    }

    let recoveredCount = 0;
    for (const candidate of candidates) {
      try {
        const claimed = await deps.store.claimJobForManualRetry(candidate.id);
        if (!claimed) continue;
        const outcome = await executeSingleRecoveryForConversation({
          conversationId: claimed.conversationId,
          job: claimed,
          deps,
        });
        if (outcome.recovered && !outcome.alreadyAnswered) {
          recoveredCount += 1;
        }
      } catch (err) {
        console.error(
          `[Recovery] Error recuperando job pausado ${candidate.id} (${candidate.conversationId}):`,
          err,
        );
      }
    }

    return recoveredCount;
  })().finally(() => {
    inFlightProbeByStore.delete(deps.store);
  });

  inFlightProbeByStore.set(deps.store, runProbe);
  return runProbe;
}

export async function processDueAiRecoveryJobs(
  provider: WhatsAppProvider,
  depsOverride?: RecoveryExecutionDeps,
): Promise<number> {
  if (!depsOverride && !isSupabaseConfigured()) {
    return 0;
  }
  const deps = depsOverride || createDefaultRecoveryDeps(provider);
  const existingBatch = inFlightBatchByStore.get(deps.store);
  if (existingBatch) {
    return existingBatch;
  }

  const batchPromise = (async (): Promise<number> => {
    const newlyStalled = await deps.store.reclaimStaleAndDetectStalledJobs(Date.now());
    for (const item of newlyStalled) {
      try {
        const ctx = await deps.loadConversationContext(item.job.conversationId);
        if (ctx.conv) {
          await deps.markHumanAttention({
            conversationId: ctx.conv.id,
            customerId: ctx.conv.customerId,
            commercialStatus: ctx.conv.commercialStatus,
            needsHuman: true,
            humanReason:
              item.job.stalledReason ||
              'Solicitud de recuperación Gemini bloqueada demasiado tiempo; requiere revisión del administrador.',
          });
        }
      } catch {
        // ignore alert notification failure
      }
    }

    const dueJobs = await deps.store.getDuePendingRecoveryJobs(Date.now());
    let recoveredCount = 0;

    for (const job of dueJobs) {
      try {
        const claimed = await deps.store.claimRecoveryJob(job.id);
        if (!claimed) continue;
        const outcome = await executeSingleRecoveryForConversation({
          conversationId: claimed.conversationId,
          job: claimed,
          deps,
        });
        if (outcome.recovered && !outcome.alreadyAnswered) {
          recoveredCount += 1;
        }
      } catch (err) {
        console.error(`[Recovery] Error procesando job ${job.id} (${job.conversationId}):`, err);
      }
    }

    const probeRecovered = await recoverFailedJobsWhenGeminiAvailable(provider, deps).catch(
      () => 0,
    );

    return recoveredCount + probeRecovered;
  })().finally(() => {
    inFlightBatchByStore.delete(deps.store);
  });

  inFlightBatchByStore.set(deps.store, batchPromise);
  return batchPromise;
}

export async function reconcileOrphanedSimulatorInboundOnBoot(
  provider: WhatsAppProvider,
  depsOverride?: {
    executionDeps: RecoveryExecutionDeps;
    getSimulatorConversation: () => Promise<ConversationRecord | null>;
  },
): Promise<{ reconciled: boolean; recovered: boolean }> {
  if (!depsOverride && !isSupabaseConfigured()) {
    return { reconciled: false, recovered: false };
  }

  const executionDeps = depsOverride?.executionDeps || createDefaultRecoveryDeps(provider);
  let simConv: ConversationRecord | null = null;
  if (depsOverride) {
    simConv = await depsOverride.getSimulatorConversation();
  } else {
    const { activeProduct, settings } = await getActiveProductAndSettings();
    const res = await getOrCreateSimulatorConversation(activeProduct, settings.priceFlow);
    simConv = res.conversation;
  }

  if (!simConv || simConv.optOut || simConv.needsHuman || isConversationProcessing(simConv.id)) {
    return { reconciled: false, recovered: false };
  }

  return runWithConversationLock(simConv.id, async () => {
    const [ctx, jobs] = await Promise.all([
      executionDeps.loadConversationContext(simConv.id),
      executionDeps.store.listRecoveryJobs(),
    ]);
    const conv = ctx.conv;
    if (!conv || conv.optOut || conv.needsHuman) {
      return { reconciled: false, recovered: false };
    }

    const pendingTurn = extractPendingInboundTurn(ctx.recentMessages);
    if (!pendingTurn.hasPendingInbound || pendingTurn.pendingMessages.length === 0) {
      return { reconciled: false, recovered: false };
    }

    const hasActiveJob = jobs.some(
      (j) =>
        j.conversationId === conv.id &&
        (j.status === 'pending' || j.status === 'processing'),
    );
    if (hasActiveJob) {
      return { reconciled: false, recovered: false };
    }

    const pendingIds = pendingTurn.pendingMessages.map((m) => m.id).filter(Boolean);
    if (pendingIds.length > 0) {
      const completedFlags = await Promise.all(
        pendingIds.map((id) => executionDeps.store.hasCompletedJobForInboundId(conv.id, id)),
      );
      if (completedFlags.every(Boolean)) {
        return { reconciled: false, recovered: false };
      }
      const alreadyExhausted = jobs.some(
        (j) =>
          j.conversationId === conv.id &&
          j.status === 'failed' &&
          pendingIds.every((id) => (j.inboundMessageIds || []).includes(id)),
      );
      if (alreadyExhausted) {
        return { reconciled: false, recovered: false };
      }
    }

    const enqueued = await executionDeps.store.enqueueFailureForRecovery({
      conversationId: conv.id,
      customerId: conv.customerId,
      customerLabel: conv.customerName || 'SIMULADOR',
      isSimulator: true,
      source: 'simulator',
      errorType: 'SERVER_RESTART_ORPHANED_INBOUND',
      errorMessage:
        'Mensaje pendiente del cliente detectado sin respuesta tras reinicio o corte del servidor.',
      modelUsed: ctx.settings.primaryGeminiModel,
      primaryModel: ctx.settings.primaryGeminiModel,
      fallbackModel: ctx.settings.fallbackGeminiModel,
      attemptedModels: [],
      initialRetriesCount: 0,
      primaryAttemptsCount: 0,
      fallbackAttemptsCount: 0,
      maxAttemptsPerModel: ctx.settings.maxAttemptsPerModel,
      maxRecoveryCycles: ctx.settings.maxRecoveryCycles,
      pendingMessagePreview: pendingTurn.pendingMessages.map((m) => m.body).join(' | '),
      inboundMessageIds: pendingIds,
      pendingMessages: pendingTurn.pendingMessages.map((m) => ({
        id: m.id,
        body: m.body,
        createdAt: m.createdAt || new Date().toISOString(),
      })),
      isTemporary: true,
      immediate: true,
    });

    const claimed = await executionDeps.store.claimRecoveryJob(enqueued.job.id);
    if (!claimed) {
      return { reconciled: true, recovered: false };
    }

    const outcome = await executeSingleRecoveryForConversationUnlocked({
      conversationId: conv.id,
      job: claimed,
      deps: executionDeps,
    });

    return { reconciled: true, recovered: outcome.recovered };
  });
}

export async function triggerAdminRecoveryNow(
  conversationId: string,
  provider: WhatsAppProvider,
  depsOverride?: RecoveryExecutionDeps,
): Promise<RecoveryJobOutcome> {
  const deps = depsOverride || createDefaultRecoveryDeps(provider);
  return runWithConversationLock(conversationId, async () => {
    const state = await deps.store.getConversationRecoveryState(conversationId);
    let activeJob = state.job || undefined;
    if (activeJob && (activeJob.status === 'pending' || activeJob.status === 'failed')) {
      const claimed = await deps.store.claimJobForManualRetry(activeJob.id);
      if (claimed) {
        activeJob = claimed;
      }
    }
    return executeSingleRecoveryForConversationUnlocked({
      conversationId,
      job: activeJob,
      deps,
    });
  });
}

export function buildSimulatorRecoveryStatus(params: {
  conversationId: string;
  recentMessages: MessageRecord[];
  job: AiRecoveryJobRecord | null;
  alert: GeminiErrorAlertRecord | null;
  inboundMessageId?: string | null;
  processingNow?: boolean;
}): SimulatorStatusResponse {
  const {
    conversationId,
    recentMessages,
    job,
    alert,
    inboundMessageId = null,
    processingNow = false,
  } = params;
  const pendingTurn = extractPendingInboundTurn(recentMessages);
  const latestPendingMsg =
    pendingTurn.pendingMessages[pendingTurn.pendingMessages.length - 1] || null;
  const cleanInboundId = (inboundMessageId || '').trim() || null;

  let replyAfterTarget: MessageRecord | null = null;
  if (cleanInboundId) {
    const idx = recentMessages.findIndex(
      (m) => m.id === cleanInboundId || m.waMessageId === cleanInboundId,
    );
    if (idx >= 0) {
      replyAfterTarget =
        recentMessages
          .slice(idx + 1)
          .find((m) => m.direction === 'saliente' && m.status !== 'fallback_wait_notice') || null;
    }
  }

  const answeredForInboundId = Boolean(replyAfterTarget);
  const fallbackLatestReply =
    !pendingTurn.hasPendingInbound && pendingTurn.latestAnsweredReply
      ? recentMessages.find((m) => m.id === pendingTurn.latestAnsweredReply?.id) || null
      : null;
  const recoveredReply = replyAfterTarget || fallbackLatestReply;

  let recoveryStatus: SimulatorStatusResponse['recoveryStatus'] = 'none';
  if (cleanInboundId && answeredForInboundId) {
    recoveryStatus = 'recovered';
  } else if (job?.status === 'processing' || (pendingTurn.hasPendingInbound && processingNow)) {
    recoveryStatus = 'processing';
  } else if (
    job?.status === 'pending' ||
    (pendingTurn.hasPendingInbound &&
      (alert?.recoveryStatus === 'pending' || alert?.recoveryStatus === 'retrying'))
  ) {
    recoveryStatus = 'pending';
  } else if (
    pendingTurn.hasPendingInbound &&
    (job?.status === 'failed' || alert?.recoveryStatus === 'failed')
  ) {
    recoveryStatus = 'failed';
  } else if (
    !pendingTurn.hasPendingInbound &&
    (job?.status === 'completed' || alert?.recoveryStatus === 'recovered')
  ) {
    recoveryStatus = 'recovered';
  } else if (pendingTurn.hasPendingInbound) {
    recoveryStatus = 'pending';
  }

  const primaryAttempts = job?.primaryAttempts ?? alert?.primaryAttempts ?? 0;
  const fallbackAttempts = job?.fallbackAttempts ?? alert?.fallbackAttempts ?? 0;
  const totalAttempts =
    job?.totalAttempts ?? alert?.totalAttempts ?? primaryAttempts + fallbackAttempts;
  const recoveryCycles = job?.attempts ?? alert?.recoveryCycles ?? 0;
  const maxRecoveryCycles =
    job?.maxAttempts ?? alert?.maxRecoveryCycles ?? alert?.maxBackgroundRetries ?? 0;

  return {
    conversationId,
    pendingInbound: pendingTurn.hasPendingInbound,
    pendingInboundMessageId: latestPendingMsg?.id || null,
    inboundMessageId: cleanInboundId,
    answeredForInboundId,
    recoveryStatus,
    recoveredReply,
    nextRetryAt:
      recoveryStatus === 'pending' || recoveryStatus === 'processing'
        ? job?.nextRunAt || alert?.nextRetryAt || null
        : recoveryStatus === 'failed'
          ? job?.nextAvailabilityCheckAt || alert?.nextRetryAt || null
          : null,
    attempts: recoveryCycles,
    maxAttempts: maxRecoveryCycles,
    primaryAttempts,
    fallbackAttempts,
    totalAttempts,
    recoveryCycles,
    maxRecoveryCycles,
    latestAlert: alert,
  };
}


