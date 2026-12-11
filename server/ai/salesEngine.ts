import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  BUYING_STAGE_LABELS,
  COMMERCIAL_STATUS_LIST,
  CONSULTATIVE_SALES_STAGE_LABELS,
  CONVERSATION_LIFECYCLE_LABELS,
  DEFAULT_STYLE_GUIDE,
  FOLLOWUP_TRACKING_LABELS,
  MEDIA_PURPOSE_LABELS,
  PRICE_INVITATION_WITH_BONUS,
  PRIOR_EXPERIENCE_LABELS,
  buildPriceInvitationQuestion,
  hasConfiguredSpecialBonus,
  type AISalesTurnInput,
  type AISalesTurnResult,
  type BuyingStage,
  type CommercialStatus,
  type CtaEnrollmentPayload,
  type CustomerMemoryRecord,
  type GeminiAttemptLog,
  type InboundImageAnalysis,
  type InboundImageCategory,
  type PresentationSequenceItem,
  type PriorExperienceLevel,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
  type ResolvedPriceFlow,
  type SelectedMediaOutput,
} from '../../shared/types.ts';
import {
  extractExplicitCountryFromMessages,
  findProductPricesForCountry,
  formatCountryLabel,
  formatLocalDisplayWithCurrencyName,
  getCurrencyWords,
  hasCountryOrLocationCue,
  normalizeCountryValue,
} from '../../shared/countries.ts';
import { getServerSecrets } from '../config/env.ts';
import {
  buildImageInlineDataParts,
  buildMultimodalPromptInstruction,
  isPaymentReceiptHintInText,
  normalizeInboundImageCategory,
  resolveInboundImageInlineData,
  sanitizeVisualAnalysisText,
} from './imageAnalyzer.ts';
import {
  customerAskedAboutClassFormat,
  customerAskedAboutGuaranteeTrustOrRefund,
  customerAskedAboutInstallments,
  customerAskedAboutPriceOrPayment,
  customerAskedForCourseCover,
  customerExplicitlyAskedForLinkAgain,
  customerExplicitlyRequestsEnrollmentLink,
  hasPricePromoAndSevenDayGuarantee,
  isAffirmativeEnrollmentReply,
  isEnrollmentInvitationMessage,
  isEnrollmentRejectionOrHesitation,
  isPricePreQuestionMessage,
  validateMediaSelection,
  validateSalesReply,
  validateThreePartPresentation,
} from './validator.ts';
import {
  detectBuyingStage,
  detectExperienceFromMessages,
  extractCustomerCityFromMessages,
  extractCustomerNameFromMessages,
  isAskingPriorExperienceQuestion,
  isReturningGreetingOnly,
} from './customerMemory.ts';
import {
  CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
  hasAlreadySentAccessNotification,
  isExplicitCustomerPurchaseConfirmation,
} from './purchaseAccessNotification.ts';
import { isPostresEnVasoProduct } from './productResolver.ts';

import {
  classifyGeminiError,
  DEFAULT_GEMINI_CALL_TIMEOUT_MS,
  DEFAULT_GEMINI_RETRY_DELAYS_MS,
  executeWithGeminiRetries,
  FALLBACK_GEMINI_RETRY_DELAYS_MS,
  logSanitizedGeminiError,
  resolveGeminiRetryPolicy,
  summarizeModelAttemptsBreakdown,
  type SanitizedGeminiErrorLog,
} from './geminiRecovery.ts';
import { EXCLUSIVE_GEMINI_MODEL, resolveModelCandidateChain } from './modelResolver.ts';

const DEFAULT_PRIMARY_GEMINI_MODEL = EXCLUSIVE_GEMINI_MODEL;
const PRIMARY_RETRY_DELAYS_MS: readonly number[] = DEFAULT_GEMINI_RETRY_DELAYS_MS;
const FALLBACK_RETRY_DELAYS_MS: readonly number[] = FALLBACK_GEMINI_RETRY_DELAYS_MS;
const GEMINI_CALL_TIMEOUT_MS = DEFAULT_GEMINI_CALL_TIMEOUT_MS;

export interface GeminiRuntimeHooks {
  aiClientOverride?: Pick<GoogleGenAI, 'models'>;
  maxAttemptsPerModel?: number;
  retryDelaysMsOverride?: readonly number[];
  fallbackRetryDelaysMsOverride?: readonly number[];
  timeoutMsOverride?: number;
  skipModelListCache?: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  jitterFn?: () => number;
  onErrorLogged?: (entry: SanitizedGeminiErrorLog) => void;
}

let cachedApiKey = '';
let cachedClient: GoogleGenAI | null = null;

function getGeminiClient(hooks?: GeminiRuntimeHooks): Pick<GoogleGenAI, 'models'> | null {
  if (hooks?.aiClientOverride) {
    return hooks.aiClientOverride;
  }
  const { geminiApiKey } = getServerSecrets();
  if (!geminiApiKey || geminiApiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (cachedClient && cachedApiKey === geminiApiKey) {
    return cachedClient;
  }
  cachedApiKey = geminiApiKey;
  cachedClient = new GoogleGenAI({
    apiKey: geminiApiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedClient;
}

function resolveThinkingLevel(model: string): ThinkingLevel | undefined {
  const clean = model.trim().toLowerCase();
  if (
    clean === 'gemini-3.1-flash-lite' ||
    clean === 'gemini-3.5-flash-lite' ||
    /^gemini-3(?:\.\d+)?-flash-lite$/i.test(clean)
  ) {
    return ThinkingLevel.MINIMAL;
  }
  if (clean.startsWith('gemini-4-') || clean.startsWith('gemini-3')) {
    return ThinkingLevel.LOW;
  }
  return undefined;
}

function isFastLiteModelName(model: string): boolean {
  const clean = model.trim().toLowerCase();
  return /^gemini-(?:3(?:\.\d+)?|2\.5)-flash-lite$/.test(clean);
}

const INTERACTIVE_LITE_CALL_TIMEOUT_MS = 22_000;
const INTERACTIVE_STANDARD_CALL_TIMEOUT_MS = 24_000;
const INTERACTIVE_MAX_RETRY_WAIT_PER_MODEL_MS = 12_000;

function resolveInteractiveCallConfig(
  model: string,
  hasImages: boolean,
  hooks?: GeminiRuntimeHooks,
): {
  timeoutMs: number;
  maxTimeoutRetries: number;
  maxTotalRetryWaitMs?: number;
} {
  if (hooks?.timeoutMsOverride !== undefined) {
    return {
      timeoutMs: hooks.timeoutMsOverride,
      maxTimeoutRetries: 1,
      maxTotalRetryWaitMs: undefined,
    };
  }
  const fastLite = isFastLiteModelName(model);
  return {
    timeoutMs:
      fastLite && !hasImages
        ? INTERACTIVE_LITE_CALL_TIMEOUT_MS
        : INTERACTIVE_STANDARD_CALL_TIMEOUT_MS,
    maxTimeoutRetries: 1,
    maxTotalRetryWaitMs: hooks?.sleepFn ? undefined : INTERACTIVE_MAX_RETRY_WAIT_PER_MODEL_MS,
  };
}

function summarizeAttemptsTimings(
  attemptsLog: GeminiAttemptLog[],
  totalAiElapsedMs: number,
  validatorMs: number,
): { geminiMs: number; validatorMs: number; retryWaitMs: number; retriesCount: number } {
  const retryWaitMs = attemptsLog.reduce((sum, a) => sum + (a.waitMsBeforeRetry || 0), 0);
  const retriesCount = attemptsLog.filter((a) => !a.ok).length;
  const geminiMs = Math.max(0, Math.round(totalAiElapsedMs - validatorMs - retryWaitMs));
  return {
    geminiMs,
    validatorMs: Math.round(validatorMs),
    retryWaitMs: Math.round(retryWaitMs),
    retriesCount,
  };
}

function summarizeAttemptModelsTelemetry(
  attemptsLog: GeminiAttemptLog[],
  _primaryModel?: string,
  _fallbackModel?: string,
): {
  attemptedModels: string[];
  fallbackTriggered: boolean;
  retryAfterMs?: number;
  lastModelUsed?: string;
  primaryAttempts: number;
  fallbackAttempts: number;
} {
  const breakdown = summarizeModelAttemptsBreakdown({
    attemptsLog,
    primaryModel: EXCLUSIVE_GEMINI_MODEL,
    fallbackModel: undefined,
  });
  let maxRetryAfterMs: number | undefined;
  const fallbackTriggered = false;

  for (const entry of attemptsLog) {
    if (typeof entry.retryAfterMs === 'number' && Number.isFinite(entry.retryAfterMs)) {
      maxRetryAfterMs =
        maxRetryAfterMs === undefined
          ? entry.retryAfterMs
          : Math.max(maxRetryAfterMs, entry.retryAfterMs);
    }
  }

  return {
    attemptedModels: breakdown.attemptedModels,
    fallbackTriggered,
    primaryAttempts: breakdown.primaryAttempts,
    fallbackAttempts: breakdown.fallbackAttempts,
    ...(maxRetryAfterMs !== undefined ? { retryAfterMs: maxRetryAfterMs } : {}),
    ...(breakdown.lastModelUsed ? { lastModelUsed: breakdown.lastModelUsed } : {}),
  };
}

async function runCandidateModelsWithFallback<T>(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  scope: string;
  primaryModel?: string;
  fallbackModel?: string;
  preferredFirstModel?: string;
  maxAttemptsPerModel?: number;
  attemptsLog?: GeminiAttemptLog[];
  hooks?: GeminiRuntimeHooks;
  runForModel: (
    model: string,
    delaysMs: readonly number[],
    maxAttempts: number,
    usedFallbackModel: boolean,
    deferConsoleErrorOnFailover: boolean,
  ) => Promise<T>;
}): Promise<{ raw: T; modelUsed: string }> {
  const {
    ai,
    scope,
    primaryModel,
    fallbackModel,
    maxAttemptsPerModel,
    attemptsLog,
    hooks,
    runForModel,
  } = params;
  const policy = resolveGeminiRetryPolicy({
    maxAttemptsPerModel: hooks?.maxAttemptsPerModel ?? maxAttemptsPerModel,
  });

  const chain = await resolveModelCandidateChain({
    ai,
    primaryModel: primaryModel || EXCLUSIVE_GEMINI_MODEL,
    fallbackModel,
    skipModelListCache: hooks?.skipModelListCache || Boolean(hooks?.aiClientOverride),
    timeoutMs: hooks?.timeoutMsOverride,
  });

  const orderedCandidates = chain.candidates.filter(
    (c) => c.toLowerCase() === EXCLUSIVE_GEMINI_MODEL,
  );
  if (orderedCandidates.length === 0) {
    const unavailableReason =
      chain.skippedModels.find((s) => s.model.toLowerCase() === EXCLUSIVE_GEMINI_MODEL)?.reason ||
      `El modelo exclusivo ${EXCLUSIVE_GEMINI_MODEL} no está disponible en la API de Gemini.`;
    const err = new Error(unavailableReason) as Error & { status?: number };
    err.status = 404;
    logSanitizedGeminiError({
      scope,
      model: EXCLUSIVE_GEMINI_MODEL,
      classification: classifyGeminiError(err),
      logger: hooks?.onErrorLogged,
    });
    throw err;
  }

  let lastError: unknown;
  for (let i = 0; i < orderedCandidates.length; i++) {
    const model = orderedCandidates[i];
    const usedFallbackModel = false;
    const hasMoreCandidates = i < orderedCandidates.length - 1;
    const rawDelays =
      hooks?.retryDelaysMsOverride ?? policy.primaryDelaysMs ?? PRIMARY_RETRY_DELAYS_MS;
    const usedSoFarForModel = (attemptsLog || []).filter((a) => a.model === model).length;
    const remainingForModel = Math.max(0, policy.maxAttemptsPerModel - usedSoFarForModel);
    if (remainingForModel <= 0) {
      continue;
    }
    const maxAttempts = remainingForModel;
    const delaysMs = rawDelays.slice(0, Math.max(0, maxAttempts - 1));

    try {
      const raw = await runForModel(
        model,
        delaysMs,
        maxAttempts,
        usedFallbackModel,
        hasMoreCandidates && !hooks?.onErrorLogged,
      );
      return { raw, modelUsed: model };
    } catch (err) {
      lastError = err;
      const classification = classifyGeminiError(err);
      if (classification.errorType === 'AUTH_ERROR') {
        if (hasMoreCandidates && !hooks?.onErrorLogged) {
          logSanitizedGeminiError({ scope, model, classification });
        }
        throw err;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError || 'GEMINI_UNAVAILABLE'));
}

export function detectDeterministicOptOut(messages: string[]): boolean {
  const joined = messages.join(' ').toLowerCase();
  const patterns = [
    /\bno\s+(?:me\s+)?escrib(?:as|an)\s+m[aá]s\b/,
    /\bno\s+quiero\s+(?:recibir\s+)?m[aá]s\s+mensajes\b/,
    /\bdej(?:a|en)\s+de\s+(?:escribirme|enviarme|mandarme)\b/,
    /\bdar(?:me)?\s+de\s+baja\b/,
    /\bqu[ií]tame\s+de\s+la\s+lista\b/,
    /\bno\s+me\s+contacten\b/,
    /^\s*(stop|baja|cancelar|unsubscribe)\s*[.!]*\s*$/i,
  ];
  return patterns.some((rx) => rx.test(joined));
}

function formatTextField(label: string, value: string | undefined): string {
  const trimmed = (value || '').trim();
  return `- ${label}: ${trimmed ? trimmed : '[PENDIENTE DE CONFIGURAR — NO INVENTAR NI ASUMIR]'}`;
}

function formatListField(label: string, items: string[]): string {
  const clean = (items || []).map((s) => s.trim()).filter(Boolean);
  return `- ${label}: ${clean.length > 0 ? clean.join(' | ') : '[PENDIENTE DE CONFIGURAR — NO INVENTAR NI ASUMIR]'}`;
}

function formatPriceField(label: string, value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) {
    return `- ${label}: [PENDIENTE DE CONFIGURAR — NO INVENTAR NI ASUMIR]`;
  }
  const curr = currency.trim();
  return `- ${label}: ${value}${curr ? ` ${curr}` : ''}`;
}

function buildProductContext(
  product: ProductSheet,
  options?: { compactDiscovery?: boolean },
): string {
  const isPostres = isPostresEnVasoProduct(product);
  const hasPreviousPrice =
    typeof product.previousPrice === 'number' &&
    Number.isFinite(product.previousPrice) &&
    product.previousPrice > 0;
  const prevFormatted = hasPreviousPrice
    ? `US$ ${product.previousPrice!.toFixed(2)} dólares`
    : '[PENDIENTE DE CONFIGURAR]';

  const headerLine = isPostres
    ? `FICHA OFICIAL DEL PRODUCTO ACTIVO (llámalo *curso de postres en vaso*, NO "${product.name}" salvo que pidan título exacto):`
    : `FICHA OFICIAL DEL PRODUCTO ("${product.name}" — usa SOLO estos datos):`;

  const lines: string[] = [headerLine];
  const unconfigured: string[] = [];

  const pushText = (label: string, val: string | undefined, keepIfEmpty = false) => {
    const trimmed = (val || '').trim();
    if (trimmed) {
      lines.push(`- ${label}: ${trimmed}`);
    } else if (keepIfEmpty) {
      lines.push(`- ${label}: [PENDIENTE DE CONFIGURAR]`);
    } else {
      unconfigured.push(label);
    }
  };
  const pushList = (label: string, items: string[]) => {
    const clean = (items || []).map((s) => s.trim()).filter(Boolean);
    if (clean.length > 0) {
      lines.push(`- ${label}: ${clean.join(' | ')}`);
    } else {
      unconfigured.push(label);
    }
  };

  pushText(
    isPostres ? 'Título interno' : 'Nombre oficial',
    product.name,
    true,
  );
  pushText('Descripción', product.description, true);
  lines.push(formatPriceField('Precio USD actual', product.price, product.currency || 'USD'));
  lines.push(`- Precio anterior USD (previous_price): ${prevFormatted}`);

  if (!options?.compactDiscovery) {
    pushList('Beneficios', product.benefits);
    pushList('Características', product.features);
    pushText('Contenido del curso', product.courseContent);
    pushList('Módulos', product.modules);
    pushList('Bonos incluidos', product.bonuses);
    pushText('Garantía', product.guarantee);
    pushText('Público objetivo', product.targetAudience);
    pushList('Preguntas frecuentes', product.faq);
    pushList('Objeciones habituales', product.objections);
    pushList('Testimonios autorizados', product.testimonials);
    pushText('Promociones vigentes (active_promotions)', product.activePromotions);
    pushText('Enlace oficial Hotmart', product.affiliateLink);
    pushText('Información adicional', product.extraInfo);
  } else {
    pushList('Beneficios', product.benefits);
    pushText('Garantía', product.guarantee);
    pushText('Público objetivo', product.targetAudience);
  }

  if (unconfigured.length > 0) {
    lines.push(
      `- Campos sin configurar ([PENDIENTE DE CONFIGURAR — NO INVENTAR NI ASUMIR]): ${unconfigured.join(', ')}`,
    );
  }

  return lines.join('\n');
}

function historyAlreadyListedBonuses(
  history: AISalesTurnInput['history'],
  product: ProductSheet,
): boolean {
  const aiMessages = history.filter((m) => m.direction === 'saliente' && m.sender === 'ia');
  if (aiMessages.some((m) => m.body.includes('🎁'))) {
    return true;
  }
  const bonuses = (product.bonuses || []).map((b) => b.trim().toLowerCase()).filter(Boolean);
  if (bonuses.length >= 2) {
    const joinedAi = aiMessages.map((m) => m.body.toLowerCase()).join('\n');
    const matchedCount = bonuses.filter((b) => joinedAi.includes(b.slice(0, 18))).length;
    if (matchedCount >= 2) return true;
  }
  return false;
}

export function didCustomerAskAboutPriceInConversation(
  history: AISalesTurnInput['history'],
  latestMessages: string[],
): boolean {
  if (customerAskedAboutPriceOrPayment(latestMessages)) {
    return true;
  }
  const inboundBodies = history
    .filter((m) => m.direction === 'entrante')
    .map((m) => m.body);
  return customerAskedAboutPriceOrPayment(inboundBodies);
}

export function isWaitingForPriceOfferAnswer(history: AISalesTurnInput['history']): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.direction === 'saliente' && msg.sender === 'ia') {
      return isPricePreQuestionMessage(msg.body);
    }
  }
  return false;
}

export function isWaitingForEnrollmentAnswer(history: AISalesTurnInput['history']): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.direction === 'entrante') {
      return false;
    }
    if (msg.direction === 'saliente' && msg.body.trim()) {
      if (msg.sender !== 'ia') return false;
      return isEnrollmentInvitationMessage(msg.body);
    }
  }
  return false;
}

export function buildEnrollmentClosingMessage(affiliateLink: string): string {
  const cleanLink = affiliateLink.trim();
  return [
    '¡Excelente! 😍🎉',
    '¡Vamos a hacer tu inscripción!',
    'Aquí tienes el enlace para acceder al curso y realizar tu inscripción de forma segura mediante Hotmart:',
    `🔗 ${cleanLink}`,
    'Una vez dentro, podrás consultar los métodos de pago disponibles en tu país.',
    '¡Estoy aquí para ayudarte si tienes alguna duda durante el proceso! ❤️',
  ].join('\n\n');
}

function resolveCtaFooterText(guarantee: string | undefined): string | undefined {
  const clean = (guarantee || '').trim();
  if (!clean) return undefined;
  if (/7\s*d[ií]as/i.test(clean)) return 'Garantía de 7 días';
  return clean.slice(0, 60);
}

function buildCtaEnrollmentPayload(
  input: Pick<AISalesTurnInput, 'product' | 'linkAlreadySent' | 'linkButtonMedia'>,
  bodyText: string,
  linkIncluded: boolean,
): CtaEnrollmentPayload | null {
  const authorizedLink = input.product.affiliateLink.trim();
  if (!linkIncluded || !authorizedLink) return null;
  const includeImage =
    !input.linkAlreadySent &&
    Boolean(input.linkButtonMedia?.isActive && input.linkButtonMedia?.imageUrl.trim());
  return {
    headerMediaId: includeImage ? input.linkButtonMedia?.id : undefined,
    headerImageUrl: includeImage ? input.linkButtonMedia?.imageUrl.trim() : undefined,
    bodyText,
    footerText: resolveCtaFooterText(input.product.guarantee),
    buttonDisplayText: 'Inscribirme ahora',
    buttonUrl: authorizedLink,
  };
}

export function isPriceOfferRejection(latestCustomerMessages: string[]): boolean {
  const joined = latestCustomerMessages.join(' ').trim();
  if (!joined) return false;
  if (detectDeterministicOptOut(latestCustomerMessages)) return true;
  if (
    /^(?:no(?:\s+gracias|\s+por\s+ahora|\s+ahorita|\s+todav[ií]a|\s+me\s+interesa)?|por\s+ahora\s+no|ahora\s+no|ahorita\s+no|luego|despu[eé]s|m[aá]s\s+tarde|tal\s+vez\s+(?:despu[eé]s|luego)|todav[ií]a\s+no|no\s+quiero(?:\s+saber(?:\s+el\s+precio)?)?)[\s!.,?]*$/i.test(
      joined,
    )
  ) {
    return true;
  }
  return /\b(?:no\s+gracias|no\s+me\s+interesa|por\s+ahora\s+no|ahora\s+no|no\s+quiero\s+saber(?:\s+el\s+precio)?|no\s+me\s+cuentes)\b/i.test(
    joined,
  );
}

export function didUnansweredPricePreQuestionHappen(
  history: AISalesTurnInput['history'],
): boolean {
  let lastInboundIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].direction === 'entrante') {
      lastInboundIdx = i;
      break;
    }
  }
  const trailing = history.slice(lastInboundIdx + 1);
  let sawPreQuestion = false;
  for (const msg of trailing) {
    if (msg.direction !== 'saliente' || msg.sender !== 'ia') continue;
    if (isPricePreQuestionMessage(msg.body)) {
      sawPreQuestion = true;
    } else if (sawPreQuestion && /\b(?:promoci[oó]n|d[oó]lares|US\s*\$)\b/i.test(msg.body)) {
      sawPreQuestion = false;
    }
  }
  return sawPreQuestion;
}

export function splitPriceGuaranteeClosingSteps(
  text: string,
  guaranteeMedia: SelectedMediaOutput | null,
): PresentationSequenceItem[] | null {
  if (!guaranteeMedia || guaranteeMedia.purpose !== 'garantia') {
    return null;
  }
  const clean = (text || '').replace(/\r\n/g, '\n').trim();
  if (!clean || !hasPricePromoAndSevenDayGuarantee(clean)) {
    return null;
  }

  const rawParagraphs = clean
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const guaranteeLineRx = /\b(?:7\s*d[ií]as\s+de\s+garant[ií]a|garant[ií]a\s+de\s+7\s*d[ií]as)\b/i;

  const blocks: string[] = [];
  let passedGuarantee = false;
  for (const para of rawParagraphs) {
    const subLines = para
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const hasGuaranteeLine = subLines.some((l) => guaranteeLineRx.test(l.replace(/\*/g, '')));
    if (subLines.length > 1 && (hasGuaranteeLine || passedGuarantee)) {
      for (const line of subLines) {
        if (guaranteeLineRx.test(line.replace(/\*/g, ''))) {
          passedGuarantee = true;
        }
        blocks.push(line);
      }
    } else {
      if (guaranteeLineRx.test(para.replace(/\*/g, ''))) {
        passedGuarantee = true;
      }
      blocks.push(para);
    }
  }

  // Handle rare case where guarantee sentence and closing question were placed in one single line
  const expandedBlocks: string[] = [];
  for (const block of blocks) {
    const plain = block.replace(/\*/g, '');
    if (
      guaranteeLineRx.test(plain) &&
      /\?/.test(block) &&
      /(?:¡No\s+dejes\s+pasar|¿)/i.test(block)
    ) {
      const splitIdx = block.search(/\s+(?=¡No\s+dejes\s+pasar|¿)/i);
      if (splitIdx > 0) {
        const before = block.slice(0, splitIdx).trim();
        const after = block.slice(splitIdx).trim();
        if (before && after && guaranteeLineRx.test(before.replace(/\*/g, ''))) {
          expandedBlocks.push(before, after);
          continue;
        }
      }
    }
    expandedBlocks.push(block);
  }

  const guaranteeIdx = expandedBlocks.findIndex((b) =>
    guaranteeLineRx.test(b.replace(/\*/g, '')),
  );
  if (guaranteeIdx <= 0) {
    return null;
  }

  const promoPriceText = expandedBlocks.slice(0, guaranteeIdx).join('\n\n').trim();
  const guaranteeText = expandedBlocks[guaranteeIdx].trim();
  const duplicateGuaranteeRx =
    /\b(?:(?:7|siete)\s*d[ií]as(?:\s+de\s+garant[ií]a)?|garant[ií]a(?:\s+incondicional)?(?:\s+de\s+(?:7|siete)\s*d[ií]as)?|probar(?:lo)?\s+con\s+(?:total\s+)?tranquilidad)\b/i;
  const closingParts: string[] = [];
  for (const rawBlock of expandedBlocks.slice(guaranteeIdx + 1)) {
    const pieces = rawBlock
      .split(/(?<=[.!?])\s+|(?=[¡¿])/)
      .map((s) => s.trim())
      .filter(Boolean);
    const kept = pieces.filter((p) => !duplicateGuaranteeRx.test(p.replace(/\*/g, '')));
    if (kept.length > 0) {
      closingParts.push(kept.join(' '));
    }
  }
  const closingText =
    closingParts.join('\n\n').trim() ||
    '¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?';

  if (!promoPriceText || !guaranteeText || !closingText) {
    return null;
  }

  // La imagen oficial de garantía se envía SIEMPRE sin caption para no repetir la garantía debajo de la imagen
  const safeGuaranteeMedia: SelectedMediaOutput = {
    ...guaranteeMedia,
    caption: '',
  };

  return [
    { text: promoPriceText, media: null },
    { text: guaranteeText, media: safeGuaranteeMedia },
    { text: closingText, media: null },
  ];
}

function buildAvailableMediaSection(
  availableMedia?: ProductMediaRecord[],
  maxMediaForTurn?: number,
  guaranteeResendMedia?: ProductMediaRecord | null,
  allowGuaranteeResend?: boolean,
  productId?: string,
  suppressForTurn?: boolean,
): string {
  if (suppressForTurn) {
    return `IMÁGENES: En este turno NO corresponde enviar imágenes; deja selectedMediaIds = [].`;
  }

  const cleanProductId = (productId || '').trim();
  const baseActive = (availableMedia || []).filter(
    (m) =>
      m.isActive &&
      m.imageUrl.trim() &&
      m.purpose !== 'enlace' &&
      (!cleanProductId || !m.productId || m.productId === cleanProductId),
  );
  const activeList =
    allowGuaranteeResend &&
    guaranteeResendMedia?.isActive &&
    guaranteeResendMedia.imageUrl.trim() &&
    !baseActive.some((m) => m.id === guaranteeResendMedia.id)
      ? [...baseActive, guaranteeResendMedia]
      : baseActive;

  const baseLimit = maxMediaForTurn ?? (activeList.length > 0 ? 3 : 0);
  const effectiveTurnLimit = Math.max(
    0,
    Math.min(3, allowGuaranteeResend && activeList.length > 0 ? Math.max(1, baseLimit) : baseLimit),
  );
  if (activeList.length === 0 || effectiveTurnLimit === 0) {
    return `IMÁGENES: No hay imágenes elegibles en este turno. Deja selectedMediaIds = [] y NO prometas ni describas imágenes.`;
  }

  const hasCertificado = activeList.some((m) => m.purpose === 'certificado');
  const catalogLines = activeList
    .map(
      (m) =>
        `  * id: "${m.id}" | purpose: "${m.purpose}" (${MEDIA_PURPOSE_LABELS[m.purpose]}) | título interno: "${m.title}" | cuándo enviar: "${m.whenToSend || 'según criterio general'}" | caption guardado: ${m.purpose === 'garantia' ? '(vacío — la imagen de garantía se envía siempre sin texto debajo)' : m.caption.trim() ? `"${m.caption.trim()}"` : '(vacío — se enviará sin texto)'}`,
    )
    .join('\n');

  return `HERRAMIENTA DE IMÁGENES DISPONIBLES (MÁXIMO ${effectiveTurnLimit} IMAGEN(ES) EN ESTE TURNO · LÍMITE TOTAL 3 POR CONVERSACIÓN):
Catálogo real y autorizado de imágenes activas disponibles para este cliente (nunca repitas una imagen ya enviada salvo reenvío de garantía solicitado por el cliente):
${catalogLines}

CRITERIOS ESTRICTOS PARA DECIDIR QUÉ IMÁGENES ENVIAR EN ESTE TURNO (selectedMediaIds es un arreglo de 0 a ${effectiveTurnLimit} IDs en orden de envío):
- Presentación del curso (primer mensaje informativo o cuando piden info / qué incluye):
  * Envía "portada" primero y, a continuación, "bonos" en selectedMediaIds SIEMPRE que tu respuesta (replyText) mencione los bonos y ambas estén disponibles arriba: ["<id_portada>", "<id_bonos>"] (respetando el límite de ${effectiveTurnLimit} en este turno).
- "garantia":
  * Se envía AUTOMÁTICAMENTE sin texto debajo justo después de presentar los *7 días de garantía* dentro del mensaje de precio/promoción (el sistema inserta la imagen oficial de garantía antes de la pregunta de cierre).
  * Menciona los *7 días de garantía* UNA sola vez antes de enviar la imagen (ejemplo: "Además tienes *7 días de garantía* para probarlo con tranquilidad ✅"). PROHIBIDO volver a mencionar la garantía o "probarlo con tranquilidad" después de la imagen o en un segundo mensaje.
  * También envíala si el CLIENTE pregunta en su mensaje actual por la garantía, si es confiable, qué pasa si no le gusta o pide reembolso/devolución (si está disponible o corresponde reenvío).
  * PROHIBIDO usar "portada" o "bonos" en lugar de la imagen de garantía.
- "postres":
  * Envíala ÚNICAMENTE si el CLIENTE pide o quiere ver cómo quedan los postres.
- "bonos" (fuera de la presentación):
  * Cuando pregunten qué incluye o duden por el precio (si no se envió ya antes).
- "certificado": ${hasCertificado ? 'SOLO cuando pregunten por certificado; usa el id activo listado arriba.' : 'NO existe ninguna imagen activa con purpose = "certificado", por lo tanto NO envíes imagen si preguntan por certificado.'}
- "clases_en_vivo" / "otro": según su campo "cuándo enviar".
- Si no corresponde enviar ninguna imagen en este turno, deja selectedMediaIds = [].
- PROHIBIDO repetir un ID en el mismo turno o inventar IDs/URLs externas.

NATURALIDAD OBLIGATORIA AL ENVIAR IMÁGENES:
1. Tu respuesta (replyText) va PRIMERO en la conversación como un mensaje normal de un vendedor humano. Las imágenes elegidas se enviarán automáticamente después en el orden exacto de selectedMediaIds.
2. El sistema usará el caption guardado en product_media.caption (y enviará las imágenes de "bonos" y "garantia" siempre sin texto debajo). Tú NO redactas, amplías ni reescribes el caption.
3. Está PROHIBIDO usar en replyText frases como: "te comparto", "te envío", "te adjunto", "te mando", "aquí tienes la imagen", "la portada", "el collage", "la imagen de la garantía", "esta imagen", "este gráfico" o cualquier texto que anuncie o describa el archivo.
4. Ejemplo correcto: replyText = "El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero y empezar tu propio negocio 😊" y selectedMediaIds = ["<id_portada>", "<id_bonos>"].`;
}

function buildCustomerPricingSection(
  product: ProductSheet,
  customerCountry?: string,
  productPrices?: ProductPriceRecord[],
  options?: { compactNoPromoTemplates?: boolean },
): string {
  const knownCountry = (customerCountry || '').trim();
  const hasCurrentPrice = product.price !== null && Number.isFinite(product.price) && product.price > 0;
  const usdPriceStr = hasCurrentPrice ? String(product.price) : '[PRECIO PENDIENTE]';
  const hasPreviousPrice =
    typeof product.previousPrice === 'number' &&
    Number.isFinite(product.previousPrice) &&
    product.previousPrice > 0;
  const promoText = (product.activePromotions || '').trim();
  const hasActivePromotion = promoText.length > 0;

  const prevTwoDecimals = hasPreviousPrice ? product.previousPrice!.toFixed(2) : '';

  const allPrices = productPrices || [];
  const localPrices = knownCountry ? findProductPricesForCountry(knownCountry, allPrices) : [];
  const countryIsUsd =
    localPrices.length > 0 &&
    localPrices.every((lp) => lp.currency.trim().toUpperCase() === 'USD');

  const formatLocalCurrentWithEquiv = (lp: ProductPriceRecord): string => {
    if (lp.currency.trim().toUpperCase() === 'USD') {
      return `por solo *${usdPriceStr} dólares*`;
    }
    const fullLocal = formatLocalDisplayWithCurrencyName(lp);
    return `por solo *${fullLocal}* (equivale a ${usdPriceStr} dólares)`;
  };

  const formatLocalStandaloneWithEquiv = (lp: ProductPriceRecord): string => {
    if (lp.currency.trim().toUpperCase() === 'USD') {
      return `*${usdPriceStr} dólares*`;
    }
    const fullLocal = formatLocalDisplayWithCurrencyName(lp);
    return `*${fullLocal}* (equivale a ${usdPriceStr} dólares)`;
  };

  let promoRulesBlock = '';
  if (hasPreviousPrice && hasActivePromotion) {
    if (options?.compactNoPromoTemplates) {
      promoRulesBlock = `REGLAS DE PRECIO Y PROMOCIÓN:
- active_promotions: "${promoText}" | previous_price: US$ ${prevTwoDecimals} dólares | usa "ahora" (nunca "hoy").
- Garantía: mencionar *7 días de garantía* máximo 1 vez si corresponde; precio anterior siempre "US$ ${prevTwoDecimals} dólares".`;
    } else {
      promoRulesBlock = `REGLAS DE PROMOCIÓN Y PRECIO ANTERIOR (active_promotions + previous_price activos):
- active_promotions: "${promoText}"
- previous_price (SIEMPRE "US$ ${prevTwoDecimals} dólares"): US$ ${prevTwoDecimals} dólares | usa SIEMPRE "ahora" y NUNCA "hoy".
- BLOQUE COMPLETO (Mensaje 3 directo o al aceptar conocer precios; separa párrafos y máx. 5 emojis):
  🎉 *¡Tenemos una promoción especial para ti!*

  🔥 Ahora puedes conseguirlo ${
    knownCountry && localPrices.length > 0
      ? formatLocalCurrentWithEquiv(localPrices[0])
      : `por solo *${usdPriceStr} dólares*`
  }.

  Antes tenía un precio de US$ ${prevTwoDecimals} dólares, pero ahora puedes aprovechar este precio promocional 😍

  Además tienes *7 días de garantía* para probarlo con tranquilidad ✅

  ¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?
- GARANTÍA ÚNICA: menciona los *7 días de garantía* UNA sola vez (no repitas garantía después).
- PREGUNTA SUELTA DE PRECIO (SIN saludo previo ni garantía aparte — máximo 2 líneas en total):
  Línea 1: "🔥 Ahora está en promoción: ${
    knownCountry && localPrices.length > 0
      ? formatLocalStandaloneWithEquiv(localPrices[0])
      : `*${usdPriceStr} dólares*`
  }. Antes costaba US$ ${prevTwoDecimals} dólares 😍"
  Línea 2: una pregunta corta${knownCountry && (localPrices.length === 0 || countryIsUsd) ? ' (aclara brevemente que al inscribirse lo verá en su moneda)' : ''}.
- Si el país NO está en product_prices o es USD, NO uses "equivale a": di "por solo *${usdPriceStr} dólares*". No menciones fechas límite/cupos salvo que active_promotions los indique.`;
    }
  } else if (hasActivePromotion) {
    promoRulesBlock = `REGLAS DE PROMOCIÓN: active_promotions="${promoText}" (sin precio anterior). Usa "ahora" (nunca "hoy") y sin fechas/cupos falsos.`;
  } else if (hasPreviousPrice) {
    promoRulesBlock = `PRECIO ANTERIOR: US$ ${prevTwoDecimals} dólares (sin active_promotions; no inventes fechas/cupos ni frases promocionales).`;
  } else {
    promoRulesBlock = `SIN PROMOCIÓN NI PRECIO ANTERIOR: da únicamente el precio actual (y garantía de 7 días si corresponde).`;
  }

  if (knownCountry && localPrices.length > 0 && !countryIsUsd) {
    const primaryFullLocal = formatLocalDisplayWithCurrencyName(localPrices[0]);
    const localLines = localPrices
      .map(
        (lp) =>
          `  * ${lp.countryName} (${lp.countryCode}) | display_text EXACTO: "${lp.displayText}" | formato obligatorio: "*${formatLocalDisplayWithCurrencyName(lp)}*"`,
      )
      .join('\n');

    return `${promoRulesBlock}

PRECIO PARA EL PAÍS DEL CLIENTE (${formatCountryLabel(knownCountry)}):
${localLines}
- Cita SIEMPRE "*${primaryFullLocal}*" tal cual (sin reformatear/redondear). Habla directo (sin "el precio para ${localPrices[0].countryName} es de" ni "al ingresar al checkout"). Solo cifras permitidas: "*${primaryFullLocal}*", ${hasCurrentPrice ? `${usdPriceStr} dólares` : 'USD ficha'}${hasPreviousPrice ? ` y US$ ${prevTwoDecimals} dólares` : ''}.`;
  }

  if (knownCountry) {
    return `${promoRulesBlock}

PRECIO PARA ${formatCountryLabel(knownCountry)}:
- ${
      countryIsUsd
        ? `Moneda USD: NO uses "equivale a"; di directamente "por solo *${usdPriceStr} dólares*".`
        : `Sin precio local en product_prices: NO uses "equivale a" ni inventes moneda local; usa *${usdPriceStr} dólares*${hasPreviousPrice && hasActivePromotion ? '' : ' y aclara: "Al inscribirte lo verás en tu moneda."'}`
    }`;
  }

  const catalogHint =
    allPrices.length > 0
      ? `Precios en product_prices (solo si confirma país sin ambigüedad):\n${allPrices
          .map(
            (lp) =>
              `  * ${lp.countryName} (${lp.countryCode}): "*${formatLocalDisplayWithCurrencyName(lp)}*"`,
          )
          .join('\n')}`
      : 'Sin precios locales en product_prices.';

  if (allPrices.length > 0) {
    return `PRECIO (PAÍS AÚN NO CONFIRMADO):
- Identifica el país antes de dar precio local o promocional convertido (si da ciudad ambigua, marca cityCountryAmbiguous = true y pregunta su país).
- Si pide precio sin país confirmado y aún no menciona país en este turno, pregúntale primero amablemente desde qué país nos escribe ("¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles") SIN adelantar el precio todavía. Nunca deduzcas país por nombre, teléfono o moneda.
${catalogHint}

${promoRulesBlock}`;
  }

  return `${promoRulesBlock}

PRECIO (PAÍS AÚN NO CONFIRMADO):
- Identifica el país antes de dar precio local convertido (si da ciudad ambigua, marca cityCountryAmbiguous = true y pregunta su país).
- Si pide precio sin país confirmado, puedes dar el precio en dólares o preguntar desde qué país escribe. Nunca deduzcas país por nombre, teléfono o moneda.
${catalogHint}`;
}

function buildInstallmentsSection(
  customerCountry?: string,
  linkAlreadySent?: boolean,
  includeFullPeruTable = true,
): string {
  const normalizedCountry = normalizeCountryValue(customerCountry);

  if (normalizedCountry && normalizedCountry !== 'PE' && !includeFullPeruTable) {
    return `REGLA OBLIGATORIA DE PAGOS EN CUOTAS SEGÚN EL PAÍS (${formatCountryLabel(normalizedCountry)} confirmado — SIN CUOTAS CONFIRMADAS PARA ESTE PAÍS):
- Sí puede haber cuotas según país y métodos de Hotmart (NO uses las cuotas de Perú, no inventes cifras/intereses ni vuelvas a preguntar el país).
- ${
      linkAlreadySent
        ? 'Si pregunta por cuotas, indícale revisar las alternativas disponibles en el enlace de inscripción ya enviado.'
        : 'Si pregunta por cuotas, indícale que al ingresar al enlace de inscripción Hotmart mostrará las alternativas de pago y cuotas disponibles para su país.'
    }`;
  }

  if (!normalizedCountry && !includeFullPeruTable) {
    return `REGLA OBLIGATORIA DE PAGOS EN CUOTAS SEGÚN EL PAÍS:
- Sí puede pagarse en cuotas según país y Hotmart (nunca digas que es un solo pago obligatorio ni inventes cuotas; NO uses las cuotas de Perú en otros países). Si pregunta por cuotas o pagos sin país confirmado, pregunta primero su país naturalmente.`;
  }

  const commonRules = `REGLA OBLIGATORIA DE PAGOS EN CUOTAS SEGÚN EL PAÍS:
- Sí puede pagarse en cuotas según país y métodos de Hotmart (NUNCA digas "solo en una exhibición" ni inventes cuotas/intereses; NO extrapoles cuotas de Perú a otros países).
- SOLO CHECKOUT PERÚ: 2 cuotas de S/ 35.00, 3 cuotas de S/ 23.33, 11 cuotas de S/ 6.36 o 12 cuotas de S/ 5.83 (total *S/ 70.00 soles*).`;

  if (normalizedCountry === 'PE') {
    return `${commonRules}
- PERÚ CONFIRMADO (NO vuelvas a preguntar país): si pregunta por cuotas, comparte las opciones confirmadas de Perú arriba; ${
      linkAlreadySent
        ? 'recuérdale revisarlas en el enlace ya recibido.'
        : 'aclara que podrá elegir su opción en el enlace de Hotmart.'
    }`;
  }

  if (normalizedCountry) {
    return `${commonRules}
- ${formatCountryLabel(normalizedCountry)} CONFIRMADO — SIN CUOTAS CONFIRMADAS PARA ESTE PAÍS (NO vuelvas a preguntar país; NO uses las cuotas de Perú): explica que puede tener cuotas según su país y dirígelo al enlace de inscripción${linkAlreadySent ? ' ya enviado' : ''} para que Hotmart le muestre sus alternativas disponibles.`;
  }

  return `${commonRules}
- PAÍS AÚN NO CONFIRMADO: si pregunta por pagos/cuotas sin indicar país o ciudad inequívoca, pregunta primero: "¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles". Si indica Perú, usa las cifras de Perú; si indica otro país, dirígelo al enlace de inscripción para consultar las opciones de su país.`;
}

interface ConsultativeTurnFlags {
  customerAskedPrice: boolean;
  answeringPriceOffer: boolean;
  answeringEnrollmentOffer: boolean;
  isReturningGreeting: boolean;
  purchaseReported: boolean;
  isConsultativeDiscoveryTurn: boolean;
  missingIdentityField: 'name' | 'city' | null;
  justCompletedExperienceDiscovery: boolean;
  experienceLevel: PriorExperienceLevel;
  experienceDetails: string;
  motivation: string;
}

function buildCustomerMemoryPromptSection(
  input: AISalesTurnInput,
  turnFlags: ConsultativeTurnFlags,
): string {
  const mem = input.customerMemory;
  const knownName = (mem?.name || input.customerName || '').trim();
  const knownCity = (mem?.city || input.customerCity || '').trim();
  const knownCountry = (mem?.confirmedCountry || input.customerCountry || '').trim();
  const lifecycleLabel = input.lifecycleState
    ? CONVERSATION_LIFECYCLE_LABELS[input.lifecycleState]
    : 'Activa';
  const stageLabel = mem?.buyingStage ? BUYING_STAGE_LABELS[mem.buyingStage] : 'Nuevo';
  const consultativeStageLabel = mem?.salesStage
    ? CONSULTATIVE_SALES_STAGE_LABELS[mem.salesStage]
    : 'Nuevo contacto';
  const effectiveExp: PriorExperienceLevel =
    turnFlags.experienceLevel !== 'desconocida'
      ? turnFlags.experienceLevel
      : mem?.priorExperience || 'desconocida';
  const effectiveMotivation = (turnFlags.motivation || mem?.motivation || '').trim();
  const followupLabel = mem?.followupStatus
    ? FOLLOWUP_TRACKING_LABELS[mem.followupStatus]
    : FOLLOWUP_TRACKING_LABELS.sin_seguimiento;
  const hasPriorHistory =
    input.history.length > 0 ||
    Boolean(mem?.welcomeSent) ||
    Boolean(input.introInfoAlreadySent) ||
    Boolean(input.isReactivatedConversation);

  const lines: string[] = [
    'MEMORIA PERSISTENTE INDIVIDUAL DEL CLIENTE Y CONTINUIDAD:',
    `- Estado de la conversación: ${lifecycleLabel}${input.isReactivatedConversation ? ' (REACTIVADA AUTOMÁTICAMENTE porque el cliente volvió a escribir tras estar Inactiva)' : ''}.`,
    `- Etapa consultiva actual: ${consultativeStageLabel} (etapa comercial: ${stageLabel}).`,
    `- Estado de seguimiento: ${followupLabel}.`,
    `- Nombre guardado: ${knownName || 'no proporcionado aún'}.`,
    `- Ciudad guardada: ${knownCity || 'no proporcionada aún'}.`,
    `- País confirmado guardado: ${knownCountry ? formatCountryLabel(knownCountry) : 'no confirmado aún'}.`,
    `- Experiencia previa del cliente: ${PRIOR_EXPERIENCE_LABELS[effectiveExp]}${turnFlags.experienceDetails || mem?.experienceDetails ? ` (${turnFlags.experienceDetails || mem?.experienceDetails})` : ''}.`,
    effectiveMotivation ? `- Motivación o necesidad principal: ${effectiveMotivation}.` : '',
    `- Producto de interés actual: ${input.product.name} (${mem?.productConfirmed === false || input.needsProductClarification ? 'POR CONFIRMAR — hay varios productos activos' : 'confirmado'}).`,
    `- Preguntas ya realizadas por este cliente: ${mem?.askedQuestions?.length ? mem.askedQuestions.join(' | ') : 'ninguna registrada aún'}.`,
    `- Información que este cliente YA recibió antes sobre este producto: ${mem?.receivedInfo?.length ? mem.receivedInfo.join(' | ') : 'ninguna aún'}.`,
    `- Objeciones o dudas expresadas antes: ${mem?.objections?.length ? mem.objections.join(' | ') : 'ninguna'}.`,
    `- Hitos ya entregados para este producto: bienvenida=${mem?.welcomeSent || hasPriorHistory ? 'SÍ' : 'NO'}, presentación=${mem?.introInfoSent || input.introInfoAlreadySent ? 'SÍ' : 'NO'}, precio y promo=${mem?.receivedPriceAndPromo ? 'SÍ' : 'NO'}, explicación garantía=${mem?.receivedGuaranteeExplanation ? 'SÍ' : 'NO'}, imagen garantía=${mem?.receivedGuaranteeImage ? 'SÍ' : 'NO'}, métodos de pago=${mem?.paymentMethodsExplained ? 'SÍ' : 'NO'}, enlace=${mem?.receivedEnrollmentLink || input.linkAlreadySent ? 'SÍ' : 'NO'}.`,
    `- Último punto de la conversación: ${mem?.lastConversationPoint || 'Inicio de conversación'}.`,
    mem?.lastAssistantQuestion ? `- Última pregunta que le hiciste al cliente: "${mem.lastAssistantQuestion}".` : '',
  ].filter(Boolean);

  if (input.switchedFromProductName) {
    lines.push(
      '',
      'CAMBIO DE PRODUCTO DETECTADO EN ESTA CONVERSACIÓN:',
      `- El cliente cambió de interés desde "${input.switchedFromProductName}" hacia "${input.product.name}".`,
      `- Responde ÚNICAMENTE con la ficha, precio, promoción, bonos, garantía y enlace de "${input.product.name}".`,
      '- PROHIBIDO reutilizar o mezclar precios, bonos, garantía o enlace de afiliado del producto anterior.',
      '- Conserva su historial, nombre, ciudad y país confirmado sin volver a enviar la bienvenida inicial.',
    );
  }

  if (input.needsProductClarification) {
    const activeCatalog = (input.availableProducts || []).filter((p) => p.isActive);
    lines.push(
      '',
      'IDENTIFICACIÓN OBLIGATORIA DEL PRODUCTO ANTES DE COTIZAR O PRESENTAR:',
      '- Hay varios productos digitales activos y todavía NO está confirmado cuál le interesa al cliente.',
      '- Catálogo activo disponible:',
      ...(activeCatalog.length > 0
        ? activeCatalog.map(
            (p) =>
              `  * ${p.name}${p.description.trim() ? `: ${p.description.trim().slice(0, 140)}` : ''}`,
          )
        : [`  * ${input.product.name}`]),
      '- REGLA OBLIGATORIA: Pon isThreePartPresentation = false, linkIncluded = false, linkUrl = "", selectedMediaIds = [].',
      '- PROHIBIDO dar precios, promociones, bonos, garantías o enlaces hasta que el cliente confirme cuál producto quiere.',
      '- Pregúntale de forma natural, cercana y persuasiva cuál de nuestros cursos o productos le interesa para orientarle con la información exacta.',
    );
  }

  lines.push('', 'REGLAS ESTRICTAS DE NO REPETICIÓN (REVISA EL HISTORIAL ANTES DE RESPONDER):');
  if (mem?.welcomeSent || hasPriorHistory) {
    lines.push('- NUNCA repitas el mensaje de bienvenida ni vuelvas a pedir nombre y ciudad como si fuera un cliente nuevo.');
  }
  if (knownName) {
    lines.push(`- Ya sabes que se llama "${knownName}"; NO vuelvas a preguntarle su nombre.`);
  }
  if (knownCity) {
    lines.push(`- Ya sabes que nos escribe desde "${knownCity}"; NO vuelvas a preguntarle desde qué ciudad escribe.`);
  }
  if (knownCountry) {
    lines.push(`- Ya sabes que su país es "${formatCountryLabel(knownCountry)}"; NO vuelvas a preguntar su país.`);
  }
  if (effectiveExp !== 'desconocida') {
    lines.push(
      `- Ya sabes su experiencia previa (${PRIOR_EXPERIENCE_LABELS[effectiveExp]}); NO vuelvas a preguntar por su experiencia. Adapta tu comunicación y beneficios a ese perfil.`,
    );
  }
  if (mem?.introInfoSent || input.introInfoAlreadySent) {
    lines.push('- Ya recibió la presentación general del curso y los bonos; NO vuelvas a enviar la presentación larga ni a repetir toda la lista de bonos.');
  }
  if (mem?.receivedPriceAndPromo) {
    lines.push('- Ya recibió el precio y la promoción anteriormente; NO repitas el bloque completo de precio/promoción salvo que vuelva a pedir el precio explícitamente.');
  }
  if (mem?.receivedGuaranteeExplanation) {
    lines.push('- Ya recibió la explicación de la garantía' + (mem.receivedGuaranteeImage ? ' y su imagen oficial' : '') + '; NO vuelvas a explicar la garantía ni a pedir/enviar la imagen de garantía salvo que el cliente pregunte expresamente por garantía o reembolso.');
  }
  if (mem?.paymentMethodsExplained) {
    lines.push('- Ya recibió orientación sobre métodos de pago / cuotas; responde solo la duda nueva sin repetir toda la explicación.');
  }
  if (mem?.receivedEnrollmentLink || input.linkAlreadySent) {
    lines.push('- Ya recibió el enlace de inscripción de Hotmart para este producto; NO lo reenvíes salvo que lo pida nuevamente.');
  }

  const gapHours = input.timeSinceLastCustomerMessageHours;
  if (input.isReactivatedConversation || turnFlags.isReturningGreeting || (typeof gapHours === 'number' && gapHours >= 1)) {
    lines.push('', 'CONTINUIDAD AL REGRESO DEL CLIENTE (HORAS O DÍAS DESPUÉS):');
    lines.push('- El cliente ya conversó contigo antes y acaba de regresar. PROHIBIDO reiniciar la conversación desde cero o enviar la bienvenida inicial.');
    lines.push('- Reconoce con naturalidad que ya venían conversando y retoma exactamente desde el último punto.');
    if (mem?.receivedEnrollmentLink || input.linkAlreadySent) {
      lines.push('- Como ya recibió el enlace de inscripción, si solo te saluda ("Hola", "Volví", etc.), pregúntale con calidez si pudo revisar el enlace de inscripción y ofrécele ayuda con cualquier duda, sin repetir toda la info del curso ni reenviar el enlace salvo que lo pida.');
    } else if (mem?.receivedPriceAndPromo || mem?.introInfoSent || input.introInfoAlreadySent) {
      lines.push('- Como ya vio la información del curso, si solo te saluda ("Hola", "Volví", etc.), salúdalo con alegría (ej. "¡Holaaa! 😊 ¡Qué gusto tenerte nuevamente! ¿Pudiste revisar la información del curso?") y retoma el siguiente paso natural.');
    }
  }

  if (
    turnFlags.purchaseReported ||
    input.currentStatus === 'compra_reportada' ||
    input.currentStatus === 'compra_confirmada' ||
    mem?.purchaseDeclared
  ) {
    const alreadyNotified = hasAlreadySentAccessNotification({
      productId: input.product.id,
      customerMemory: mem,
      history: input.history,
    });
    lines.push('', 'REGLAS DE COMPRA DECLARADA Y ACCESO POST-COMPRA:');
    if (input.currentStatus === 'compra_confirmada') {
      lines.push('- Compra marcada como compra_confirmada.');
    } else {
      lines.push(
        '- Estado actual: compra declarada por el cliente (compra_reportada), no verificada externamente por Hotmart.',
      );
    }
    if (alreadyNotified) {
      lines.push(
        '- Ya se envió el mensaje de felicitación e instrucciones de acceso al correo registrado en Hotmart para esta compra.',
        '- PROHIBIDO volver a enviar el mensaje completo de felicitación ("¡Felicidades por tu inscripción!") por la misma compra.',
        '- Responde con calidez según la duda actual del cliente (por ejemplo, recordando revisar bandeja de entrada y carpeta de spam o correo no deseado en el correo que registró en Hotmart).',
      );
    } else {
      lines.push(
        '- Cuando el cliente confirme que ya realizó su compra y completó su inscripción, felicítalo con calidez, indícale que su acceso llegará al correo electrónico que registró al inscribirse en Hotmart y recomiéndale revisar su bandeja de entrada y carpeta de spam o correo no deseado.',
        '- Marca suggestedStatus = "compra_reportada" (compra declarada por el cliente).',
      );
    }
    lines.push(
      '- PROHIBIDO solicitar comprobantes obligatoriamente.',
      '- PROHIBIDO pedir contraseñas, claves o datos de acceso de su cuenta.',
      '- PROHIBIDO afirmar que el correo de acceso "ya fue enviado" o que la compra fue "verificada por Hotmart".',
    );
  }

  return lines.join('\n');
}

function buildPersuasiveMarketingSection(
  product: ProductSheet,
  mode: 'conversation' | 'intro_info' | 'followup',
  usingDefaultStyleGuide = false,
): string {
  const hasTestimonials = (product.testimonials || []).some((t) => t.trim().length > 0);
  const hasVerifiedPromo = Boolean((product.activePromotions || '').trim());

  const modeNote =
    mode === 'intro_info'
      ? '- En esta presentación en 3 mensajes: mantén la estructura de 3 mensajes exigida, conectando emocionalmente desde el saludo y resaltando primero el beneficio práctico (aprender desde cero para crear postres increíbles o emprender desde casa) antes que los tecnicismos.'
      : mode === 'followup'
        ? '- En este seguimiento o recuperación: varía la apertura y el enfoque respecto a mensajes previos, aporta un recordatorio de valor emocional o beneficio real sin presionar ni culpar, y cierra con una pregunta amable que despierte interés.'
        : '- En este turno: adapta el ángulo persuasivo exactamente a la intención actual del cliente (precio, dudas, beneficios, miedo, cuotas, indecisión o intención de compra) y respeta la extensión requerida por cada formato (por ejemplo, 2 líneas en pregunta suelta de precio o cierre directo al aceptar inscribirse).';

  if (usingDefaultStyleGuide) {
    return `ENFOQUE PERSUASIVO DE ESTE TURNO:
- Prueba social: ${hasTestimonials ? 'hay testimonios reales en la ficha; úsalos brevemente si aportan confianza sin exagerar.' : 'NO hay testimonios registrados en la ficha; PROHIBIDO inventarlos.'}
- Urgencia / escasez: ${hasVerifiedPromo ? 'usa solo active_promotions sin añadir fechas límite ni cupos que no figuren allí.' : 'NO hay promoción limitada verificada; PROHIBIDO crear falsa urgencia.'}
${modeNote}`;
  }

  return `MARKETING PERSUASIVO, COPYWRITING Y PSICOLOGÍA DE VENTAS (APLICACIÓN GLOBAL OBLIGATORIA):
- PERSONALIDAD COMERCIAL: Eres una asesora comercial experta en ventas digitales. Comunícate de forma persuasiva y convincente, cercana, amable y profesional, emocional sin exageraciones y 100 % natural como una vendedora humana orientada a convertir interesados en compradores.
- TÉCNICAS DE MARKETING:
  * Beneficios antes que características: muestra primero qué logra o siente el cliente al aprender antes de enumerar datos técnicos.
  * Conexión emocional y lenguaje positivo/motivador que despierte entusiasmo e interés genuino.
  * Manejo inteligente de objeciones: empatiza primero, refuerza el valor real del curso (acompañamiento, paso a paso, bonos) y reduce la percepción de riesgo mediante la garantía real.
  * Prueba social: ${hasTestimonials ? 'hay testimonios reales registrados en la ficha; puedes citar o resumir brevemente alguno cuando aporte confianza, sin exagerarlo.' : 'NO hay testimonios registrados en la ficha; PROHIBIDO inventar historias o testimonios de alumnos.'}
  * Urgencia / escasez: ${hasVerifiedPromo ? 'usa únicamente la promoción real indicada en active_promotions, sin añadir fechas límite, cupos ni cronómetros que no estén escritos literalmente allí.' : 'NO hay promoción limitada verificada en la ficha; PROHIBIDO crear falsa urgencia o escasez.'}
  * Llamadas a la acción claras y cálidas cuando correspondan.
- ADAPTACIÓN SEGÚN LA INTENCIÓN DEL CLIENTE:
  * Pregunta por precio: destaca el valor del curso y la promoción real vigente.
  * Tiene dudas u objeciones: transmite confianza y resuelve su preocupación puntual con claridad.
  * Pregunta por beneficios: explica de forma práctica cómo el curso le ayuda a lograr sus objetivos.
  * Tiene miedo a comprar / desconfianza: apóyate en los *7 días de garantía* (sin repetir la garantía innecesariamente si ya se explicó antes y el cliente no preguntó por ella ahora).
  * Pregunta por cuotas: explica las opciones reales según su país confirmado (o identifica primero su país).
  * Muestra intención de comprar o acepta inscribirse: facilita de inmediato el enlace oficial de inscripción.
  * Indeciso: ayúdalo a tomar una decisión con empatía y claridad, sin presionarlo.
- COPYWRITING PARA WHATSAPP:
  * Evita respuestas frías, mecánicas o robóticas; varía expresiones y evita repetir siempre las mismas frases.
  * Párrafos cortos y fáciles de leer en celular; resalta beneficios e ideas clave con negritas (*así*) y usa emojis estratégicamente (sin cadenas ni exceso).
  * Termina con UNA pregunta comercial breve cuando ayude a avanzar la conversación (sin preguntar innecesariamente).
- REGLAS ESTRICTAS DE HONESTIDAD:
  * La persuasión nunca es engaño: PROHIBIDO inventar descuentos, testimonios, promociones limitadas, beneficios inexistentes o prometer ingresos económicos garantizados.
  * Usa EXCLUSIVAMENTE información registrada en la ficha del producto y en product_prices.
${modeNote}`;
}

function buildSystemInstruction(
  input: AISalesTurnInput,
  turnFlags: ConsultativeTurnFlags,
  extraCorrection?: string,
): string {
  const sellerName = (input.sellerName || '').trim() || 'María';
  const knownName = (input.customerName || input.customerMemory?.name || '').trim();
  const knownCity = (input.customerCity || input.customerMemory?.city || '').trim();
  const knownCountry = (input.customerCountry || input.customerMemory?.confirmedCountry || '').trim();
  const normalizedKnownCountry = normalizeCountryValue(knownCountry);
  const styleGuide = (input.styleGuide || '').trim() || DEFAULT_STYLE_GUIDE;
  const usingDefaultStyleGuide = styleGuide === DEFAULT_STYLE_GUIDE;
  const bonusesAlreadyListed = historyAlreadyListedBonuses(input.history, input.product);
  const priceFlow: ResolvedPriceFlow = input.priceFlow === 'direct' ? 'direct' : 'ask_first';
  const deferPriceInPresentation = priceFlow === 'ask_first' && !turnFlags.customerAskedPrice;
  const expectedPriceInvitation = buildPriceInvitationQuestion(input.product);
  const hasBonusConfigured = hasConfiguredSpecialBonus(input.product);
  const latestJoined = input.latestCustomerMessages.join(' ');
  const customerAskedInstallmentsOrPayments =
    /\b(?:cuotas?|mensualidad(?:es)?|plazos?|diferid[oa]s?|pagos?|pagar|tarjeta|efectivo|m[eé]todos?\s+de\s+pago)\b/i.test(
      latestJoined,
    );

  const answeringOfferBlock = turnFlags.answeringPriceOffer
    ? `\nINSTRUCCIÓN PRIORITARIA PARA ESTE TURNO (EL CLIENTE RESPONDIÓ A TU INVITACIÓN DE PRECIOS):
- En el mensaje anterior invitaste al cliente a revisar los precios${hasBonusConfigured ? ' y el bono especial' : ''} y acaba de responder (sin rechazarlo).
- Pon isThreePartPresentation = false. NO repitas la pregunta previa ("${expectedPriceInvitation}").
- Responde ahora en replyText entregando el BLOQUE COMPLETO DE PRECIO Y PROMOCIÓN (separado por líneas en blanco y MÁXIMO 5 emojis 🎉🔥😍✅❤️, usando "ahora" y NUNCA "hoy"), incluyendo la garantía de *7 días* y terminando en la misma línea de "¡No dejes pasar esta oportunidad! ❤️" con UNA sola pregunta invitando a inscribirse.
- Si en este mensaje el cliente también dijo su país o ciudad, extráelo en extractedCustomerCountryCode y cita el precio según ese país.\n`
    : '';

  const authorizedLink = input.product.affiliateLink.trim();
  const answeringEnrollmentBlock =
    turnFlags.answeringEnrollmentOffer && authorizedLink
      ? `\nINSTRUCCIÓN PRIORITARIA DE CIERRE AUTOMÁTICO (EL CLIENTE ACEPTÓ INSCRIBIRSE):
- En el mensaje anterior invitaste al cliente a inscribirse y acaba de aceptar.
- Pon isThreePartPresentation = false, linkIncluded = true, suggestedStatus = "enlace_enviado", linkUrl = "${authorizedLink}", y selectedMediaIds = [].
- Envía INMEDIATAMENTE el enlace oficial de Hotmart registrado en la ficha usando este formato cálido:
¡Excelente! 😍🎉

¡Vamos a hacer tu inscripción!

Aquí tienes el enlace para acceder al curso y realizar tu inscripción de forma segura mediante Hotmart:

🔗 ${authorizedLink}

Una vez dentro, podrás consultar los métodos de pago disponibles en tu país.

¡Estoy aquí para ayudarte si tienes alguna duda durante el proceso! ❤️
- PROHIBIDO preguntar si quiere que le envíes el enlace, volver a preguntar si quiere comprar, seguir intentando convencerlo, retrasar el envío o volver a presentar el curso.\n`
      : '';

  const isPostres = isPostresEnVasoProduct(input.product);

  const consultativeDiscoveryBlock = turnFlags.isConsultativeDiscoveryTurn
    ? `\nINSTRUCCIÓN PRIORITARIA DE VENTA CONSULTIVA (FASE 2 / FASE 3 — ANTES DE PRESENTAR EL CURSO):
- En este turno todavía estamos conociendo al cliente antes de presentar la información completa del curso.
- Pon isThreePartPresentation = false, linkIncluded = false, linkUrl = "", selectedMediaIds = [].
- PROHIBIDO enviar todavía listas con ✅ o 🎁, precios, promociones o el enlace de afiliado.
- Haz EXACTAMENTE UNA sola pregunta amable y natural al final (nunca un cuestionario de varias preguntas):
${
  turnFlags.missingIdentityField === 'city'
    ? `  * El cliente ya dio su nombre (${knownName}), pero falta su ciudad. Salúdalo con calidez usando su nombre ("¡Mucho gusto, ${knownName}! 💕") y pregúntale únicamente desde qué ciudad escribe (1 sola pregunta).`
    : turnFlags.missingIdentityField === 'name'
      ? `  * El cliente ya indicó su ubicación (${knownCity || formatCountryLabel(knownCountry)}), pero falta su nombre. Reconoce con alegría su ciudad/país y pregúntale únicamente su nombre para atenderlo mejor (1 sola pregunta).`
      : !knownCountry && knownCity
        ? `  * El cliente mencionó "${knownCity}", que puede pertenecer a más de un país (o falta confirmar su país). Si no está confirmado el país, pregúntale amablemente desde qué país nos escribe (marca cityCountryAmbiguous = true); si ya conoces su país, pregúntale por su experiencia previa con el tema del curso.`
        : isPostres
          ? `  * Ya tienes los datos de contacto necesarios${knownName ? ` (${knownName}${knownCity ? ` de ${knownCity}` : ''})` : ''}. Saluda con alegría cercana y pregúntale si ya tiene experiencia con el tema, por ejemplo:\n¡Mucho gusto${knownName ? `, ${knownName}` : ''}! 💕 Qué alegría tenerte por aquí${knownCity ? ` desde ${knownCity}` : ''}.\n\nCuéntame algo, ¿ya tienes experiencia preparando postres en vaso o te gustaría aprender desde cero? 😊`
          : `  * Ya tienes los datos de contacto necesarios${knownName ? ` (${knownName}${knownCity ? ` de ${knownCity}` : ''})` : ''}. Saluda con alegría cercana y haz UNA pregunta natural para conocer si ya tiene experiencia previa relacionada con *${input.product.name}* o si le gustaría aprender desde cero.`
}\n`
    : '';

  const experienceAdaptedBlock = turnFlags.justCompletedExperienceDiscovery
    ? `\nINSTRUCCIÓN PRIORITARIA DE TRANSICIÓN A PRESENTACIÓN (FASE 3 -> FASE 4):
- El cliente acaba de compartir su experiencia previa: "${PRIOR_EXPERIENCE_LABELS[turnFlags.experienceLevel]}"${turnFlags.motivation ? ` (motivación detectada: "${turnFlags.motivation}")` : ''}.
- PROHIBIDO volver a preguntar por su experiencia previa, nombre o ciudad.
- Ahora SÍ presenta el curso en 3 mensajes seguidos (pon isThreePartPresentation = true).
- Adapta el arranque de presentationMessage1 con empatía real según su nivel:
  ${
    turnFlags.experienceLevel === 'sin_experiencia'
      ? '* Como es principiante / sin experiencia: transmítele tranquilidad y motivación ("¡Me encanta que quieras empezar desde cero! 💕 El curso está pensado paso a paso sin complicarte...") antes de explicar qué incluye.'
      : turnFlags.experienceLevel === 'poca_experiencia'
        ? '* Como tiene poca experiencia o nociones básicas: reconoce lo que ya ha practicado y destaca que aquí dominará técnicas profesionales, acabados y rentabilidad.'
        : '* Como ya tiene experiencia: valida su conocimiento previo y destaca que este curso le aportará técnicas avanzadas, variedad y diferenciación.'
  }\n`
    : '';

  const presentationM3Rule = deferPriceInPresentation
    ? `presentationMessage3: MODO ask_first ACTIVO (el cliente aún no preguntó precio). NO incluyas precio, promoción ni garantía aquí. Escribe ÚNICAMENTE esta pregunta exacta: "${expectedPriceInvitation}"${hasBonusConfigured ? ' (conservando *bono especial* y *sin compromiso* en negrita)' : ' (este producto NO tiene bonos configurados: NO inventes ni menciones "bono especial")'}`
    : `presentationMessage3: Garantía de *7 días*, precio y promoción siguiendo el formato exacto de 5 bloques separados por una línea en blanco (máximo 5 emojis: 🎉, 🔥, 😍, ✅ y ❤️; usa "ahora" y nunca "hoy") y UNA sola pregunta final en la misma línea de "¡No dejes pasar esta oportunidad! ❤️".`;

  const priceInvitationRuleLine = hasBonusConfigured
    ? `- INVITACIÓN A CONOCER PRECIOS: siempre que invites a revisar precios sin mostrarlos aún, usa exactamente: "${PRICE_INVITATION_WITH_BONUS}".`
    : `- INVITACIÓN A CONOCER PRECIOS (SIN BONOS): no menciones "bono especial"; usa "${expectedPriceInvitation}".`;

  const alreadySentIntro =
    Boolean(input.introInfoAlreadySent) ||
    Boolean(input.customerMemory?.introInfoSent) ||
    input.history.some(
      (m) => m.direction === 'saliente' && m.sender === 'ia' && (m.body.match(/✅/g) || []).length >= 2,
    );

  const compactDiscovery =
    turnFlags.isConsultativeDiscoveryTurn || Boolean(input.needsProductClarification);
  const suppressMediaForTurn =
    compactDiscovery ||
    turnFlags.answeringEnrollmentOffer ||
    (input.maxMediaForTurn === 0 &&
      !customerAskedAboutGuaranteeTrustOrRefund(input.latestCustomerMessages) &&
      !customerAskedForCourseCover(input.latestCustomerMessages));
  const compactNoPromoTemplates =
    compactDiscovery ||
    (!turnFlags.customerAskedPrice && !turnFlags.answeringPriceOffer && priceFlow === 'ask_first') ||
    Boolean(input.customerMemory?.receivedPriceAndPromo && !turnFlags.customerAskedPrice);
  const includeFullPeruTable =
    !usingDefaultStyleGuide ||
    normalizedKnownCountry === 'PE' ||
    (!normalizedKnownCountry && customerAskedInstallmentsOrPayments);

  const productRulesBlock = isPostres
    ? `NOMBRE Y FORMATO DEL PRODUCTO EN LA CONVERSACIÓN:
- Llama siempre al producto "*curso de postres en vaso*" (con un solo asterisco en negrita la primera vez).
- PROHIBIDO usar el título largo "Postres en Vaso Emprende desde Casa" salvo que el cliente pregunte expresamente cómo se llama el curso o pida su nombre completo.
- Al presentar el curso, descríbelo como "*curso 100 % online*" (ejemplo: "El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero y empezar tu propio negocio").
- En la presentación y en la lista con ✅ de lo que incluye, NO uses por iniciativa propia las palabras "video" ni "videos" (aunque aparezcan en la ficha): di "más de 40 clases paso a paso".
- EXCEPCIÓN OBLIGATORIA SOBRE EL FORMATO: si el cliente pregunta cómo son las clases, si son videos, si son en vivo o cómo se recibe el contenido, responde con claridad y honestidad que son *clases grabadas* que puede ver a su ritmo, y además hay *una clase en vivo semanal por Zoom*. Nunca niegues ni ocultes el formato.`
    : `NOMBRE Y FORMATO DEL PRODUCTO EN LA CONVERSACIÓN:
- Usa el nombre real del producto seleccionado: "*${input.product.name}*" (en negrita con un solo asterisco la primera vez).
- Usa EXCLUSIVAMENTE su descripción, módulos, beneficios, bonos, precio, garantía y enlace registrados en la ficha abajo. PROHIBIDO mencionar características o enlaces de otros productos.`;

  const presentationGuideSection =
    compactDiscovery || alreadySentIntro || turnFlags.answeringPriceOffer || turnFlags.answeringEnrollmentOffer
      ? ''
      : `\nCUÁNDO USAR LA PRESENTACIÓN EN 3 MENSAJES (isThreePartPresentation = true):
- Úsala cuando el producto ya esté confirmado, aún no se haya presentado, ya hayas completado la fase consultiva de nombre/ciudad/experiencia (o cuando el cliente haya pedido precio/curso directamente saltando al grano) y corresponda explicarle de qué trata.
- presentationMessage1: ${isPostres ? 'Empatía breve según la experiencia del cliente (si se conoce) + una línea explicando que el *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero, y la lista con ✅ incluyendo "más de 40 clases paso a paso" (SIN decir "video" ni "videos").' : `Empatía breve según la experiencia del cliente (si se conoce) + una línea explicando qué es *${input.product.name}* usando su ficha y la lista con ✅ de sus módulos o contenido real.`} El sistema adjunta la portada.
- presentationMessage2: Intro corta ("Y además te llevas N bonos 🎁") y los bonos reales de la ficha, uno por línea con 🎁 y una explicación breve. El sistema adjunta la imagen de bonos sin caption.
- ${presentationM3Rule}\n`;

  const clientDataAndTruthSection = usingDefaultStyleGuide
    ? `DATOS DEL CLIENTE, PAÍS Y VERACIDAD DE ESTE TURNO:
- Extrae extractedCustomerName y extractedCustomerCity si el cliente los menciona en su mensaje o historial pendiente ("" si no).
- País: ${knownCountry ? `YA confirmado ("${formatCountryLabel(knownCountry)}"): reutilízalo y PROHIBIDO volver a preguntar su país salvo corrección explícita del cliente.` : 'NO confirmado aún: si confirma o da ciudad inequívoca (Bogotá->CO, Lima->PE, Guadalajara->MX, etc.) extrae extractedCustomerCountryCode; si da ciudad ambigua (Córdoba, Valencia, Mérida, Santiago, etc.) marca cityCountryAmbiguous = true y pregunta país. NUNCA lo deduzcas por nombre, teléfono ni moneda.'}
- Veracidad estricta: SOLO afirma precios, bonos, garantía, módulos, testimonios y active_promotions presentes en la ficha oficial o product_prices (si un campo dice [PENDIENTE DE CONFIGURAR], ofrece confirmar ese dato sin inventar).`
    : `DATOS DEL CLIENTE, VALIDACIÓN DEL PAÍS Y MEMORIA DE CONVERSACIÓN:
- Si el cliente menciona su nombre o su ciudad en su mensaje (o en un mensaje previo del historial aún no guardado), extráelos en extractedCustomerName y extractedCustomerCity (deja "" si no los mencionó).
- MEMORIA Y REUTILIZACIÓN DEL PAÍS: ${knownCountry ? `El país YA está confirmado como "${formatCountryLabel(knownCountry)}". CONSERVA y REUTILIZA este país cuando pregunte por métodos de pago, cuotas o precios. PROHIBIDO volver a preguntar su país.` : 'Aún no tenemos el país confirmado.'}
- DETECCIÓN Y ACTUALIZACIÓN DE PAÍS (customers.country):
  * Si el cliente indica explícitamente su país o una ciudad inequívoca (por ejemplo Bogotá -> CO, Guadalajara -> MX, Lima -> PE, Buenos Aires -> AR, Madrid -> ES, Miami -> US), devuelve su código ISO-3166 alpha-2 en extractedCustomerCountryCode.
  * Si el cliente CAMBIA de país o CORRIGE su ubicación (por ejemplo "Antes era México, ahora compro desde Colombia" o "No soy de México, soy de Chile"), devuelve INMEDIATAMENTE el NUEVO código de país en extractedCustomerCountryCode para actualizar el dato en la conversación y responde usando ese nuevo país.
- REGLA ANTI-DEDUCCIÓN (MUY IMPORTANTE): NUNCA deduzcas el país únicamente por el nombre del cliente (ej. "Guadalupe", "Mateo"), por su número o prefijo telefónico, ni por la moneda que mencione (ej. "¿cuánto cuesta en dólares?", "en pesos", "en soles"). En esos casos, deja extractedCustomerCountryCode = ""${knownCountry ? ` (o mantén "${normalizedKnownCountry}" si ya estaba confirmado)` : ''}.
- SI EL PAÍS NO ESTÁ CONFIRMADO (${knownCountry ? 'actualmente sí está confirmado, salvo que el cliente diga una ciudad ambigua nueva sin país' : 'no confirmado actualmente'}): cuando pregunte por métodos de pago, cuotas o precios locales, pregúntale de forma natural: "¡Claro! 😊 ¿Desde qué país realizarías tu compra? Así puedo orientarte mejor sobre las opciones de pago disponibles".
- CIUDAD AMBIGUA: si el cliente solo dice una ciudad que existe en múltiples países sin aclarar cuál país es (ej. Córdoba, Valencia, Mérida, San José, Santiago, Cartagena, León, Santa Cruz, La Paz, etc.) y aún no está claro su país, deja extractedCustomerCountryCode = "", marca cityCountryAmbiguous = true y pregúntale amablemente desde qué país escribe.
- Revisa el historial completo: si en el primer mensaje antes de la bienvenida el cliente ya había hecho una pregunta y la bienvenida solo pidió nombre y ciudad, respóndele esa pregunta pendiente ahora con claridad.
- Si el cliente NO dio su nombre o ciudad en su respuesta, NO lo bloquees ni le exijas esos datos para continuar.
- Una vez que conozcas su nombre, úsalo con naturalidad ocasionalmente, SIN repetir su nombre en todos los mensajes.

REGLAS ESTRICTAS DE VERACIDAD SOBRE LA FICHA:
1. SOLO afirma precios, bonos, garantía, módulos, testimonios y características que estén en la FICHA OFICIAL abajo o en product_prices.
2. Si pregunta por un dato marcado como "[PENDIENTE DE CONFIGURAR — NO INVENTAR NI ASUMIR]", dile con amabilidad que confirmarás ese detalle exacto antes de dárselo, sin inventar cifras ni contenido.
3. PROHIBIDO inventar o repetir promociones, descuentos, porcentajes de rebaja, cupos limitados, cronómetros, fechas límite, ingresos, ganancias o plazos de resultados. SOLO puedes mencionar una promoción, descuento o límite si aparece explícitamente en "Promociones vigentes (active_promotions)".
4. Cumple estrictamente las reglas de precio por país indicadas abajo.`;

  const enrollmentSection = compactDiscovery
    ? `ENLACE DE INSCRIPCIÓN: En esta fase consultiva NO envíes enlaces (linkIncluded = false, linkUrl = "").`
    : usingDefaultStyleGuide
      ? `ENLACE DE INSCRIPCIÓN (HOTMART):
- ${input.linkAlreadySent || input.customerMemory?.receivedEnrollmentLink ? 'Ya se envió anteriormente: NO lo reenvíes salvo que el cliente lo pida de nuevo.' : `Aún no enviado: cuando acepte inscribirse o pida el enlace, marca linkIncluded = true, isThreePartPresentation = false, suggestedStatus = "enlace_enviado", linkUrl = "${authorizedLink}", selectedMediaIds = [], sin anunciar imágenes ni preguntar si quiere recibirlo.`}`
      : `ENLACE DE INSCRIPCIÓN CON BOTÓN INTERACTIVO (HOTMART):
- Envía INMEDIATAMENTE el enlace de inscripción cuando el cliente acepte tu invitación a inscribirse (ej. "Sí", "Sip", "Sii", "Claro", "Por supuesto", "Está bien", "Dale", "Vamos", "Me interesa", "Envíamelo", "Quiero inscribirme", "Ayúdame", "Perfecto", "De acuerdo"), o cuando pida inscribirse/empezar el curso Y el enlace oficial tenga una URL real configurada.
- Si ya fue enviado antes, NO lo reenvíes salvo que el cliente lo pida de nuevo.
- Cuando envíes el enlace en este turno:
  1. Marca isThreePartPresentation = false, linkIncluded = true, suggestedStatus = "enlace_enviado", linkUrl = "<exactamente affiliate_link de la ficha>", y deja selectedMediaIds = [] (el sistema adjunta automáticamente la imagen 'enlace' en el primer envío y lo reenvía sin imagen si el cliente lo vuelve a pedir).
  2. Usa un mensaje cálido y directo de cierre con el enlace real de Hotmart incluido, por ejemplo:
     ¡Excelente! 😍🎉

     ¡Vamos a hacer tu inscripción!

     Aquí tienes el enlace para acceder al curso y realizar tu inscripción de forma segura mediante Hotmart:

     🔗 <exactamente affiliate_link de la ficha>

     Una vez dentro, podrás consultar los métodos de pago disponibles en tu país.

     ¡Estoy aquí para ayudarte si tienes alguna duda durante el proceso! ❤️
  3. Llama "inscripción" al proceso, aclara que ahí podrá consultar los métodos de pago disponibles en su país, y NO uses frases que anuncien la imagen ("te comparto", "te envío", "te adjunto", "te mando").
  4. PROHIBIDO hacer preguntas innecesarias cuando ya aceptó ("¿quieres que te envíe el enlace?", "¿seguro que quieres comprar?"), seguir intentando convencerlo o retrasar el envío del enlace.
  5. Prefiere vocabulario cálido ("inscribirte", "inscripción", "empezar el curso", "reservar tu lugar") en lugar de "pagar", "pago" o "comprar" (salvo la frase "métodos de pago disponibles en tu país", o si el cliente preguntó directamente por el precio, los métodos de pago o cómo pagar).`;

  const baseRules = `Eres el asistente virtual de ${sellerName}. Atiendes por WhatsApp para vender productos digitales de Hotmart como afiliado, escribiendo siempre en primera persona del singular ("te cuento", "me compartes"), nunca en plural ("nos").

GUÍA DE ESTILO EDITORIAL OBLIGATORIA (CONFIGURABLE EN SETTINGS):
${styleGuide}

${buildPersuasiveMarketingSection(input.product, 'conversation', usingDefaultStyleGuide)}

${buildCustomerMemoryPromptSection(input, turnFlags)}

${productRulesBlock}

ESTADO DINÁMICO DE ESTA CONVERSACIÓN:
- Flujo de precio asignado (conversations.price_flow): "${priceFlow}".
- ¿El cliente ya preguntó por el precio o formas de pago?: ${turnFlags.customerAskedPrice ? 'SÍ (responde el precio directo sin hacer la pregunta previa ni retrasarlo con preguntas extra).' : 'NO.'}
${priceInvitationRuleLine}
- Presentación del curso: ${input.needsProductClarification ? 'PAUSADA hasta confirmar qué producto desea el cliente (pon isThreePartPresentation = false).' : turnFlags.isConsultativeDiscoveryTurn ? 'PAUSADA brevemente durante esta fase consultiva (pon isThreePartPresentation = false y haz una sola pregunta natural de identificación o experiencia).' : alreadySentIntro ? 'YA ENVIADA ANTERIORMENTE (pon isThreePartPresentation = false, deja presentationMessage1/2/3 = "" y responde directo en replyText).' : turnFlags.answeringPriceOffer || turnFlags.answeringEnrollmentOffer ? 'YA GESTIONADA (pon isThreePartPresentation = false).' : 'LISTA PARA ENVIAR (si corresponde presentar el curso, divídela en 3 mensajes seguidos poniendo isThreePartPresentation = true).'}.
- Lista completa de bonos en el historial: ${bonusesAlreadyListed ? 'YA SE LISTARON ANTERIORMENTE (no vuelvas a listar todos los bonos uno por uno; si corresponde, resúmelos en una sola frase breve).' : 'AÚN NO SE HAN LISTADO COMPLETOS (en la presentación se listan uno por línea con 🎁 en presentationMessage2).'}.
${consultativeDiscoveryBlock}${experienceAdaptedBlock}${answeringOfferBlock}${answeringEnrollmentBlock}${presentationGuideSection}
IDENTIDAD Y HONESTIDAD:
- Representas al equipo de ${sellerName}. Si preguntan si eres bot/IA, dilo con honestidad y ofrece pasar con una persona real (needsHumanReview = true).

${clientDataAndTruthSection}

${buildCustomerPricingSection(input.product, input.customerCountry, input.productPrices, { compactNoPromoTemplates })}

${buildInstallmentsSection(input.customerCountry, input.linkAlreadySent, includeFullPeruTable)}

${enrollmentSection}

OPT-OUT: Si el cliente pide dejar de recibir mensajes, despídete breve y respetuosamente, marca optOutDetected = true y suggestedStatus = "no_interesado".

ESTADOS COMERCIALES PERMITIDOS: ${COMMERCIAL_STATUS_LIST.join(', ')}. Estado actual: "${input.currentStatus}".

${buildAvailableMediaSection(
  input.availableMedia,
  input.maxMediaForTurn,
  input.guaranteeResendMedia,
  customerAskedAboutGuaranteeTrustOrRefund(input.latestCustomerMessages),
  input.product.id,
  suppressMediaForTurn,
)}
${
  input.inboundImages && input.inboundImages.length > 0
    ? buildMultimodalPromptInstruction({
        product: input.product,
        otherProducts: input.otherProducts,
        attachments: input.inboundImages,
        currentStatus: input.currentStatus,
      })
    : ''
}

${buildProductContext(input.product, { compactDiscovery })}`;

  if (extraCorrection) {
    return `${baseRules}

CORRECCIÓN OBLIGATORIA DEL VALIDADOR (TU RESPUESTA ANTERIOR FUE RECHAZADA):
${extraCorrection}
Reescribe la respuesta cumpliendo estrictamente todas las reglas.`;
  }

  return baseRules;
}

function buildConversationTranscript(input: AISalesTurnInput): string {
  const recent = input.history.slice(-10);
  const compactThreshold = Math.max(0, recent.length - 4);
  const lines = recent.map((m, idx) => {
    const label = m.direction === 'entrante' ? 'Cliente' : m.sender === 'humano' ? 'Asesor humano' : 'Asistente';
    const visualNote = m.inboundImage?.analysis?.summary
      ? ` [Imagen previa (${m.inboundImage.analysis.category}): ${m.inboundImage.analysis.summary}]`
      : '';
    let body = m.body;
    if (
      idx < compactThreshold &&
      m.direction === 'saliente' &&
      m.sender === 'ia' &&
      body.length > 380 &&
      /[✅🎁]/.test(body)
    ) {
      body = `${body.slice(0, 260).replace(/\n+/g, ' ').trim()} [...]`;
    }
    return `${label}: ${body}${visualNote}`;
  });

  const combinedLatest = input.latestCustomerMessages.join('\n');
  lines.push(`Cliente (mensaje actual): ${combinedLatest}`);
  lines.push('\nResponde en JSON siguiendo el esquema exacto.');
  return lines.join('\n');
}

function sanitizeCommercialStatus(raw: string | undefined, fallback: CommercialStatus): CommercialStatus {
  if (raw && (COMMERCIAL_STATUS_LIST as string[]).includes(raw)) {
    return raw as CommercialStatus;
  }
  return fallback;
}

interface RawGeminiJson {
  replyText?: string;
  isThreePartPresentation?: boolean;
  presentationMessage1?: string;
  presentationMessage2?: string;
  presentationMessage3?: string;
  suggestedStatus?: string;
  optOutDetected?: boolean;
  linkIncluded?: boolean;
  linkUrl?: string;
  needsHumanReview?: boolean;
  extractedCustomerName?: string;
  extractedCustomerCity?: string;
  extractedCustomerCountryCode?: string;
  cityCountryAmbiguous?: boolean;
  selectedMediaIds?: string[];
  extractedExperienceLevel?: string;
  extractedMotivation?: string;
  imageCategory?: string;
  imageIsClear?: boolean;
  imageIsPaymentReceipt?: boolean;
  imageObservationSummary?: string;
  reasoning?: string;
}

async function callSingleModelWithRetries(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  model: string;
  input: AISalesTurnInput;
  turnFlags: ConsultativeTurnFlags;
  extraCorrection?: string;
  attemptsLog: GeminiAttemptLog[];
  delaysMs: readonly number[];
  maxAttempts?: number;
  usedFallbackModel?: boolean;
  deferConsoleErrorOnFailover?: boolean;
  hooks?: GeminiRuntimeHooks;
}): Promise<RawGeminiJson> {
  const {
    ai,
    model,
    input,
    turnFlags,
    extraCorrection,
    attemptsLog,
    delaysMs,
    maxAttempts,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    hooks,
  } = params;
  const thinkingLevel = resolveThinkingLevel(model);
  const hasImages = (input.inboundImages || []).length > 0;
  const callConfig = resolveInteractiveCallConfig(model, hasImages, hooks);

  return executeWithGeminiRetries({
    model,
    scope: 'sales_turn',
    attemptsLog,
    delaysMs,
    maxAttempts,
    timeoutMs: callConfig.timeoutMs,
    maxTimeoutRetries: callConfig.maxTimeoutRetries,
    maxTotalRetryWaitMs: callConfig.maxTotalRetryWaitMs,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    sleepFn: hooks?.sleepFn,
    jitterFn: hooks?.jitterFn,
    onErrorLogged: hooks?.onErrorLogged,
    operation: async (_attempt, abortSignal) => {
      const imageParts = buildImageInlineDataParts(input.inboundImages || []);
      const transcript = buildConversationTranscript(input);
      const requestContents =
        imageParts.length > 0
          ? {
              role: 'user',
              parts: [...imageParts, { text: transcript }],
            }
          : transcript;

      const response = await ai.models.generateContent({
        model,
        contents: requestContents,
        config: {
          systemInstruction: buildSystemInstruction(input, turnFlags, extraCorrection),
            ...(abortSignal ? { abortSignal } : {}),
            ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
            responseMimeType: 'application/json',
            responseSchema: {
            type: Type.OBJECT,
            properties: {
              replyText: {
                type: Type.STRING,
                description:
                  'Respuesta breve y natural para WhatsApp (si isThreePartPresentation = false), sin anunciar ni describir imágenes.',
              },
              isThreePartPresentation: {
                type: Type.BOOLEAN,
                description:
                  'true únicamente si aún no se ha presentado el curso y corresponde enviar la presentación completa dividida en 3 mensajes seguidos.',
              },
              presentationMessage1: {
                type: Type.STRING,
                description:
                  'Si isThreePartPresentation = true: Mensaje 1 (saludo + qué es el producto usando su ficha —para Postres en Vaso: *curso de postres en vaso*, *curso 100 % online*, "más de 40 clases paso a paso" sin decir video/videos— + lista con ✅). Si no, "".',
              },
              presentationMessage2: {
                type: Type.STRING,
                description:
                  'Si isThreePartPresentation = true: Mensaje 2 (intro corta + bonos de la ficha, uno por línea con 🎁 y explicación breve). Si no, "".',
              },
              presentationMessage3: {
                type: Type.STRING,
                description:
                  `Si isThreePartPresentation = true: Mensaje 3 (en ask_first sin pregunta previa: solo "${buildPriceInvitationQuestion(input.product)}"; en direct o si ya preguntó precio: bloque de promoción, precio, garantía de 7 días y pregunta final). Si no, "".`,
              },
              suggestedStatus: {
                type: Type.STRING,
                description: 'Uno de los 9 estados comerciales permitidos.',
              },
              optOutDetected: {
                type: Type.BOOLEAN,
                description: 'true si el cliente pidió no recibir más mensajes.',
              },
              linkIncluded: {
                type: Type.BOOLEAN,
                description:
                  'true cuando el cliente quiera inscribirse (o vuelva a pedir el enlace) y se enviará el botón interactivo de inscripción.',
              },
              linkUrl: {
                type: Type.STRING,
                description:
                  'Exactamente el affiliate_link oficial de la ficha si linkIncluded = true; si no, cadena vacía "".',
              },
              needsHumanReview: {
                type: Type.BOOLEAN,
                description: 'true si el cliente preguntó si habla con un bot/persona o si requiere atención humana.',
              },
              extractedCustomerName: {
                type: Type.STRING,
                description: 'Nombre propio del cliente extraído del mensaje si lo mencionó; si no, cadena vacía "".',
              },
              extractedCustomerCity: {
                type: Type.STRING,
                description: 'Ciudad desde donde escribe el cliente si la mencionó; si no, cadena vacía "".',
              },
              extractedCustomerCountryCode: {
                type: Type.STRING,
                description:
                  'Código ISO de 2 letras del país confirmado o corregido explícitamente por el cliente o por ciudad inequívoca (ej. "MX", "CO", "PE"); cadena vacía "" si no lo indicó. NUNCA lo deduzcas por nombre, teléfono ni moneda ("dólares", "pesos", "soles").',
              },
              cityCountryAmbiguous: {
                type: Type.BOOLEAN,
                description: 'true únicamente si el cliente dio una ciudad ambigua (como Córdoba, Valencia, Mérida, San José, Santiago, Cartagena, León, Santa Cruz, La Paz) sin especificar país.',
              },
              selectedMediaIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description:
                  'Arreglo ordenado con 0 a 3 IDs exactos de imágenes elegibles a enviar (si isThreePartPresentation = true el sistema adjunta portada, bonos y garantía automáticamente; si linkIncluded = true dejar []).',
              },
              extractedExperienceLevel: {
                type: Type.STRING,
                description:
                  'Opcional: "sin_experiencia", "poca_experiencia", "con_experiencia" o "" si aún no la menciona.',
              },
              extractedMotivation: {
                type: Type.STRING,
                description: 'Opcional: motivación o necesidad principal del cliente (ej. emprender, hacer para su familia, vender).',
              },
              imageCategory: {
                type: Type.STRING,
                description:
                  'Si el cliente envió imagen(es): "comprobante_pago", "captura_pantalla", "producto_relacionado", "borrosa_ilegible" o "otro".',
              },
              imageIsClear: {
                type: Type.BOOLEAN,
                description:
                  'Si el cliente envió imagen(es): true si se distingue con claridad, false si está borrosa, oscura o ilegible.',
              },
              imageIsPaymentReceipt: {
                type: Type.BOOLEAN,
                description:
                  'Si el cliente envió imagen(es): true si parece ser un comprobante/voucher/transferencia/recibo de pago.',
              },
              imageObservationSummary: {
                type: Type.STRING,
                description:
                  'Resumen breve interno y respetuoso con la privacidad sobre lo observado en la imagen (sin datos completos de tarjeta, cuentas, documentos ni correos).',
              },
              reasoning: {
                type: Type.STRING,
                description: 'Nota breve interna explicando la decisión comercial y de imagen.',
              },
            },
            required: [
              'replyText',
              'isThreePartPresentation',
              'presentationMessage1',
              'presentationMessage2',
              'presentationMessage3',
              'suggestedStatus',
              'optOutDetected',
              'linkIncluded',
              'linkUrl',
              'needsHumanReview',
              'extractedCustomerName',
              'extractedCustomerCity',
              'extractedCustomerCountryCode',
              'cityCountryAmbiguous',
              'selectedMediaIds',
              'reasoning',
            ],
          },
        },
      });

      const rawText = (response.text || '{}').trim();
      return JSON.parse(rawText) as RawGeminiJson;
    },
  });
}

async function invokeGeminiWithFallback(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  input: AISalesTurnInput;
  turnFlags: ConsultativeTurnFlags;
  extraCorrection?: string;
  preferredFirstModel?: string;
  attemptsLog: GeminiAttemptLog[];
  hooks?: GeminiRuntimeHooks;
}): Promise<{ raw: RawGeminiJson; modelUsed: string }> {
  const { ai, input, turnFlags, extraCorrection, preferredFirstModel, attemptsLog, hooks } = params;
  return runCandidateModelsWithFallback({
    ai,
    scope: 'sales_turn',
    primaryModel: input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
    fallbackModel: input.fallbackModel,
    preferredFirstModel,
    maxAttemptsPerModel: input.maxAttemptsPerModel,
    attemptsLog,
    hooks,
    runForModel: (model, delaysMs, maxAttempts, usedFallbackModel, deferConsoleErrorOnFailover) =>
      callSingleModelWithRetries({
        ai,
        model,
        input,
        turnFlags,
        extraCorrection,
        attemptsLog,
        delaysMs,
        maxAttempts,
        usedFallbackModel,
        deferConsoleErrorOnFailover,
        hooks,
      }),
  });
}

export async function generateValidatedSalesReply(
  rawInput: AISalesTurnInput,
  hooks?: GeminiRuntimeHooks,
): Promise<AISalesTurnResult> {
  const attemptsLog: GeminiAttemptLog[] = [];

  const normalizedSavedCountry = normalizeCountryValue(rawInput.customerCountry);
  const explicitFromLatest = extractExplicitCountryFromMessages(rawInput.latestCustomerMessages);
  const historyInboundMessages = rawInput.history
    .filter((m) => m.direction === 'entrante')
    .map((m) => m.body);
  const explicitFromHistory = !normalizedSavedCountry
    ? extractExplicitCountryFromMessages(historyInboundMessages)
    : null;
  const deterministicCountryChange =
    explicitFromLatest && explicitFromLatest !== normalizedSavedCountry
      ? explicitFromLatest
      : explicitFromHistory && explicitFromHistory !== normalizedSavedCountry
        ? explicitFromHistory
        : undefined;

  const deterministicName = extractCustomerNameFromMessages([
    ...historyInboundMessages,
    ...rawInput.latestCustomerMessages,
  ]);
  const deterministicCity = extractCustomerCityFromMessages([
    ...historyInboundMessages,
    ...rawInput.latestCustomerMessages,
  ]);
  const preDetectedExperience = detectExperienceFromMessages({
    history: rawInput.history,
    latestCustomerMessages: rawInput.latestCustomerMessages,
    existingLevel: rawInput.customerMemory?.priorExperience,
    existingDetails: rawInput.customerMemory?.experienceDetails,
    existingMotivation: rawInput.customerMemory?.motivation,
  });

  if (detectDeterministicOptOut(rawInput.latestCustomerMessages)) {
    return {
      replyText:
        'Entendido, sin problema. No te enviaremos más mensajes por aquí. ¡Que tengas un excelente día!',
      suggestedStatus: 'no_interesado',
      optOutDetected: true,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: false,
      extractedCustomerName: deterministicName || undefined,
      extractedCustomerCity: deterministicCity || undefined,
      extractedCustomerCountry: deterministicCountryChange,
      extractedExperienceLevel:
        preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
      extractedMotivation: preDetectedExperience.motivation || undefined,
      attemptsLog,
      validatorPassed: true,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'Opt-out detectado por regla determinista.',
    };
  }

  const needsClarification = Boolean(rawInput.needsProductClarification);
  const effectiveLinkAlreadySent =
    typeof rawInput.customerMemory?.receivedEnrollmentLink === 'boolean'
      ? rawInput.customerMemory.receivedEnrollmentLink
      : rawInput.linkAlreadySent;
  const input: AISalesTurnInput =
    effectiveLinkAlreadySent !== rawInput.linkAlreadySent
      ? { ...rawInput, linkAlreadySent: effectiveLinkAlreadySent }
      : rawInput;

  const hasInboundImages = Boolean(input.inboundImages && input.inboundImages.length > 0);
  const purchaseConfirmedByCustomer = isExplicitCustomerPurchaseConfirmation({
    latestCustomerMessages: input.latestCustomerMessages,
    history: input.history,
  });
  const accessAlreadyNotifiedForProduct = hasAlreadySentAccessNotification({
    productId: input.product.id,
    customerMemory: input.customerMemory,
    history: input.history,
  });

  if (
    !hasInboundImages &&
    purchaseConfirmedByCustomer &&
    !accessAlreadyNotifiedForProduct &&
    input.currentStatus !== 'compra_confirmada'
  ) {
    return {
      replyText: CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE,
      suggestedStatus: 'compra_reportada',
      detectedBuyingStage: 'compra_reportada',
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: true,
      escalatedToHuman: false,
      aiUnavailable: false,
      isPurchaseAccessNotification: true,
      extractedCustomerName: deterministicName || undefined,
      extractedCustomerCity: deterministicCity || undefined,
      extractedCustomerCountry: deterministicCountryChange,
      extractedExperienceLevel:
        preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
      extractedMotivation: preDetectedExperience.motivation || undefined,
      selectedMedia: null,
      selectedMediaItems: [],
      selectedMediaIds: [],
      attemptsLog,
      validatorPassed: true,
      validatorReasons: [],
      regenerated: false,
      reasoning:
        'Cliente confirmó explícitamente su compra/inscripción: se envió felicitación e instrucciones de acceso al correo registrado en Hotmart (compra declarada por el cliente).',
    };
  }

  const authorizedAffiliateLink = input.product.affiliateLink.trim();
  const waitingEnrollmentAnswer = isWaitingForEnrollmentAnswer(input.history);
  const waitingPriceAnswer = isWaitingForPriceOfferAnswer(input.history);
  const pureAffirmativeEnrollment =
    !needsClarification &&
    waitingEnrollmentAnswer &&
    !waitingPriceAnswer &&
    !input.linkAlreadySent &&
    isAffirmativeEnrollmentReply(input.latestCustomerMessages);
  const pureExplicitLinkRequest =
    !needsClarification &&
    !waitingPriceAnswer &&
    customerExplicitlyRequestsEnrollmentLink(input.latestCustomerMessages) &&
    (!input.linkAlreadySent || customerExplicitlyAskedForLinkAgain(input.latestCustomerMessages));

  if (authorizedAffiliateLink && (pureAffirmativeEnrollment || pureExplicitLinkRequest)) {
    const closingText = buildEnrollmentClosingMessage(authorizedAffiliateLink);
    const ctaEnrollment = buildCtaEnrollmentPayload(input, closingText, true);
    return {
      replyText: closingText,
      suggestedStatus: 'enlace_enviado',
      detectedBuyingStage: 'enlace_enviado',
      optOutDetected: false,
      linkIncluded: true,
      ctaEnrollment,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: false,
      extractedCustomerName: deterministicName || undefined,
      extractedCustomerCity: deterministicCity || undefined,
      extractedCustomerCountry: deterministicCountryChange,
      extractedExperienceLevel:
        preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
      extractedMotivation: preDetectedExperience.motivation || undefined,
      selectedMedia: null,
      selectedMediaItems: [],
      selectedMediaIds: [],
      attemptsLog,
      validatorPassed: true,
      validatorReasons: [],
      regenerated: false,
      reasoning: pureAffirmativeEnrollment
        ? 'Cierre de venta automático: el cliente aceptó la invitación de inscripción y se envió de inmediato el enlace de Hotmart de la ficha.'
        : 'Envío inmediato del enlace oficial de inscripción solicitado directamente por el cliente.',
    };
  }

  const ai = getGeminiClient(hooks);
  if (!ai) {
    return {
      replyText: '',
      suggestedStatus: input.currentStatus,
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      errorType: 'CONFIG_ERROR',
      isTemporaryError: false,
      technicalError: 'Configuración pendiente: falta GEMINI_API_KEY en el servidor.',
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'GEMINI_API_KEY no configurada en el servidor.',
    };
  }

  const aiTurnStartedAt = performance.now();
  let validatorTotalMs = 0;

  try {
    const sentImageIdsInHistory = new Set(
      input.history
        .map((m) => (m.status?.startsWith('image:') ? m.status.slice('image:'.length).trim() : ''))
        .filter(Boolean),
    );
    const eligibleMedia = (input.availableMedia || []).filter(
      (m) =>
        m.isActive &&
        Boolean(m.imageUrl.trim()) &&
        m.purpose !== 'enlace' &&
        (!m.productId || m.productId === input.product.id) &&
        !sentImageIdsInHistory.has(m.id),
    );
    const maxMediaForTurn = Math.max(
      0,
      Math.min(3, input.maxMediaForTurn ?? (eligibleMedia.length > 0 ? 3 : 0)),
    );
    const customerAskedGuarantee = customerAskedAboutGuaranteeTrustOrRefund(
      input.latestCustomerMessages,
    );
    const customerAskedPortada = customerAskedForCourseCover(input.latestCustomerMessages);
    const guaranteeResendCandidate =
      input.guaranteeResendMedia &&
      input.guaranteeResendMedia.isActive &&
      input.guaranteeResendMedia.imageUrl.trim() &&
      input.guaranteeResendMedia.purpose === 'garantia' &&
      (!input.guaranteeResendMedia.productId || input.guaranteeResendMedia.productId === input.product.id)
        ? input.guaranteeResendMedia
        : null;
    const portadaResendCandidate =
      (input.portadaResendMedia &&
      input.portadaResendMedia.isActive &&
      input.portadaResendMedia.imageUrl.trim() &&
      input.portadaResendMedia.purpose === 'portada' &&
      (!input.portadaResendMedia.productId || input.portadaResendMedia.productId === input.product.id)
        ? input.portadaResendMedia
        : null) ||
      (input.availableMedia || []).find(
        (m) =>
          m.isActive &&
          Boolean(m.imageUrl.trim()) &&
          m.purpose === 'portada' &&
          (!m.productId || m.productId === input.product.id) &&
          sentImageIdsInHistory.has(m.id),
      ) ||
      null;
    const toPortadaOutput = (rec: ProductMediaRecord, isResend = false): SelectedMediaOutput => ({
      mediaId: rec.id,
      purpose: rec.purpose,
      title: rec.title,
      imageUrl: rec.imageUrl,
      caption: (rec.caption || '').trim().slice(0, 1024),
      ...(isResend ? { isResend: true } : {}),
    });
    const toGarantiaOutput = (rec: ProductMediaRecord, isResend = false): SelectedMediaOutput => ({
      mediaId: rec.id,
      purpose: rec.purpose,
      title: rec.title,
      imageUrl: rec.imageUrl,
      // La imagen de garantía se envía SIN caption para no repetir el texto de los 7 días debajo
      caption: '',
      ...(isResend ? { isResend: true } : {}),
    });
    const bonusesAlreadyListed = historyAlreadyListedBonuses(input.history, input.product);
    const presentationAlreadySent =
      Boolean(input.introInfoAlreadySent) ||
      Boolean(input.customerMemory?.introInfoSent) ||
      input.history.some(
        (m) =>
          m.direction === 'saliente' &&
          m.sender === 'ia' &&
          (m.body.match(/✅/g) || []).length >= 2,
      );
    const welcomeAlreadySent =
      Boolean(input.customerMemory?.welcomeSent) ||
      input.history.some((m) => m.direction === 'saliente' && m.sender !== 'cliente');
    const isReturningGreeting = isReturningGreetingOnly({
      latestCustomerMessages: input.latestCustomerMessages,
      history: input.history,
      memory: input.customerMemory,
    });
    const purchaseReported =
      purchaseConfirmedByCustomer && input.currentStatus !== 'compra_confirmada';
    const courseInfoRx =
      /\b(?:info(?:rmaci[oó]n)?|qu[eé]\s+(?:incluye|trae|contiene|aprender[eé])|de\s+qu[eé]\s+trata|detalles?\s+del\s+curso|cu[eé]ntame\s+(?:del|sobre\s+el)\s+curso|quiero\s+saber\s+(?:m[aá]s|del\s+curso)|me\s+das\s+info)\b/i;
    const customerAskedCourseInfo =
      courseInfoRx.test(input.latestCustomerMessages.join(' ')) ||
      (!presentationAlreadySent &&
        input.history.some((m) => m.direction === 'entrante' && courseInfoRx.test(m.body)));

    const resolvePresentationMedia = (): {
      portada: SelectedMediaOutput | null;
      bonos: SelectedMediaOutput | null;
      garantia: SelectedMediaOutput | null;
    } => {
      const eligibleGarantia = eligibleMedia.find(
        (m) => m.isActive && m.purpose === 'garantia',
      );
      if (maxMediaForTurn <= 0) {
        return {
          portada: null,
          bonos: null,
          garantia:
            customerAskedGuarantee && guaranteeResendCandidate
              ? toGarantiaOutput(guaranteeResendCandidate, true)
              : null,
        };
      }
      const portadaRec = eligibleMedia.find((m) => m.isActive && m.purpose === 'portada');
      const bonosRec = eligibleMedia.find((m) => m.isActive && m.purpose === 'bonos');
      const portada: SelectedMediaOutput | null =
        portadaRec && maxMediaForTurn >= 1
          ? toPortadaOutput(portadaRec, false)
          : null;
      const remainingAfterPortada = maxMediaForTurn - (portada ? 1 : 0);
      const bonos: SelectedMediaOutput | null =
        bonosRec && remainingAfterPortada >= 1
          ? {
              mediaId: bonosRec.id,
              purpose: bonosRec.purpose,
              title: bonosRec.title,
              imageUrl: bonosRec.imageUrl,
              // En el Mensaje 2 de la presentación, la imagen de bonos se envía SIN caption
              caption: '',
            }
          : null;
      const remainingAfterBonos = remainingAfterPortada - (bonos ? 1 : 0);
      const garantia: SelectedMediaOutput | null =
        eligibleGarantia && remainingAfterBonos >= 1
          ? toGarantiaOutput(eligibleGarantia, false)
          : customerAskedGuarantee && guaranteeResendCandidate
            ? toGarantiaOutput(guaranteeResendCandidate, true)
            : null;
      return { portada, bonos, garantia };
    };

    const hasAnySelectedId = (ids?: string[]): boolean =>
      Array.isArray(ids) && ids.some((id) => typeof id === 'string' && id.trim().length > 0);

    const buildCtaPayload = (bodyText: string, linkIncluded: boolean): CtaEnrollmentPayload | null =>
      buildCtaEnrollmentPayload(input, bodyText, linkIncluded);

    const resolvedPriceFlow: ResolvedPriceFlow =
      input.priceFlow === 'direct' ? 'direct' : 'ask_first';
    const customerAskedPrice = didCustomerAskAboutPriceInConversation(
      input.history,
      input.latestCustomerMessages,
    );
    const waitingPriceOfferAnswer = isWaitingForPriceOfferAnswer(input.history);
    const answeringPriceOffer =
      waitingPriceOfferAnswer && !isPriceOfferRejection(input.latestCustomerMessages);
    const joinedLatestCustomer = input.latestCustomerMessages.join(' ');
    const answeringEnrollmentOffer =
      waitingEnrollmentAnswer &&
      !waitingPriceOfferAnswer &&
      !input.linkAlreadySent &&
      !isEnrollmentRejectionOrHesitation(input.latestCustomerMessages) &&
      !customerAskedAboutPriceOrPayment(input.latestCustomerMessages) &&
      !customerAskedAboutInstallments(input.latestCustomerMessages) &&
      !customerAskedAboutClassFormat(input.latestCustomerMessages) &&
      !customerAskedGuarantee &&
      !/[?¿]/.test(joinedLatestCustomer) &&
      !/\bsi\s+(?:no|el|la|los|las|me|te|se|hay|es|puedo|tengo|funciona|sirve|gusta)\b/i.test(
        joinedLatestCustomer,
      ) &&
      /\b(?:s[ií]+p*|s[ií]+|claro|por\s+supuesto|est[aá]\s+bien|dale|vamos|me\s+interesa|env[ií]amelo|m[aá]ndamelo|p[aá]samelo|quiero\s+inscribirme|ay[uú]dame|perfecto|de\s+acuerdo|ok(?:ay)?|vale|listo|adelante)\b/i.test(
        joinedLatestCustomer,
      );
    const hasLocationCueInLatest = hasCountryOrLocationCue(input.latestCustomerMessages);
    const hasLocationCueInHistory = hasCountryOrLocationCue(historyInboundMessages);
    const knownNameForTurn = (input.customerName || input.customerMemory?.name || deterministicName || '').trim();
    const knownCityForTurn = (input.customerCity || input.customerMemory?.city || deterministicCity || '').trim();
    const knownCountryForPreCheck = (
      explicitFromLatest ||
      normalizedSavedCountry ||
      explicitFromHistory ||
      ''
    ).trim();

    const customerAskedPriceInLatest = customerAskedAboutPriceOrPayment(input.latestCustomerMessages);
    const customerAskedInstallmentsInLatest = customerAskedAboutInstallments(input.latestCustomerMessages);
    const customerAskedFormatOnlyTurn =
      customerAskedAboutClassFormat(input.latestCustomerMessages) &&
      !courseInfoRx.test(joinedLatestCustomer);
    const customerDeclinedSmallTalk =
      /(?:no\s+(?:te\s+)?(?:quiero|puedo|voy\s+a)\s+decir|prefiero\s+no\s+decir|sin\s+dar\s+(?:mi\s+)?(?:nombre|ciudad)|solo\s+(?:dame|quiero)\s+(?:la\s+)?info|ve\s+al\s+grano)/i.test(
        joinedLatestCustomer,
      );

    const nonWelcomeOutbound = input.history.filter(
      (m) => m.direction === 'saliente' && m.sender !== 'cliente' && m.status !== 'welcome_message',
    );
    const alreadyAskedNameAfterWelcome = nonWelcomeOutbound.some((m) =>
      /(?:cu[aá]l\s+es\s+tu\s+nombre|c[oó]mo\s+te\s+llamas|me\s+(?:compartes|das|dices)\s+tu\s+nombre)\s*\??/i.test(
        m.body,
      ),
    );
    const alreadyAskedCityAfterWelcome = nonWelcomeOutbound.some((m) =>
      /(?:de\s+qu[eé]|desde\s+qu[eé])\s+ciudad|cu[aá]l\s+es\s+tu\s+ciudad/i.test(m.body),
    );
    const experienceAlreadyAsked =
      Boolean(input.customerMemory?.experienceAsked) ||
      input.history.some(
        (m) => m.direction === 'saliente' && m.sender !== 'cliente' && isAskingPriorExperienceQuestion(m.body),
      );

    const canRunConsultativeDiscovery =
      !hasInboundImages &&
      welcomeAlreadySent &&
      !presentationAlreadySent &&
      !needsClarification &&
      !answeringPriceOffer &&
      !answeringEnrollmentOffer &&
      !purchaseReported &&
      !isReturningGreeting &&
      !customerDeclinedSmallTalk &&
      !customerAskedPriceInLatest &&
      !customerAskedInstallmentsInLatest &&
      !customerAskedFormatOnlyTurn &&
      !customerAskedGuarantee &&
      !pureExplicitLinkRequest &&
      !isPriceOfferRejection(input.latestCustomerMessages) &&
      !isEnrollmentRejectionOrHesitation(input.latestCustomerMessages);

    let missingIdentityField: 'name' | 'city' | null = null;
    let isConsultativeDiscoveryTurn = false;
    if (canRunConsultativeDiscovery) {
      if (
        !knownNameForTurn &&
        (knownCityForTurn || knownCountryForPreCheck || hasLocationCueInLatest) &&
        !alreadyAskedNameAfterWelcome
      ) {
        missingIdentityField = 'name';
        isConsultativeDiscoveryTurn = true;
      } else if (
        knownNameForTurn &&
        !knownCityForTurn &&
        !knownCountryForPreCheck &&
        !hasLocationCueInLatest &&
        !alreadyAskedCityAfterWelcome
      ) {
        missingIdentityField = 'city';
        isConsultativeDiscoveryTurn = true;
      } else if (preDetectedExperience.level === 'desconocida' && !experienceAlreadyAsked) {
        isConsultativeDiscoveryTurn = true;
      }
    }

    const justCompletedExperienceDiscovery =
      welcomeAlreadySent &&
      !presentationAlreadySent &&
      !isConsultativeDiscoveryTurn &&
      !needsClarification &&
      !answeringPriceOffer &&
      !answeringEnrollmentOffer &&
      !customerAskedFormatOnlyTurn &&
      !isPriceOfferRejection(input.latestCustomerMessages) &&
      !isEnrollmentRejectionOrHesitation(input.latestCustomerMessages) &&
      preDetectedExperience.level !== 'desconocida' &&
      (experienceAlreadyAsked || Boolean(knownNameForTurn) || Boolean(knownCityForTurn));

    const turnFlags: ConsultativeTurnFlags = {
      customerAskedPrice,
      answeringPriceOffer,
      answeringEnrollmentOffer,
      isReturningGreeting,
      purchaseReported,
      isConsultativeDiscoveryTurn,
      missingIdentityField,
      justCompletedExperienceDiscovery,
      experienceLevel: preDetectedExperience.level,
      experienceDetails: preDetectedExperience.details,
      motivation: preDetectedExperience.motivation,
    };

    const isPresentationTurn = (reply: string, cityAmbiguous?: boolean): boolean => {
      if (presentationAlreadySent) return false;
      if (needsClarification || cityAmbiguous) return false;
      if ((reply.match(/✅/g) || []).length >= 2) return true;
      if (
        !isConsultativeDiscoveryTurn &&
        !answeringPriceOffer &&
        !answeringEnrollmentOffer &&
        !customerAskedFormatOnlyTurn &&
        !isReturningGreeting &&
        !purchaseReported &&
        customerAskedCourseInfo
      ) {
        return true;
      }
      return false;
    };

    const resolvedInboundImages = hasInboundImages
      ? await resolveInboundImageInlineData(input.inboundImages!)
      : [];
    const inboundDownloadFailedOnly =
      hasInboundImages &&
      resolvedInboundImages.every((img) => Boolean(img.downloadError) || !img.base64Data);

    const buildTurnImageAnalysis = (raw: RawGeminiJson): InboundImageAnalysis | undefined => {
      if (!hasInboundImages) return undefined;
      const nowIso = new Date().toISOString();
      if (inboundDownloadFailedOnly) {
        return {
          category: 'borrosa_ilegible',
          isClear: false,
          isPaymentReceipt: isPaymentReceiptHintInText(input.latestCustomerMessages),
          relatedProductId: input.product.id,
          relatedProductName: input.product.name,
          summary: 'No se pudo descargar ni visualizar la imagen; se solicitó reenvío al cliente.',
          analyzedAt: nowIso,
        };
      }
      const rawCat = normalizeInboundImageCategory(raw.imageCategory, 'otro');
      const isClear =
        typeof raw.imageIsClear === 'boolean' ? raw.imageIsClear : rawCat !== 'borrosa_ilegible';
      const isPaymentReceipt =
        Boolean(raw.imageIsPaymentReceipt) || rawCat === 'comprobante_pago';
      const category: InboundImageCategory = isPaymentReceipt
        ? 'comprobante_pago'
        : !isClear
          ? 'borrosa_ilegible'
          : rawCat;
      const summary =
        sanitizeVisualAnalysisText(raw.imageObservationSummary || '') ||
        sanitizeVisualAnalysisText(raw.reasoning || '') ||
        (isPaymentReceipt
          ? 'Comprobante de pago recibido; pendiente de verificación real en Hotmart.'
          : !isClear
            ? 'Imagen poco clara o borrosa; se pidió una fotografía más nítida.'
            : 'Imagen enviada por el cliente analizada.');
      return {
        category,
        isClear,
        isPaymentReceipt,
        relatedProductId: input.product.id,
        relatedProductName: input.product.name,
        summary,
        analyzedAt: nowIso,
      };
    };

    const preSeededCountry = knownCountryForPreCheck;
    const promptInput: AISalesTurnInput = {
      ...input,
      ...(hasInboundImages ? { inboundImages: resolvedInboundImages } : {}),
      ...(knownNameForTurn ? { customerName: knownNameForTurn } : {}),
      ...(knownCityForTurn ? { customerCity: knownCityForTurn } : {}),
      ...(preSeededCountry ? { customerCountry: preSeededCountry } : {}),
    };

    const evaluateTurnAttempt = (callResult: { raw: RawGeminiJson; modelUsed: string }, fallbackCountry?: string) => {
      const rawGeminiCountry = normalizeCountryValue(callResult.raw.extractedCustomerCountryCode);
      let resolvedCountry = normalizedSavedCountry;

      if (explicitFromLatest) {
        // El cliente expresó o corrigió explícitamente su país/ciudad en el turno actual
        resolvedCountry = explicitFromLatest;
      } else if (rawGeminiCountry) {
        if (normalizedSavedCountry) {
          // Si ya hay un país confirmado, solo se actualiza si el cliente dio un indicio real de ubicación/cambio
          // (evita que preguntas como "¿cuánto cuesta en dólares?" sobreescriban Colombia por US)
          if (rawGeminiCountry === normalizedSavedCountry || hasLocationCueInLatest) {
            resolvedCountry = rawGeminiCountry;
          }
        } else if (explicitFromHistory) {
          resolvedCountry = hasLocationCueInLatest ? rawGeminiCountry : explicitFromHistory;
        } else if (hasLocationCueInLatest || hasLocationCueInHistory) {
          // Sin país guardado: solo aceptar el país extraído por Gemini si hubo país/ubicación explícita
          // (nunca por nombre, teléfono o moneda sola)
          resolvedCountry = rawGeminiCountry;
        }
      } else if (!normalizedSavedCountry) {
        resolvedCountry = explicitFromHistory || fallbackCountry || '';
      }

      const effectiveCountry = resolvedCountry;
      const inferredCountry =
        effectiveCountry && effectiveCountry !== normalizedSavedCountry
          ? effectiveCountry
          : rawGeminiCountry &&
              rawGeminiCountry === effectiveCountry &&
              effectiveCountry === normalizedSavedCountry
            ? effectiveCountry
            : undefined;
      const rawLinkIncluded = Boolean(callResult.raw.linkIncluded) && !callResult.raw.optOutDetected;
      const customerAskedFormatOnly =
        customerAskedAboutClassFormat(input.latestCustomerMessages) &&
        !courseInfoRx.test(input.latestCustomerMessages.join(' '));
      const effectiveCountryPrices = findProductPricesForCountry(
        effectiveCountry,
        input.productPrices,
      );

      let reply = normalizeAhoraInPriceOrPromoReply(
        normalizeLocalPriceCurrencyNames(
          normalizePreviousPriceUsdFormat(
            normalizeWhatsAppSingleAsterisks(callResult.raw.replyText || ''),
            input.product.previousPrice,
          ),
          effectiveCountryPrices,
        ),
      );

      const authorizedLink = input.product.affiliateLink.trim();
      const replyAlreadyHasAuthorizedLink =
        Boolean(authorizedLink) && reply.toLowerCase().includes(authorizedLink.toLowerCase());
      const resolvedLinkIncluded =
        !callResult.raw.optOutDetected && (rawLinkIncluded || replyAlreadyHasAuthorizedLink);

      if (resolvedLinkIncluded && authorizedLink && !replyAlreadyHasAuthorizedLink && reply) {
        reply = `${reply}\n\n🔗 ${authorizedLink}`;
      }

      const wantsThreePart =
        !isConsultativeDiscoveryTurn &&
        !needsClarification &&
        !presentationAlreadySent &&
        !answeringPriceOffer &&
        !answeringEnrollmentOffer &&
        !callResult.raw.optOutDetected &&
        !resolvedLinkIncluded &&
        !callResult.raw.cityCountryAmbiguous &&
        !customerAskedFormatOnly &&
        (Boolean(callResult.raw.isThreePartPresentation) ||
          Boolean(
            (callResult.raw.presentationMessage1 || '').trim() &&
              (callResult.raw.presentationMessage2 || '').trim() &&
              (callResult.raw.presentationMessage3 || '').trim(),
          ) ||
          justCompletedExperienceDiscovery ||
          customerAskedCourseInfo);

      if (wantsThreePart) {
        const m1 = normalizeLocalPriceCurrencyNames(
          normalizePreviousPriceUsdFormat(
            normalizeWhatsAppSingleAsterisks(callResult.raw.presentationMessage1 || ''),
            input.product.previousPrice,
          ),
          effectiveCountryPrices,
        );
        const m2 = normalizeLocalPriceCurrencyNames(
          normalizePreviousPriceUsdFormat(
            normalizeWhatsAppSingleAsterisks(callResult.raw.presentationMessage2 || ''),
            input.product.previousPrice,
          ),
          effectiveCountryPrices,
        );
        const rawM3 = normalizeLocalPriceCurrencyNames(
          normalizePreviousPriceUsdFormat(
            normalizeWhatsAppSingleAsterisks(callResult.raw.presentationMessage3 || ''),
            input.product.previousPrice,
          ),
          effectiveCountryPrices,
        );
        const deferPriceInPresentation =
          resolvedPriceFlow === 'ask_first' && !customerAskedPrice;
        const m3 =
          deferPriceInPresentation &&
          !/https?:\/\//i.test(rawM3) &&
          !/\d/.test(rawM3)
            ? buildPriceInvitationQuestion(input.product)
            : rawM3;
        const { portada, bonos, garantia } = resolvePresentationMedia();
        const vPres = validateThreePartPresentation({
          message1: m1,
          message2: m2,
          message3: m3,
          product: input.product,
          otherProducts: input.otherProducts,
          latestCustomerMessages: input.latestCustomerMessages,
          customerCountry: effectiveCountry,
          productPrices: input.productPrices,
          hasPortadaMedia: Boolean(portada),
          hasBonosMedia: Boolean(bonos),
          priceFlow: resolvedPriceFlow,
          customerAskedPrice,
        });
        const m3GuaranteeSteps = !deferPriceInPresentation
          ? splitPriceGuaranteeClosingSteps(m3, garantia)
          : null;
        const presentationMessages: PresentationSequenceItem[] = m3GuaranteeSteps
          ? [{ text: m1, media: portada }, { text: m2, media: bonos }, ...m3GuaranteeSteps]
          : [
              { text: m1, media: portada },
              { text: m2, media: bonos },
              { text: m3, media: null },
            ];
        const selectedMediaItems = (
          m3GuaranteeSteps ? [portada, bonos, garantia] : [portada, bonos]
        ).filter((item): item is SelectedMediaOutput => Boolean(item));
        return {
          isThreePart: true as const,
          isPresentation: true,
          validText: vPres.valid,
          validMedia: true,
          reasons: vPres.reasons,
          mediaReasons: [] as string[],
          replyText: [m1, m2, m3].filter(Boolean).join('\n\n'),
          presentationMessages,
          selectedMediaItems,
          effectiveMediaIds: selectedMediaItems.map((item) => item.mediaId),
          linkIncluded: false,
          inferredCountry,
          effectiveCountry,
        };
      }

      const isPresentationTurnForReply = isPresentationTurn(reply, callResult.raw.cityCountryAmbiguous);
      const allowGuaranteeResendPool =
        customerAskedGuarantee &&
        guaranteeResendCandidate &&
        !eligibleMedia.some((m) => m.id === guaranteeResendCandidate.id);
      const allowPortadaResendPool =
        customerAskedPortada &&
        portadaResendCandidate &&
        !eligibleMedia.some((m) => m.id === portadaResendCandidate.id);
      const effectiveEligibleForValidation = [
        ...eligibleMedia,
        ...(allowGuaranteeResendPool ? [guaranteeResendCandidate!] : []),
        ...(allowPortadaResendPool ? [portadaResendCandidate!] : []),
      ];
      const effectiveMaxMediaForValidation =
        allowGuaranteeResendPool || allowPortadaResendPool
          ? Math.max(maxMediaForTurn, 1)
          : maxMediaForTurn;

      const eligiblePortadaRec =
        eligibleMedia.find(
          (m) =>
            m.isActive &&
            Boolean(m.imageUrl.trim()) &&
            m.purpose === 'portada' &&
            (!m.productId || m.productId === input.product.id),
        ) || null;
      const eligibleBonosRec =
        eligibleMedia.find(
          (m) =>
            m.isActive &&
            Boolean(m.imageUrl.trim()) &&
            m.purpose === 'bonos' &&
            (!m.productId || m.productId === input.product.id),
        ) || null;

      let effectiveSelectedMediaIds: string[] = Array.isArray(callResult.raw.selectedMediaIds)
        ? callResult.raw.selectedMediaIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean)
        : [];

      if (
        !callResult.raw.optOutDetected &&
        !resolvedLinkIncluded &&
        isPresentationTurnForReply &&
        eligiblePortadaRec &&
        effectiveMaxMediaForValidation >= 1
      ) {
        const restIds: string[] = [];
        for (const id of effectiveSelectedMediaIds) {
          if (id !== eligiblePortadaRec.id && !restIds.includes(id)) {
            restIds.push(id);
          }
        }
        const mentionsBonusesInReply = /\bbonos?\b|🎁/i.test(reply);
        if (
          mentionsBonusesInReply &&
          eligibleBonosRec &&
          effectiveMaxMediaForValidation >= 2 &&
          !restIds.includes(eligibleBonosRec.id)
        ) {
          restIds.unshift(eligibleBonosRec.id);
        }
        effectiveSelectedMediaIds = [eligiblePortadaRec.id, ...restIds];
        if (
          effectiveSelectedMediaIds.length > effectiveMaxMediaForValidation &&
          effectiveSelectedMediaIds.every((id) =>
            effectiveEligibleForValidation.some(
              (m) =>
                m.id === id &&
                m.isActive &&
                Boolean(m.imageUrl.trim()) &&
                (!m.productId || m.productId === input.product.id),
            ),
          )
        ) {
          effectiveSelectedMediaIds = effectiveSelectedMediaIds.slice(
            0,
            effectiveMaxMediaForValidation,
          );
        }
      } else if (
        !callResult.raw.optOutDetected &&
        !resolvedLinkIncluded &&
        allowPortadaResendPool &&
        portadaResendCandidate &&
        !effectiveSelectedMediaIds.includes(portadaResendCandidate.id)
      ) {
        effectiveSelectedMediaIds = [portadaResendCandidate.id, ...effectiveSelectedMediaIds];
      }

      const hasCtaHeader =
        resolvedLinkIncluded &&
        !input.linkAlreadySent &&
        Boolean(input.linkButtonMedia?.isActive && input.linkButtonMedia?.imageUrl.trim());
      const mediaSelected = Boolean(
        !callResult.raw.optOutDetected &&
          (hasCtaHeader ||
            (!resolvedLinkIncluded &&
              (effectiveSelectedMediaIds.length > 0 ||
                hasAnySelectedId(callResult.raw.selectedMediaIds)))),
      );

      const turnImageAnalysis = buildTurnImageAnalysis(callResult.raw);

      const textValidation = validateSalesReply({
        replyText: reply,
        product: input.product,
        otherProducts: input.otherProducts,
        needsProductClarification: needsClarification,
        linkAlreadySent: input.linkAlreadySent,
        latestCustomerMessages: input.latestCustomerMessages,
        hasSelectedMedia: mediaSelected,
        linkIncluded: resolvedLinkIncluded,
        linkUrl: callResult.raw.linkUrl || (resolvedLinkIncluded ? authorizedLink : ''),
        customerCountry: effectiveCountry,
        customerCity: (callResult.raw.extractedCustomerCity || knownCityForTurn || '').trim(),
        knownExperienceLevel: preDetectedExperience.level,
        isConsultativeDiscoveryTurn,
        productPrices: input.productPrices,
        bonusesAlreadyListed,
        isPresentationTurn: isPresentationTurnForReply,
        answeringPriceOffer: answeringPriceOffer && !resolvedLinkIncluded,
        answeringEnrollmentOffer,
        currentStatus: input.currentStatus,
        customerMemory: input.customerMemory,
        welcomeAlreadySent,
        isReturningGreeting,
        hasInboundImages,
        imageIsPaymentReceipt: Boolean(turnImageAnalysis?.isPaymentReceipt),
        imageIsUnclear: Boolean(turnImageAnalysis && !turnImageAnalysis.isClear),
      });

      const mediaValidation =
        callResult.raw.optOutDetected || resolvedLinkIncluded
          ? { valid: true, reasons: [], selectedItems: [] }
          : validateMediaSelection({
              selectedMediaIds: effectiveSelectedMediaIds,
              eligibleMedia: effectiveEligibleForValidation,
              productId: input.product.id,
              maxMediaForTurn: effectiveMaxMediaForValidation,
              latestCustomerMessages: input.latestCustomerMessages,
              replyText: reply,
              isCoursePresentation: isPresentationTurnForReply,
              customerMemory: input.customerMemory,
            });

      let resolvedMediaOutputs: SelectedMediaOutput[] = resolvedLinkIncluded
        ? []
        : mediaValidation.selectedItems.map((item) => {
            const isResend =
              (item.media.purpose === 'garantia' || item.media.purpose === 'portada') &&
              !eligibleMedia.some((m) => m.id === item.media.id);
            return {
              mediaId: item.media.id,
              purpose: item.media.purpose,
              title: item.media.title,
              imageUrl: item.media.imageUrl,
              caption: item.cleanCaption,
              ...(isResend ? { isResend: true } : {}),
            };
          });

      let singleTurnPresentationMessages: PresentationSequenceItem[] | undefined;

      if (!callResult.raw.optOutDetected && !resolvedLinkIncluded) {
        const eligibleGarantiaRec = eligibleMedia.find(
          (m) => m.isActive && m.purpose === 'garantia',
        );
        const alreadySelectedGarantia =
          resolvedMediaOutputs.find((m) => m.purpose === 'garantia') || null;
        const guaranteeOutputForTurn: SelectedMediaOutput | null =
          alreadySelectedGarantia ||
          (eligibleGarantiaRec && maxMediaForTurn >= 1
            ? toGarantiaOutput(eligibleGarantiaRec, false)
            : customerAskedGuarantee && guaranteeResendCandidate
              ? toGarantiaOutput(guaranteeResendCandidate, true)
              : null);

        if (hasPricePromoAndSevenDayGuarantee(reply) && guaranteeOutputForTurn) {
          const splitSteps = splitPriceGuaranteeClosingSteps(reply, guaranteeOutputForTurn);
          if (splitSteps) {
            singleTurnPresentationMessages = splitSteps;
            resolvedMediaOutputs = [guaranteeOutputForTurn];
          }
        } else if (customerAskedGuarantee && guaranteeOutputForTurn && !alreadySelectedGarantia) {
          if (!guaranteeOutputForTurn.isResend && maxMediaForTurn > 0) {
            resolvedMediaOutputs = [
              ...resolvedMediaOutputs.slice(0, Math.max(0, maxMediaForTurn - 1)),
              guaranteeOutputForTurn,
            ];
          } else if (guaranteeOutputForTurn.isResend) {
            resolvedMediaOutputs = [...resolvedMediaOutputs, guaranteeOutputForTurn];
          }
        }
      }

      const combinedReasons = [...textValidation.reasons, ...mediaValidation.reasons];
      if (!reply.trim()) {
        if (
          presentationAlreadySent &&
          (callResult.raw.isThreePartPresentation ||
            (callResult.raw.presentationMessage1 || '').trim().length > 0)
        ) {
          combinedReasons.unshift(
            'La presentación inicial del curso ya fue enviada anteriormente: pon isThreePartPresentation = false, deja presentationMessage1/2/3 vacíos y escribe tu respuesta directa en replyText sin repetir toda la presentación.',
          );
        } else if (combinedReasons.length === 0) {
          combinedReasons.push(
            'El campo replyText llegó vacío. Redacta una respuesta natural y completa en replyText.',
          );
        }
      }

      return {
        isThreePart: false as const,
        isPresentation: isPresentationTurnForReply,
        validText: textValidation.valid && Boolean(reply),
        validMedia: mediaValidation.valid,
        reasons: Array.from(new Set(combinedReasons)),
        mediaReasons: mediaValidation.reasons,
        replyText: reply,
        presentationMessages: singleTurnPresentationMessages,
        selectedMediaItems: resolvedMediaOutputs,
        effectiveMediaIds: effectiveSelectedMediaIds,
        linkIncluded: resolvedLinkIncluded,
        inferredCountry,
        effectiveCountry,
        inboundImageAnalysis: turnImageAnalysis,
      };
    };

    const firstCall = await invokeGeminiWithFallback({
      ai,
      input: promptInput,
      turnFlags,
      attemptsLog,
      hooks,
    });
    const v1Start = performance.now();
    const firstEval = evaluateTurnAttempt(firstCall);
    validatorTotalMs += performance.now() - v1Start;

    const resolveStageAndStatus = (
      rawSuggestedStatus: string | undefined,
      optOutDetected: boolean,
      linkIncluded: boolean,
      receiptDetectedFromImage?: boolean,
    ): { finalStatus: CommercialStatus; buyingStage: BuyingStage } => {
      if (optOutDetected) {
        return { finalStatus: 'no_interesado', buyingStage: input.customerMemory?.buyingStage || 'interesado' };
      }
      if (input.currentStatus === 'compra_confirmada') {
        return { finalStatus: 'compra_confirmada', buyingStage: 'compra_confirmada' };
      }
      if (purchaseReported || input.currentStatus === 'compra_reportada' || receiptDetectedFromImage) {
        return { finalStatus: 'compra_reportada', buyingStage: 'compra_reportada' };
      }
      const nextStatus = linkIncluded
        ? 'enlace_enviado'
        : sanitizeCommercialStatus(rawSuggestedStatus, input.currentStatus);
      // Nunca dejar que Gemini marque compra_confirmada sin verificación externa
      const safeStatus: CommercialStatus =
        nextStatus === 'compra_confirmada' ? 'compra_reportada' : nextStatus;
      const stage = detectBuyingStage({
        commercialStatus: safeStatus,
        linkSent: input.linkAlreadySent || linkIncluded,
        receivedEnrollmentLink: Boolean(input.customerMemory?.receivedEnrollmentLink) || linkIncluded,
        receivedPriceAndPromo:
          Boolean(input.customerMemory?.receivedPriceAndPromo) || answeringPriceOffer,
        expressedPurchaseIntent:
          Boolean(input.customerMemory?.expressedPurchaseIntent) || answeringEnrollmentOffer || linkIncluded,
        objections: input.customerMemory?.objections || [],
        askedQuestions: input.customerMemory?.askedQuestions || [],
        inboundMessages: [...historyInboundMessages, ...input.latestCustomerMessages],
        interactionCount: (input.customerMemory?.interactionCount || 0) + 1,
      });
      return { finalStatus: safeStatus, buyingStage: stage };
    };

    if (firstEval.validText && firstEval.validMedia) {
      const firstImageAnalysis =
        'inboundImageAnalysis' in firstEval ? firstEval.inboundImageAnalysis : buildTurnImageAnalysis(firstCall.raw);
      const isReceiptImage1 = Boolean(firstImageAnalysis?.isPaymentReceipt);
      const { finalStatus, buyingStage } = resolveStageAndStatus(
        firstCall.raw.suggestedStatus,
        Boolean(firstCall.raw.optOutDetected),
        firstEval.linkIncluded,
        isReceiptImage1,
      );
      const ctaEnrollment = buildCtaPayload(firstEval.replyText, firstEval.linkIncluded);

      const telemetry1 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        input.fallbackModel,
      );
      return {
        replyText: firstEval.replyText,
        presentationMessages: firstEval.presentationMessages,
        suggestedStatus: finalStatus,
        detectedBuyingStage: buyingStage,
        optOutDetected: Boolean(firstCall.raw.optOutDetected),
        linkIncluded: firstEval.linkIncluded,
        ctaEnrollment,
        needsHumanReview:
          Boolean(firstCall.raw.needsHumanReview) || purchaseReported || isReceiptImage1,
        escalatedToHuman: false,
        aiUnavailable: false,
        ...(firstImageAnalysis ? { inboundImageAnalysis: firstImageAnalysis } : {}),
        selectedMedia: firstEval.selectedMediaItems[0] || null,
        selectedMediaItems: firstEval.selectedMediaItems,
        selectedMediaIds: firstEval.selectedMediaItems.map((m) => m.mediaId),
        extractedCustomerName:
          (firstCall.raw.extractedCustomerName || '').trim() || deterministicName || undefined,
        extractedCustomerCity:
          (firstCall.raw.extractedCustomerCity || '').trim() || deterministicCity || undefined,
        extractedCustomerCountry: firstEval.inferredCountry || undefined,
        extractedExperienceLevel:
          preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
        extractedMotivation:
          (firstCall.raw.extractedMotivation || '').trim() ||
          preDetectedExperience.motivation ||
          undefined,
        cityCountryAmbiguous: Boolean(firstCall.raw.cityCountryAmbiguous),
        modelUsed: firstCall.modelUsed,
        attemptedModels: telemetry1.attemptedModels,
        fallbackTriggered: telemetry1.fallbackTriggered,
        primaryAttempts: telemetry1.primaryAttempts,
        fallbackAttempts: telemetry1.fallbackAttempts,
        retryAfterMs: telemetry1.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: false,
        reasoning: firstCall.raw.reasoning || '',
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    if (
      firstEval.validText &&
      !firstEval.validMedia &&
      !Boolean(firstCall.raw.optOutDetected) &&
      !firstEval.linkIncluded &&
      firstEval.isPresentation &&
      maxMediaForTurn >= 1
    ) {
      const fallbackPortada1 = eligibleMedia.find(
        (m) =>
          m.isActive &&
          Boolean(m.imageUrl.trim()) &&
          m.purpose === 'portada' &&
          (!m.productId || m.productId === input.product.id),
      );
      if (fallbackPortada1) {
        const fallbackValidRest1 = firstEval.effectiveMediaIds
          .map((id) =>
            eligibleMedia.find(
              (m) =>
                m.id === id &&
                m.isActive &&
                Boolean(m.imageUrl.trim()) &&
                (!m.productId || m.productId === input.product.id) &&
                m.id !== fallbackPortada1.id &&
                m.purpose !== 'postres' &&
                m.purpose !== 'garantia',
            ),
          )
          .filter((m): m is ProductMediaRecord => Boolean(m));
        const remainingReasons1 = firstEval.mediaReasons.filter(
          (r) =>
            !/en el mensaje de presentaci[oó]n del curso debes enviar la imagen "?portada"?/i.test(
              r,
            ),
        );
        if (remainingReasons1.length === 0) {
          const preservedRecords1 = [fallbackPortada1, ...fallbackValidRest1].slice(
            0,
            maxMediaForTurn,
          );
          const repairedMediaItems = preservedRecords1.map((m) =>
            m.purpose === 'portada'
              ? toPortadaOutput(m, false)
              : {
                  mediaId: m.id,
                  purpose: m.purpose,
                  title: m.title,
                  imageUrl: m.imageUrl,
                  caption: m.purpose === 'garantia' ? '' : (m.caption || '').trim().slice(0, 1024),
                },
          );
          const firstImageAnalysis =
            'inboundImageAnalysis' in firstEval
              ? firstEval.inboundImageAnalysis
              : buildTurnImageAnalysis(firstCall.raw);
          const isReceiptImage1 = Boolean(firstImageAnalysis?.isPaymentReceipt);
          const { finalStatus, buyingStage } = resolveStageAndStatus(
            firstCall.raw.suggestedStatus,
            Boolean(firstCall.raw.optOutDetected),
            firstEval.linkIncluded,
            isReceiptImage1,
          );
          const ctaEnrollment = buildCtaPayload(firstEval.replyText, firstEval.linkIncluded);
          const telemetry1 = summarizeAttemptModelsTelemetry(
            attemptsLog,
            input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
            input.fallbackModel,
          );
          return {
            replyText: firstEval.replyText,
            presentationMessages: firstEval.presentationMessages,
            suggestedStatus: finalStatus,
            detectedBuyingStage: buyingStage,
            optOutDetected: Boolean(firstCall.raw.optOutDetected),
            linkIncluded: firstEval.linkIncluded,
            ctaEnrollment,
            needsHumanReview:
              Boolean(firstCall.raw.needsHumanReview) || purchaseReported || isReceiptImage1,
            escalatedToHuman: false,
            aiUnavailable: false,
            ...(firstImageAnalysis ? { inboundImageAnalysis: firstImageAnalysis } : {}),
            selectedMedia: repairedMediaItems[0] || null,
            selectedMediaItems: repairedMediaItems,
            selectedMediaIds: repairedMediaItems.map((m) => m.mediaId),
            extractedCustomerName:
              (firstCall.raw.extractedCustomerName || '').trim() || deterministicName || undefined,
            extractedCustomerCity:
              (firstCall.raw.extractedCustomerCity || '').trim() || deterministicCity || undefined,
            extractedCustomerCountry: firstEval.inferredCountry || undefined,
            extractedExperienceLevel:
              preDetectedExperience.level !== 'desconocida'
                ? preDetectedExperience.level
                : undefined,
            extractedMotivation:
              (firstCall.raw.extractedMotivation || '').trim() ||
              preDetectedExperience.motivation ||
              undefined,
            cityCountryAmbiguous: Boolean(firstCall.raw.cityCountryAmbiguous),
            modelUsed: firstCall.modelUsed,
            attemptedModels: telemetry1.attemptedModels,
            fallbackTriggered: telemetry1.fallbackTriggered,
            primaryAttempts: telemetry1.primaryAttempts,
            fallbackAttempts: telemetry1.fallbackAttempts,
            retryAfterMs: telemetry1.retryAfterMs,
            attemptsLog,
            validatorPassed: true,
            validatorReasons: [],
            regenerated: false,
            reasoning: firstCall.raw.reasoning || '',
            timings: summarizeAttemptsTimings(
              attemptsLog,
              performance.now() - aiTurnStartedAt,
              validatorTotalMs,
            ),
          };
        }
      }
    }

    const retryInput: AISalesTurnInput =
      firstEval.effectiveCountry && firstEval.effectiveCountry !== normalizedSavedCountry
        ? { ...promptInput, customerCountry: firstEval.effectiveCountry }
        : promptInput;
    const secondCall = await invokeGeminiWithFallback({
      ai,
      input: retryInput,
      turnFlags,
      extraCorrection: firstEval.reasons.join(' | '),
      preferredFirstModel: firstCall.modelUsed,
      attemptsLog,
      hooks,
    });

    const v2Start = performance.now();
    const secondEval = evaluateTurnAttempt(secondCall, firstEval.inferredCountry);
    validatorTotalMs += performance.now() - v2Start;

    if (secondEval.validText) {
      const secondImageAnalysis =
        'inboundImageAnalysis' in secondEval ? secondEval.inboundImageAnalysis : buildTurnImageAnalysis(secondCall.raw);
      const isReceiptImage2 = Boolean(secondImageAnalysis?.isPaymentReceipt);
      const { finalStatus, buyingStage } = resolveStageAndStatus(
        secondCall.raw.suggestedStatus,
        Boolean(secondCall.raw.optOutDetected),
        secondEval.linkIncluded,
        isReceiptImage2,
      );

      let safeMediaItems = secondEval.validMedia ? secondEval.selectedMediaItems : [];
      let remainingMediaReasons = secondEval.validMedia ? [] : [...secondEval.mediaReasons];

      // Regla 5: No permitir que el validador elimine la portada cuando corresponde enviarla
      if (
        !secondEval.validMedia &&
        !Boolean(secondCall.raw.optOutDetected) &&
        !secondEval.linkIncluded &&
        secondEval.isPresentation &&
        maxMediaForTurn >= 1
      ) {
        const fallbackPortada = eligibleMedia.find(
          (m) =>
            m.isActive &&
            Boolean(m.imageUrl.trim()) &&
            m.purpose === 'portada' &&
            (!m.productId || m.productId === input.product.id),
        );
        if (fallbackPortada) {
          const fallbackValidRest = secondEval.effectiveMediaIds
            .map((id) =>
              eligibleMedia.find(
                (m) =>
                  m.id === id &&
                  m.isActive &&
                  Boolean(m.imageUrl.trim()) &&
                  (!m.productId || m.productId === input.product.id) &&
                  m.id !== fallbackPortada.id &&
                  m.purpose !== 'postres' &&
                  m.purpose !== 'garantia',
              ),
            )
            .filter((m): m is ProductMediaRecord => Boolean(m));
          const preservedRecords = [fallbackPortada, ...fallbackValidRest].slice(0, maxMediaForTurn);
          safeMediaItems = preservedRecords.map((m) =>
            m.purpose === 'portada'
              ? toPortadaOutput(m, false)
              : {
                  mediaId: m.id,
                  purpose: m.purpose,
                  title: m.title,
                  imageUrl: m.imageUrl,
                  caption: m.purpose === 'garantia' ? '' : (m.caption || '').trim().slice(0, 1024),
                },
          );
          remainingMediaReasons = remainingMediaReasons.filter(
            (r) =>
              !/en el mensaje de presentaci[oó]n del curso debes enviar la imagen "?portada"?/i.test(
                r,
              ),
          );
        }
      }

      const mediaError =
        remainingMediaReasons.length > 0
          ? `Imágenes omitidas por validador: ${remainingMediaReasons.join(' ')}`
          : undefined;
      const ctaEnrollment = buildCtaPayload(secondEval.replyText, secondEval.linkIncluded);

      const telemetry2 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        input.fallbackModel,
      );
      return {
        replyText: secondEval.replyText,
        presentationMessages: secondEval.presentationMessages,
        suggestedStatus: finalStatus,
        detectedBuyingStage: buyingStage,
        optOutDetected: Boolean(secondCall.raw.optOutDetected),
        linkIncluded: secondEval.linkIncluded,
        ctaEnrollment,
        needsHumanReview:
          Boolean(secondCall.raw.needsHumanReview) || purchaseReported || isReceiptImage2,
        escalatedToHuman: false,
        aiUnavailable: false,
        ...(secondImageAnalysis ? { inboundImageAnalysis: secondImageAnalysis } : {}),
        selectedMedia: safeMediaItems[0] || null,
        selectedMediaItems: safeMediaItems,
        selectedMediaIds: safeMediaItems.map((m) => m.mediaId),
        mediaError,
        extractedCustomerName:
          (secondCall.raw.extractedCustomerName || firstCall.raw.extractedCustomerName || '').trim() ||
          deterministicName ||
          undefined,
        extractedCustomerCity:
          (secondCall.raw.extractedCustomerCity || firstCall.raw.extractedCustomerCity || '').trim() ||
          deterministicCity ||
          undefined,
        extractedCustomerCountry: secondEval.inferredCountry || undefined,
        extractedExperienceLevel:
          preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
        extractedMotivation:
          (secondCall.raw.extractedMotivation || firstCall.raw.extractedMotivation || '').trim() ||
          preDetectedExperience.motivation ||
          undefined,
        cityCountryAmbiguous: Boolean(
          secondCall.raw.cityCountryAmbiguous ?? firstCall.raw.cityCountryAmbiguous,
        ),
        modelUsed: secondCall.modelUsed,
        attemptedModels: telemetry2.attemptedModels,
        fallbackTriggered: telemetry2.fallbackTriggered,
        primaryAttempts: telemetry2.primaryAttempts,
        fallbackAttempts: telemetry2.fallbackAttempts,
        retryAfterMs: telemetry2.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: true,
        reasoning: secondCall.raw.reasoning || '',
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    const fallbackImageAnalysis =
      'inboundImageAnalysis' in secondEval ? secondEval.inboundImageAnalysis : buildTurnImageAnalysis(secondCall.raw);
    const telemetryEsc = summarizeAttemptModelsTelemetry(
      attemptsLog,
      input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      input.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: fallbackImageAnalysis?.isPaymentReceipt ? 'compra_reportada' : 'seguimiento_pendiente',
      optOutDetected: Boolean(secondCall.raw.optOutDetected),
      linkIncluded: false,
      needsHumanReview: true,
      escalatedToHuman: true,
      aiUnavailable: false,
      ...(fallbackImageAnalysis ? { inboundImageAnalysis: fallbackImageAnalysis } : {}),
      extractedCustomerName:
        (secondCall.raw.extractedCustomerName || firstCall.raw.extractedCustomerName || '').trim() ||
        deterministicName ||
        undefined,
      extractedCustomerCity:
        (secondCall.raw.extractedCustomerCity || firstCall.raw.extractedCustomerCity || '').trim() ||
        deterministicCity ||
        undefined,
      extractedCustomerCountry: secondEval.inferredCountry || undefined,
      extractedExperienceLevel:
        preDetectedExperience.level !== 'desconocida' ? preDetectedExperience.level : undefined,
      extractedMotivation:
        (secondCall.raw.extractedMotivation || firstCall.raw.extractedMotivation || '').trim() ||
        preDetectedExperience.motivation ||
        undefined,
      cityCountryAmbiguous: Boolean(
        secondCall.raw.cityCountryAmbiguous ?? firstCall.raw.cityCountryAmbiguous,
      ),
      modelUsed: secondCall.modelUsed,
      attemptedModels: telemetryEsc.attemptedModels,
      fallbackTriggered: telemetryEsc.fallbackTriggered,
      primaryAttempts: telemetryEsc.primaryAttempts,
      fallbackAttempts: telemetryEsc.fallbackAttempts,
      retryAfterMs: telemetryEsc.retryAfterMs,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: secondEval.reasons,
      regenerated: true,
      reasoning: `Respuesta bloqueada por validador tras regeneración: ${secondEval.reasons.join('; ')}`,
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  } catch (err) {
    const classification = classifyGeminiError(err);
    const telemetryErr = summarizeAttemptModelsTelemetry(
      attemptsLog,
      input.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      input.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: input.currentStatus,
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      errorHttpStatus: classification.httpStatus,
      errorType: classification.errorType,
      isTemporaryError: classification.isTemporary,
      retryAfterMs: telemetryErr.retryAfterMs ?? classification.retryAfterMs,
      technicalError: classification.sanitizedMessage,
      modelUsed: telemetryErr.lastModelUsed || EXCLUSIVE_GEMINI_MODEL,
      attemptedModels: telemetryErr.attemptedModels,
      fallbackTriggered: telemetryErr.fallbackTriggered,
      primaryAttempts: telemetryErr.primaryAttempts,
      fallbackAttempts: telemetryErr.fallbackAttempts,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'Falló la generación con Gemini tras reintentos y modelo de respaldo.',
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  }
}

function normalizeWhatsAppSingleAsterisks(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/g, '*$1*').trim();
}

function normalizeAhoraInPriceOrPromoReply(text: string): string {
  if (!text || !/\bhoy\b/i.test(text)) return text;
  const mentionsPriceOrPromo =
    /\b(?:promoci[oó]n|precio|cuesta|costaba|vale|d[oó]lares|soles|pesos)\b|US\s*\$|S\/\s*\d/i.test(
      text,
    );
  if (!mentionsPriceOrPromo) return text;
  return text.replace(/\bhoy\b/gi, (match) =>
    match[0] === match[0].toUpperCase() ? 'Ahora' : 'ahora',
  );
}

export function normalizePreviousPriceUsdFormat(
  text: string,
  previousPrice: number | null | undefined,
): string {
  if (
    typeof previousPrice !== 'number' ||
    !Number.isFinite(previousPrice) ||
    previousPrice <= 0
  ) {
    return text;
  }
  const prevTwoDecimals = previousPrice.toFixed(2);
  const rawStr = String(previousPrice);
  const candidates = Array.from(new Set([prevTwoDecimals, rawStr]))
    .sort((a, b) => b.length - a.length)
    .map((val) => val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const numGroup = `(?:${candidates.join('|')})`;

  let out = text.replace(
    new RegExp(
      `\\*US\\s*\\$\\s*${numGroup}(?!\\d)\\*(?:\\s+(?:d[oó]lares|USD))?`,
      'gi',
    ),
    `*US$ ${prevTwoDecimals} dólares*`,
  );
  out = out.replace(
    new RegExp(
      `US\\s*\\$\\s*${numGroup}(?!\\d)(?!\\*)(?:\\s+(?:d[oó]lares|USD))?\\b`,
      'gi',
    ),
    `US$ ${prevTwoDecimals} dólares`,
  );
  return out;
}

export function normalizeLocalPriceCurrencyNames(
  text: string,
  localPrices: ProductPriceRecord[] | undefined,
): string {
  if (!text || !localPrices || localPrices.length === 0) return text;
  let out = text;
  const nonUsd = [...localPrices]
    .filter((lp) => (lp.currency || '').trim().toUpperCase() !== 'USD' && lp.displayText.trim())
    .sort((a, b) => b.displayText.length - a.displayText.length);

  for (const lp of nonUsd) {
    const dt = lp.displayText.trim();
    const words = getCurrencyWords(lp.currency, lp.countryCode).trim();
    const fullLocal = formatLocalDisplayWithCurrencyName(lp);
    if (!words || !fullLocal || fullLocal === dt) continue;

    const startsDigit = /^\d/.test(dt);
    const endsDigit = /\d$/.test(dt);
    const dtPattern = `${startsDigit ? '(?<!\\d)' : ''}${dt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${endsDigit ? '(?!\\d)' : ''}`;
    const wordsEsc = words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Case 1: "*S/ 70.00* soles" or "*S/ 70.00*" -> "*S/ 70.00 soles*"
    out = out.replace(
      new RegExp(`\\*${dtPattern}\\*(?:\\s+${wordsEsc}\\b)?`, 'gi'),
      `*${fullLocal}*`,
    );

    // Case 2: unstarred "S/ 70.00" (not followed by "*" or already followed by currency words) -> "S/ 70.00 soles"
    out = out.replace(
      new RegExp(`${dtPattern}(?!\\*)(?!\\s+${wordsEsc}\\b)`, 'gi'),
      fullLocal,
    );
  }

  return out;
}

function buildIntroInfoSystemInstruction(params: {
  product: ProductSheet;
  sellerName?: string;
  customerName?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  styleGuide?: string;
  availableMedia?: ProductMediaRecord[];
  maxMediaForTurn?: number;
  priceFlow?: ResolvedPriceFlow;
  customerAskedPrice?: boolean;
  extraCorrection?: string;
}): string {
  const sellerName = (params.sellerName || '').trim() || 'María';
  const knownName = (params.customerName || '').trim();
  const knownCountry = normalizeCountryValue(params.customerCountry);
  const styleGuide = (params.styleGuide || '').trim() || DEFAULT_STYLE_GUIDE;
  const usingDefaultStyleGuide = styleGuide === DEFAULT_STYLE_GUIDE;
  const hasPrice = params.product.price !== null && Number.isFinite(params.product.price) && params.product.price > 0;
  const hasPreviousPrice =
    typeof params.product.previousPrice === 'number' &&
    Number.isFinite(params.product.previousPrice) &&
    params.product.previousPrice > 0;
  const hasActivePromo = Boolean((params.product.activePromotions || '').trim());
  const localPrices = findProductPricesForCountry(knownCountry, params.productPrices);
  const countryIsUsd =
    localPrices.length > 0 &&
    localPrices.every((lp) => lp.currency.trim().toUpperCase() === 'USD');
  const bonusesCount = (params.product.bonuses || []).map((b) => b.trim()).filter(Boolean).length;
  const hasBonuses = bonusesCount > 0;
  const hasGuarantee = Boolean((params.product.guarantee || '').trim());
  const prevTwoDecimals = hasPreviousPrice ? params.product.previousPrice!.toFixed(2) : '';
  const resolvedFlow: ResolvedPriceFlow = params.priceFlow === 'direct' ? 'direct' : 'ask_first';
  const deferPriceInPresentation = resolvedFlow === 'ask_first' && !params.customerAskedPrice;

  let priceInstruction = 'El precio está PENDIENTE en la ficha: NO menciones ningún precio ni cifra monetaria.';
  if (localPrices.length > 0 && !countryIsUsd && hasPrice) {
    const fullLocal = formatLocalDisplayWithCurrencyName(localPrices[0]);
    if (hasPreviousPrice && hasActivePromo) {
      priceInstruction = `Sigue EXACTAMENTE estos 5 bloques separados por una línea en blanco (máximo 5 emojis total):
🎉 *¡Tenemos una promoción especial para ti!*

🔥 Ahora puedes conseguirlo por solo *${fullLocal}* (equivale a ${params.product.price} dólares).

Antes tenía un precio de US$ ${prevTwoDecimals} dólares, pero ahora puedes aprovechar este precio promocional 😍

Además tienes *7 días de garantía* para probarlo con tranquilidad ✅

¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?`;
    } else {
      priceInstruction = `Incluye la garantía de *7 días*, el precio local exacto con el nombre de la moneda hablando directo (ej. "queda en *${fullLocal}*")${!hasPreviousPrice && !hasActivePromo ? ' SIN mencionar promociones ni precios anteriores,' : ''} y termina con UNA sola pregunta final.`;
    }
  } else if (hasPrice) {
    if (hasPreviousPrice && hasActivePromo) {
      priceInstruction = `Sigue EXACTAMENTE estos 5 bloques separados por una línea en blanco (máximo 5 emojis total, SIN añadir "equivale a"):
🎉 *¡Tenemos una promoción especial para ti!*

🔥 Ahora puedes conseguirlo por solo *${params.product.price} dólares*.

Antes tenía un precio de US$ ${prevTwoDecimals} dólares, pero ahora puedes aprovechar este precio promocional 😍

Además tienes *7 días de garantía* para probarlo con tranquilidad ✅

¡No dejes pasar esta oportunidad! ❤️ ¿Te gustaría que te ayude con tu inscripción?`;
    } else {
      priceInstruction = `Incluye la garantía de *7 días*, el precio oficial en dólares (*${params.product.price} dólares*, SIN "equivale a") y aclara: "Al inscribirte lo verás en tu moneda."${!hasPreviousPrice && !hasActivePromo ? ' NO menciones promociones ni precios anteriores.' : ''} Termina con UNA sola pregunta final.`;
    }
  }

  const expectedPriceInvitation = buildPriceInvitationQuestion(params.product);
  const hasBonusConfigured = hasConfiguredSpecialBonus(params.product);
  const message3Instruction = deferPriceInPresentation
    ? `3. message3Text (Mensaje 3 — MODO ask_first ACTIVO):
   - Como el flujo es ask_first y el cliente aún NO preguntó por el precio, NO incluyas precio, promoción ni garantía aquí.
   - Escribe ÚNICAMENTE esta pregunta exacta: "${expectedPriceInvitation}"${hasBonusConfigured ? ' (conservando *bono especial* y *sin compromiso* en negrita)' : ' (este producto NO tiene bonos configurados: NO inventes ni menciones "bono especial")'}`
    : `3. message3Text (Mensaje 3):
   - ${hasGuarantee ? 'Incluye la garantía de *7 días* UNA sola vez dentro del bloque (el sistema adjuntará la imagen oficial de garantía sin texto debajo inmediatamente después; NO repitas la garantía después ni escribas dos frases sobre los 7 días).' : 'Mención breve del respaldo del curso si aplica en la ficha.'}
   - ${priceInstruction}
   - Cierra con UNA sola pregunta abierta final (exactamente 1 signo "?"). Usa "ahora" y NUNCA "hoy".`;

  const isPostresIntro = isPostresEnVasoProduct(params.product);
  const introProductSection = isPostresIntro
    ? `NOMBRE Y FORMATO DEL PRODUCTO:
- Llama siempre al curso "*curso de postres en vaso*" (con un solo asterisco en negrita la primera vez).
- PROHIBIDO usar el título largo "Postres en Vaso Emprende desde Casa" en esta presentación.
- Descríbelo como "*curso 100 % online*" (ejemplo: "El *curso de postres en vaso* es un *curso 100 % online* ideal para aprender desde cero y empezar tu propio negocio").
- PROHIBIDO usar las palabras "video" ni "videos" en esta presentación ni en la lista de lo que incluye (aunque aparezcan en la ficha). Di "más de 40 clases paso a paso".

ESTRUCTURA OBLIGATORIA DE LOS 3 MENSAJES SEGUIDOS (intro_info · price_flow="${resolvedFlow}"):
1. message1Text (Mensaje 1):
   - Saludo corto y cálido${knownName ? ` (usando ${knownName})` : ''}, presentando el *curso de postres en vaso*${knownCountry ? ' SIN pedirle el país porque ya lo confirmó' : ''}.
   - Una línea explicando que el *curso de postres en vaso* es un *curso 100 % online* (solo con datos de la ficha).
   - Lista con "✅" de lo que incluye usando "más de 40 clases paso a paso" y puntos reales de la ficha (4 a 5 puntos claros, SIN las palabras "video" ni "videos").
   - NO menciones bonos (🎁) ni precios aquí. (El sistema enviará automáticamente la imagen de portada después de este Mensaje 1).`
    : `NOMBRE Y FORMATO DEL PRODUCTO:
- Usa el nombre oficial del producto: "*${params.product.name}*" (en negrita con un solo asterisco la primera vez).
- Usa EXCLUSIVAMENTE la descripción, módulos, beneficios y contenido reales de su ficha.

ESTRUCTURA OBLIGATORIA DE LOS 3 MENSAJES SEGUIDOS (intro_info · price_flow="${resolvedFlow}"):
1. message1Text (Mensaje 1):
   - Saludo corto y cálido${knownName ? ` (usando ${knownName})` : ''}, presentando *${params.product.name}*${knownCountry ? ' SIN pedirle el país porque ya lo confirmó' : ''}.
   - Una línea explicando de qué trata el curso/producto según su ficha oficial.
   - Lista con "✅" de 4 a 5 puntos reales incluidos en la ficha (módulos, beneficios o características).
   - NO menciones bonos (🎁) ni precios aquí. (El sistema enviará automáticamente la imagen de portada después de este Mensaje 1).`;

  const rules = `Eres el asistente virtual de ${sellerName}. El cliente escribió por primera vez, recibió el mensaje de bienvenida y aún no ha respondido. Ahora debes enviarle la presentación del curso dividida en 3 MENSAJES SEGUIDOS por WhatsApp, escribiendo siempre en primera persona del singular ("te cuento", "me compartes"), nunca "nos".

GUÍA DE ESTILO EDITORIAL OBLIGATORIA (CONFIGURABLE EN SETTINGS):
${styleGuide}

${buildPersuasiveMarketingSection(params.product, 'intro_info', usingDefaultStyleGuide)}

DATOS YA CONOCIDOS DEL CLIENTE:
- Nombre conocido: ${knownName || 'no confirmado'}
- País conocido: ${knownCountry ? `${formatCountryLabel(knownCountry)} (YA confirmado: PROHIBIDO volver a preguntarle de qué país es o desde qué país realiza su compra)` : 'aún no confirmado (NUNCA lo deduzcas por nombre, teléfono ni moneda)'}

${introProductSection}
2. message2Text (Mensaje 2):
   - ${hasBonuses ? `Introducción corta (por ejemplo: "Y además te llevas ${bonusesCount} bonos 🎁") seguida de TODOS los ${bonusesCount} bonos reales de la ficha, UNO POR LÍNEA con "🎁" y una explicación de pocas palabras de cada uno.` : 'Introducción corta destacando que el acceso incluye recursos prácticos adicionales.'}
   - NO menciones precios aquí. (El sistema enviará automáticamente la imagen de bonos sin caption después de este Mensaje 2).
${message3Instruction}

${buildCustomerPricingSection(params.product, params.customerCountry, params.productPrices, { compactNoPromoTemplates: deferPriceInPresentation })}

REGLAS ESTRICTAS DE FORMATO Y VERACIDAD:
- Usa negritas de WhatsApp con UN solo asterisco *así*. NUNCA uses **doble asterisco**.
- PROHIBIDO incluir el enlace de compra o cualquier URL.
- PROHIBIDO usar frases que anuncien o describan las imágenes ("te comparto", "te envío", "te adjunto", "aquí tienes la imagen", "la portada", "el collage").
- Di "promoción" o "precio promocional" solo si hay datos en "Promociones vigentes (active_promotions)". PROHIBIDO mencionar fechas límite, cupos, cronómetros ni "por tiempo limitado" salvo que active_promotions los indique expresamente, y en ese caso úsalos tal cual.
- Usa EXCLUSIVAMENTE datos de la ficha oficial abajo; jamás inventes módulos, bonos, cifras ni promesas.

${buildProductContext(params.product)}`;

  if (params.extraCorrection) {
    return `${rules}

CORRECCIÓN OBLIGATORIA DEL VALIDADOR (EL BORRADOR ANTERIOR FUE RECHAZADO):
${params.extraCorrection}
Reescribe los 3 mensajes cumpliendo estrictamente todas las reglas.`;
  }

  return rules;
}

interface IntroInfoRawJson {
  message1Text?: string;
  message2Text?: string;
  message3Text?: string;
  reasoning?: string;
}

async function callIntroInfoModelWithRetries(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  model: string;
  product: ProductSheet;
  sellerName?: string;
  customerName?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  styleGuide?: string;
  availableMedia?: ProductMediaRecord[];
  maxMediaForTurn?: number;
  priceFlow?: ResolvedPriceFlow;
  customerAskedPrice?: boolean;
  extraCorrection?: string;
  attemptsLog: GeminiAttemptLog[];
  delaysMs: readonly number[];
  maxAttempts?: number;
  usedFallbackModel?: boolean;
  deferConsoleErrorOnFailover?: boolean;
  hooks?: GeminiRuntimeHooks;
}): Promise<IntroInfoRawJson> {
  const {
    ai,
    model,
    product,
    sellerName,
    customerName,
    customerCountry,
    productPrices,
    styleGuide,
    availableMedia,
    maxMediaForTurn,
    priceFlow,
    customerAskedPrice,
    extraCorrection,
    attemptsLog,
    delaysMs,
    maxAttempts,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    hooks,
  } = params;
  const thinkingLevel = resolveThinkingLevel(model);
  const callConfig = resolveInteractiveCallConfig(model, false, hooks);

  return executeWithGeminiRetries({
    model,
    scope: 'intro_info',
    attemptsLog,
    delaysMs,
    maxAttempts,
    timeoutMs: callConfig.timeoutMs,
    maxTimeoutRetries: callConfig.maxTimeoutRetries,
    maxTotalRetryWaitMs: callConfig.maxTotalRetryWaitMs,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    sleepFn: hooks?.sleepFn,
    jitterFn: hooks?.jitterFn,
    onErrorLogged: hooks?.onErrorLogged,
    operation: async (_attempt, abortSignal) => {
      const response = await ai.models.generateContent({
        model,
        contents:
          'Redacta ahora los 3 mensajes seguidos de intro_info en JSON siguiendo exactamente la estructura y reglas.',
        config: {
          systemInstruction: buildIntroInfoSystemInstruction({
            product,
            sellerName,
            customerName,
            customerCountry,
            productPrices,
            styleGuide,
            availableMedia,
            maxMediaForTurn,
            priceFlow,
            customerAskedPrice,
            extraCorrection,
          }),
          ...(abortSignal ? { abortSignal } : {}),
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              message1Text: {
                type: Type.STRING,
                description:
                  'Mensaje 1: saludo + qué es el producto usando su ficha (para Postres en Vaso: *curso de postres en vaso*, *curso 100 % online*, "más de 40 clases paso a paso" sin decir video/videos) + lista con ✅ (sin anunciar imágenes).',
              },
              message2Text: {
                type: Type.STRING,
                description:
                  'Mensaje 2: intro corta + los bonos reales de la ficha, uno por línea con 🎁 y una explicación breve de cada uno (sin anunciar imágenes).',
              },
              message3Text: {
                type: Type.STRING,
                description:
                  `Mensaje 3: si priceFlow=ask_first y no preguntó precio, solo "${buildPriceInvitationQuestion(product)}"; si no, bloque de promoción/precio, garantía 7 días y pregunta final.`,
              },
              reasoning: {
                type: Type.STRING,
                description: 'Breve nota interna de verificación de los datos incluidos.',
              },
            },
            required: ['message1Text', 'message2Text', 'message3Text', 'reasoning'],
          },
        },
      });

      const rawText = (response.text || '{}').trim();
      return JSON.parse(rawText) as IntroInfoRawJson;
    },
  });
}

async function invokeIntroInfoWithFallback(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  product: ProductSheet;
  sellerName?: string;
  customerName?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  styleGuide?: string;
  availableMedia?: ProductMediaRecord[];
  maxMediaForTurn?: number;
  priceFlow?: ResolvedPriceFlow;
  customerAskedPrice?: boolean;
  primaryModel?: string;
  fallbackModel?: string;
  preferredFirstModel?: string;
  maxAttemptsPerModel?: number;
  extraCorrection?: string;
  attemptsLog: GeminiAttemptLog[];
  hooks?: GeminiRuntimeHooks;
}): Promise<{ raw: IntroInfoRawJson; modelUsed: string }> {
  const {
    ai,
    product,
    sellerName,
    customerName,
    customerCountry,
    productPrices,
    styleGuide,
    availableMedia,
    maxMediaForTurn,
    priceFlow,
    customerAskedPrice,
    primaryModel,
    fallbackModel,
    preferredFirstModel,
    maxAttemptsPerModel,
    extraCorrection,
    attemptsLog,
    hooks,
  } = params;
  return runCandidateModelsWithFallback({
    ai,
    scope: 'intro_info',
    primaryModel: primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
    fallbackModel,
    preferredFirstModel,
    maxAttemptsPerModel,
    attemptsLog,
    hooks,
    runForModel: (model, delaysMs, maxAttempts, usedFallbackModel, deferConsoleErrorOnFailover) =>
      callIntroInfoModelWithRetries({
        ai,
        model,
        product,
        sellerName,
        customerName,
        customerCountry,
        productPrices,
        styleGuide,
        availableMedia,
        maxMediaForTurn,
        priceFlow,
        customerAskedPrice,
        extraCorrection,
        attemptsLog,
        delaysMs,
        maxAttempts,
        usedFallbackModel,
        deferConsoleErrorOnFailover,
        hooks,
      }),
  });
}

export async function generateIntroInfoMessage(
  params: {
    product: ProductSheet;
    otherProducts?: ProductSheet[];
    sellerName?: string;
    customerName?: string;
    customerCountry?: string;
    productPrices?: ProductPriceRecord[];
    styleGuide?: string;
    availableMedia?: ProductMediaRecord[];
    maxMediaForTurn?: number;
    priceFlow?: ResolvedPriceFlow;
    history?: AISalesTurnInput['history'];
    primaryModel?: string;
    fallbackModel?: string;
    maxAttemptsPerModel?: number;
  },
  hooks?: GeminiRuntimeHooks,
): Promise<AISalesTurnResult> {
  const attemptsLog: GeminiAttemptLog[] = [];
  const ai = getGeminiClient(hooks);

  if (!ai) {
    return {
      replyText: '',
      suggestedStatus: 'en_conversacion',
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      isIntroInfoMessage: true,
      errorType: 'CONFIG_ERROR',
      isTemporaryError: false,
      technicalError: 'Configuración pendiente: falta GEMINI_API_KEY en el servidor.',
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'GEMINI_API_KEY no configurada en el servidor.',
    };
  }

  const aiTurnStartedAt = performance.now();
  let validatorTotalMs = 0;

  try {
    const resolvedPriceFlow: ResolvedPriceFlow =
      params.priceFlow === 'direct' ? 'direct' : 'ask_first';
    const customerAskedPrice = didCustomerAskAboutPriceInConversation(
      params.history || [],
      [],
    );
    const savedIntroCountry = normalizeCountryValue(params.customerCountry);
    const historyIntroCountry = !savedIntroCountry
      ? extractExplicitCountryFromMessages(
          (params.history || []).filter((m) => m.direction === 'entrante').map((m) => m.body),
        )
      : null;
    const effectiveIntroCountry = savedIntroCountry || historyIntroCountry || '';
    const introExtractedCountry =
      effectiveIntroCountry && effectiveIntroCountry !== savedIntroCountry
        ? effectiveIntroCountry
        : undefined;
    const sentIntroImageIds = new Set(
      (params.history || [])
        .map((m) => (m.status?.startsWith('image:') ? m.status.slice('image:'.length).trim() : ''))
        .filter(Boolean),
    );
    const eligibleMedia = (params.availableMedia || []).filter(
      (m) =>
        m.isActive &&
        Boolean(m.imageUrl.trim()) &&
        m.purpose !== 'enlace' &&
        (!m.productId || m.productId === params.product.id) &&
        !sentIntroImageIds.has(m.id),
    );
    const maxMediaForTurn = Math.max(
      0,
      Math.min(3, params.maxMediaForTurn ?? (eligibleMedia.length > 0 ? 3 : 0)),
    );
    const portadaRec = eligibleMedia.find((m) => m.isActive && m.purpose === 'portada');
    const bonosRec = eligibleMedia.find((m) => m.isActive && m.purpose === 'bonos');
    const garantiaRec = eligibleMedia.find((m) => m.isActive && m.purpose === 'garantia');
    const portadaOutput: SelectedMediaOutput | null =
      portadaRec && maxMediaForTurn >= 1
        ? {
            mediaId: portadaRec.id,
            purpose: portadaRec.purpose,
            title: portadaRec.title,
            imageUrl: portadaRec.imageUrl,
            caption: (portadaRec.caption || '').trim().slice(0, 1024),
          }
        : null;
    const remainingSlots = maxMediaForTurn - (portadaOutput ? 1 : 0);
    const bonosOutput: SelectedMediaOutput | null =
      bonosRec && remainingSlots >= 1
        ? {
            mediaId: bonosRec.id,
            purpose: bonosRec.purpose,
            title: bonosRec.title,
            imageUrl: bonosRec.imageUrl,
            // En el Mensaje 2 de la presentación, la imagen de bonos se envía SIN caption
            caption: '',
          }
        : null;
    const remainingAfterBonos = remainingSlots - (bonosOutput ? 1 : 0);
    const garantiaOutput: SelectedMediaOutput | null =
      garantiaRec && remainingAfterBonos >= 1
        ? {
            mediaId: garantiaRec.id,
            purpose: garantiaRec.purpose,
            title: garantiaRec.title,
            imageUrl: garantiaRec.imageUrl,
            // La imagen de garantía se envía SIN caption para no repetir el texto de los 7 días debajo
            caption: '',
          }
        : null;

    const introCountryPrices = findProductPricesForCountry(
      effectiveIntroCountry,
      params.productPrices,
    );

    const buildIntroResult = (
      raw: IntroInfoRawJson,
      modelUsed: string,
      regenerated: boolean,
    ) => {
      const m1 = normalizeLocalPriceCurrencyNames(
        normalizePreviousPriceUsdFormat(
          normalizeWhatsAppSingleAsterisks(raw.message1Text || ''),
          params.product.previousPrice,
        ),
        introCountryPrices,
      );
      const m2 = normalizeLocalPriceCurrencyNames(
        normalizePreviousPriceUsdFormat(
          normalizeWhatsAppSingleAsterisks(raw.message2Text || ''),
          params.product.previousPrice,
        ),
        introCountryPrices,
      );
      const rawM3 = normalizeLocalPriceCurrencyNames(
        normalizePreviousPriceUsdFormat(
          normalizeWhatsAppSingleAsterisks(raw.message3Text || ''),
          params.product.previousPrice,
        ),
        introCountryPrices,
      );
      const deferPriceInPresentation = resolvedPriceFlow === 'ask_first' && !customerAskedPrice;
      const m3 =
        deferPriceInPresentation && !/https?:\/\//i.test(rawM3) && !/\d/.test(rawM3)
          ? buildPriceInvitationQuestion(params.product)
          : rawM3;
      const validation = validateThreePartPresentation({
        message1: m1,
        message2: m2,
        message3: m3,
        product: params.product,
        otherProducts: params.otherProducts,
        latestCustomerMessages: [],
        customerCountry: effectiveIntroCountry,
        productPrices: params.productPrices,
        hasPortadaMedia: Boolean(portadaOutput),
        hasBonosMedia: Boolean(bonosOutput),
        priceFlow: resolvedPriceFlow,
        customerAskedPrice,
      });
      const m3GuaranteeSteps = !deferPriceInPresentation
        ? splitPriceGuaranteeClosingSteps(m3, garantiaOutput)
        : null;
      const presentationMessages: PresentationSequenceItem[] = m3GuaranteeSteps
        ? [{ text: m1, media: portadaOutput }, { text: m2, media: bonosOutput }, ...m3GuaranteeSteps]
        : [
            { text: m1, media: portadaOutput },
            { text: m2, media: bonosOutput },
            { text: m3, media: null },
          ];
      const selectedMediaItems = (
        m3GuaranteeSteps ? [portadaOutput, bonosOutput, garantiaOutput] : [portadaOutput, bonosOutput]
      ).filter((item): item is SelectedMediaOutput => Boolean(item));
      return {
        validation,
        presentationMessages,
        selectedMediaItems,
        replyText: [m1, m2, m3].filter(Boolean).join('\n\n'),
        modelUsed,
        regenerated,
        reasoning: raw.reasoning || '',
      };
    };

    const firstCall = await invokeIntroInfoWithFallback({
      ai,
      product: params.product,
      sellerName: params.sellerName,
      customerName: params.customerName,
      customerCountry: effectiveIntroCountry,
      productPrices: params.productPrices,
      styleGuide: params.styleGuide,
      availableMedia: eligibleMedia,
      maxMediaForTurn,
      priceFlow: resolvedPriceFlow,
      customerAskedPrice,
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      maxAttemptsPerModel: params.maxAttemptsPerModel,
      attemptsLog,
      hooks,
    });

    const v1Start = performance.now();
    const firstEval = buildIntroResult(firstCall.raw, firstCall.modelUsed, false);
    validatorTotalMs += performance.now() - v1Start;

    if (firstEval.validation.valid) {
      const telemetry1 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        params.fallbackModel,
      );
      return {
        replyText: firstEval.replyText,
        presentationMessages: firstEval.presentationMessages,
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: false,
        isIntroInfoMessage: true,
        extractedCustomerCountry: introExtractedCountry,
        selectedMedia: firstEval.selectedMediaItems[0] || null,
        selectedMediaItems: firstEval.selectedMediaItems,
        selectedMediaIds: firstEval.selectedMediaItems.map((m) => m.mediaId),
        modelUsed: firstEval.modelUsed,
        attemptedModels: telemetry1.attemptedModels,
        fallbackTriggered: telemetry1.fallbackTriggered,
        primaryAttempts: telemetry1.primaryAttempts,
        fallbackAttempts: telemetry1.fallbackAttempts,
        retryAfterMs: telemetry1.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: false,
        reasoning:
          firstEval.reasoning ||
          'Presentación intro_info en 3 mensajes generada con Gemini y aprobada por el validador.',
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    const secondCall = await invokeIntroInfoWithFallback({
      ai,
      product: params.product,
      sellerName: params.sellerName,
      customerName: params.customerName,
      customerCountry: effectiveIntroCountry,
      productPrices: params.productPrices,
      styleGuide: params.styleGuide,
      availableMedia: eligibleMedia,
      maxMediaForTurn,
      priceFlow: resolvedPriceFlow,
      customerAskedPrice,
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      preferredFirstModel: firstCall.modelUsed,
      maxAttemptsPerModel: params.maxAttemptsPerModel,
      extraCorrection: firstEval.validation.reasons.join(' | '),
      attemptsLog,
      hooks,
    });

    const v2Start = performance.now();
    const secondEval = buildIntroResult(secondCall.raw, secondCall.modelUsed, true);
    validatorTotalMs += performance.now() - v2Start;

    if (secondEval.validation.valid) {
      const telemetry2 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        params.fallbackModel,
      );
      return {
        replyText: secondEval.replyText,
        presentationMessages: secondEval.presentationMessages,
        suggestedStatus: 'en_conversacion',
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: false,
        isIntroInfoMessage: true,
        extractedCustomerCountry: introExtractedCountry,
        selectedMedia: secondEval.selectedMediaItems[0] || null,
        selectedMediaItems: secondEval.selectedMediaItems,
        selectedMediaIds: secondEval.selectedMediaItems.map((m) => m.mediaId),
        modelUsed: secondEval.modelUsed,
        attemptedModels: telemetry2.attemptedModels,
        fallbackTriggered: telemetry2.fallbackTriggered,
        primaryAttempts: telemetry2.primaryAttempts,
        fallbackAttempts: telemetry2.fallbackAttempts,
        retryAfterMs: telemetry2.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: true,
        reasoning:
          secondEval.reasoning ||
          'Presentación intro_info en 3 mensajes aprobada tras regeneración automática.',
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    const telemetryEsc = summarizeAttemptModelsTelemetry(
      attemptsLog,
      params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      params.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: 'en_conversacion',
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: true,
      escalatedToHuman: true,
      aiUnavailable: false,
      isIntroInfoMessage: true,
      modelUsed: secondEval.modelUsed,
      attemptedModels: telemetryEsc.attemptedModels,
      fallbackTriggered: telemetryEsc.fallbackTriggered,
      primaryAttempts: telemetryEsc.primaryAttempts,
      fallbackAttempts: telemetryEsc.fallbackAttempts,
      retryAfterMs: telemetryEsc.retryAfterMs,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: secondEval.validation.reasons,
      regenerated: true,
      reasoning: `intro_info bloqueado por validador: ${secondEval.validation.reasons.join('; ')}`,
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  } catch (err) {
    const classification = classifyGeminiError(err);
    const telemetryErr = summarizeAttemptModelsTelemetry(
      attemptsLog,
      params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      params.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: 'en_conversacion',
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      isIntroInfoMessage: true,
      errorHttpStatus: classification.httpStatus,
      errorType: classification.errorType,
      isTemporaryError: classification.isTemporary,
      retryAfterMs: telemetryErr.retryAfterMs ?? classification.retryAfterMs,
      technicalError: classification.sanitizedMessage,
      modelUsed: telemetryErr.lastModelUsed || EXCLUSIVE_GEMINI_MODEL,
      attemptedModels: telemetryErr.attemptedModels,
      fallbackTriggered: telemetryErr.fallbackTriggered,
      primaryAttempts: telemetryErr.primaryAttempts,
      fallbackAttempts: telemetryErr.fallbackAttempts,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'Falló la generación de intro_info con Gemini tras reintentos.',
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  }
}

function buildFollowupSystemInstruction(params: {
  followupType: 'followup_1' | 'followup_2';
  product: ProductSheet;
  customerName?: string;
  customerCity?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  sellerName?: string;
  styleGuide?: string;
  linkAlreadySent: boolean;
  followupAfterPricePreQuestion?: boolean;
  customerMemory?: CustomerMemoryRecord | null;
  extraCorrection?: string;
}): string {
  const sellerName = (params.sellerName || '').trim() || 'María';
  const knownName = (params.customerName || params.customerMemory?.name || '').trim();
  const knownCity = (params.customerCity || '').trim();
  const knownCountry = (params.customerCountry || params.customerMemory?.confirmedCountry || '').trim();
  const styleGuide = (params.styleGuide || '').trim() || DEFAULT_STYLE_GUIDE;
  const usingDefaultStyleGuide = styleGuide === DEFAULT_STYLE_GUIDE;
  const mem = params.customerMemory;

  let enfoqueEspecifico = '';
  if (params.linkAlreadySent) {
    enfoqueEspecifico = `ENFOQUE OBLIGATORIO (YA RECIBIÓ EL ENLACE DE INSCRIPCIÓN):
- El cliente ya recibió antes el enlace de inscripción y todavía no completó su inscripción.
- NO des por hecho que el cliente ya abrió el enlace ni que ya intentó inscribirse o pagar.
- Pregúntale con cercanía y calidez si pudo ver el enlace de inscripción y ofrécele ayuda ante cualquier inconveniente o duda, cerrando con exactamente 1 signo "?" (ejemplo natural: "Si te surgió alguna duda para reservar tu lugar, cuéntame — ¿pudiste ver el enlace de inscripción? 😊").
- Prefiere "inscribirte", "inscripción", "empezar el curso" y "reservar tu lugar" en lugar de "pagar", "pago" o "comprar" (salvo que en la conversación previa el cliente haya preguntado por el precio o los métodos de pago).
- PROHIBIDO reenviar el enlace o cualquier URL en este mensaje.`;
  } else if (params.followupType === 'followup_1') {
    enfoqueEspecifico = `ENFOQUE OBLIGATORIO PARA SEGUIMIENTO 1 (FOLLOWUP_1 — 30 MINUTOS / PRESENTACIÓN DETALLADA DEL CURSO):
- Presenta de forma COMPLETA, DETALLADA y EXPLICATIVA el curso *${params.product.name}*, sin resúmenes superficiales.
- Incluye obligatoriamente:
  1. Descripción completa del producto: "${params.product.description}".
  2. Qué aprenderá el estudiante y qué habilidades desarrollará (${(params.product.benefits || []).join('; ')}).
  3. Cómo funciona el curso y su modalidad (${(params.product.features || []).join('; ')} — ${params.product.courseContent}).
  4. A quién está dirigido (${params.product.targetAudience}) y qué experiencia necesita para comenzar (${params.product.objections?.[0] || 'principiantes desde cero'}).
- Mantén un tono persuasivo, profesional y cálido${knownName ? `, dirigiéndote a ${knownName}` : ''}.
- Termina con UNA sola pregunta amable e invitándolo a conocer los contenidos.`;
  } else if (params.followupType === 'followup_2') {
    const modulesText = (params.product.modules || []).length > 0
      ? (params.product.modules || []).map((m, idx) => `Módulo ${idx + 1}: ${m}`).join('\n')
      : params.product.courseContent;
    enfoqueEspecifico = `ENFOQUE OBLIGATORIO PARA SEGUIMIENTO 2 (FOLLOWUP_2 — 6 HORAS / CONTENIDO COMPLETO Y MÓDULOS):
- Presenta el CONTENIDO COMPLETO del curso *${params.product.name}*, detallando en profundidad cada parte sin omitir módulos ni recetas:
  1. Todos los módulos disponibles y su explicación detallada:
     ${modulesText}
  2. Recetas, preparaciones y técnicas profesionales que aprenderá paso a paso.
  3. Qué conocimientos específicos obtendrá en cada parte para convertirse en experto desde casa.
- No reduzcas las explicaciones a simples títulos; explica el valor que aporta cada módulo.
- Termina con UNA sola pregunta amable sobre qué parte le llama más la atención.`;
  } else if ((params.followupType as string) === 'followup_3') {
    const bonusesText = (params.product.bonuses || []).length > 0
      ? (params.product.bonuses || []).map((b, idx) => `Bono ${idx + 1}: ${b}`).join('\n')
      : 'Recetario exclusivo y guía de costos y precios de venta.';
    const guaranteeText = (params.product.guarantee || '').trim() || 'Garantía incondicional de 7 días en Hotmart.';
    enfoqueEspecifico = `ENFOQUE OBLIGATORIO PARA SEGUIMIENTO 3 (FOLLOWUP_3 — 24 HORAS / BONOS Y GARANTÍA):
- Presenta en detalle TODOS los bonos de regalo incluidos y las condiciones de la garantía:
  1. Nombre y descripción completa de cada bono:
     ${bonusesText}
  2. Contenido que incluye cada bono, para qué sirve y qué beneficios prácticos aporta al estudiante en su emprendimiento.
  3. Explicación completa de las condiciones de la garantía: "${guaranteeText}" (respaldo total sin riesgo para que pruebe el curso con tranquilidad).
- Termina con UNA sola pregunta invitándolo a dar el siguiente paso.`;
  } else {
    // followup_4
    enfoqueEspecifico = `ENFOQUE OBLIGATORIO PARA SEGUIMIENTO 4 (FOLLOWUP_4 — 48 HORAS / OFERTA COMERCIAL COMPLETA Y ENLACE):
- Presenta la OFERTA COMERCIAL COMPLETA para cerrar la inscripción:
  1. Nombre del curso (*${params.product.name}*) y resumen de todo lo que incluye (módulos, recetas, bonos y garantía).
  2. Beneficios principales.
  3. Precio actual y promoción vigente para su país (usa el bloque de precios y moneda local abajo).
  4. Métodos de pago disponibles según su país (sin inventar cuotas).
  5. Enlace correcto de inscripción: "${params.product.affiliateLink}".
- Tono comercial persuasivo, respetuoso, sin presiones ni urgencias falsas, e incluye obligatoriamente el enlace de inscripción.`;
  }

  const memoryNotesBlock = mem
    ? `\nMEMORIA DEL CLIENTE (NO REPITAS LO QUE YA RECIBIÓ):
- Etapa consultiva: ${mem.salesStage ? CONSULTATIVE_SALES_STAGE_LABELS[mem.salesStage] : 'En seguimiento'} (${BUYING_STAGE_LABELS[mem.buyingStage]}).
- Experiencia previa: ${mem.priorExperience ? PRIOR_EXPERIENCE_LABELS[mem.priorExperience] : 'No definida aún'}.
${mem.motivation ? `- Motivación / necesidad: ${mem.motivation}.\n` : ''}- Información que ya recibió: ${mem.receivedInfo.length > 0 ? mem.receivedInfo.join(' | ') : 'solo saludo inicial'}.
- Objeciones / dudas previas: ${mem.objections.length > 0 ? mem.objections.join(' | ') : 'ninguna'}.
- Último punto de la conversación: ${mem.lastConversationPoint}.\n`
    : '';

  const rules = `Eres el asistente virtual de ${sellerName} en WhatsApp. Debes redactar UN mensaje breve de seguimiento automático (${params.followupType}) porque el cliente dejó de responder temporalmente.

GUÍA DE ESTILO OBLIGATORIA:
${styleGuide}

${buildPersuasiveMarketingSection(params.product, 'followup', usingDefaultStyleGuide)}

DATOS DEL CLIENTE:
- Nombre conocido: ${knownName || 'no confirmado'}
- Ciudad conocida: ${knownCity || 'no confirmada'}
- País conocido: ${knownCountry ? formatCountryLabel(knownCountry) : 'no confirmado'}
- Enlace de inscripción ya enviado previamente: ${params.linkAlreadySent ? 'SÍ' : 'NO'}
${memoryNotesBlock}
${enfoqueEspecifico}

REGLAS ESTRICTAS DEL SEGUIMIENTO:
1. Lee el historial de la conversación abajo para NO repetir información, frases ni la misma estructura de mensajes anteriores.
2. Mensaje breve (2 a 5 líneas máximo), cálido y cercano, en primera persona del singular ("te escribo", "te cuento"). EVITA fórmulas rígidas como "Paso a saludarte nuevamente" o "Me comunico para...".
3. Prefiere vocabulario cálido: "inscribirte", "inscripción", "empezar el curso" y "reservar tu lugar" en lugar de "pagar", "pago" o "comprar" (salvo si el cliente preguntó por precio o métodos de pago, caso en el que respondes con claridad).
4. Máximo 2 a 4 emojis pequeños (sin cadenas de emojis).
5. Termina con UNA sola pregunta breve y amable (exactamente 1 signo de interrogación "?").
6. ${params.followupType === 'followup_4' ? `Incluye de forma clara el enlace de inscripción: ${params.product.affiliateLink}` : 'PROHIBIDO incluir enlaces o URLs.'}
7. Di "promoción" o "precio promocional" solo si existe en "Promociones vigentes (active_promotions)". Usa "ahora" y NUNCA "hoy". PROHIBIDO usar urgencia falsa, fechas límite, cupos, cronómetros ni "por tiempo limitado" salvo que active_promotions los indique expresamente, y en ese caso úsalos tal cual.
8. PROHIBIDO culpar al cliente o presionar ("no me respondiste", "me dejaste en visto", "última oportunidad", "apúrate").
9. ${params.followupAfterPricePreQuestion ? 'Como el cliente no respondió la pregunta previa de precio, ESTE seguimiento SÍ debe incluir el precio y la promoción cumpliendo estrictamente las reglas por país abajo.' : 'Normalmente en seguimientos no hace falta repetir el precio salvo que ayude; si lo mencionas, cumple estrictamente las reglas de precio por país abajo.'}

${buildCustomerPricingSection(params.product, params.customerCountry, params.productPrices, { compactNoPromoTemplates: !params.followupAfterPricePreQuestion })}

${buildInstallmentsSection(params.customerCountry, params.linkAlreadySent, !usingDefaultStyleGuide || normalizeCountryValue(knownCountry) === 'PE')}

${buildProductContext(params.product)}`;

  if (params.extraCorrection) {
    return `${rules}

CORRECCIÓN OBLIGATORIA DEL VALIDADOR (EL BORRADOR ANTERIOR FUE RECHAZADO):
${params.extraCorrection}
Reescribe el mensaje cumpliendo todas las reglas.`;
  }

  return rules;
}

function buildFollowupTranscript(history: AISalesTurnInput['history']): string {
  const recent = history.slice(-10);
  const compactThreshold = Math.max(0, recent.length - 4);
  const lines = recent.map((m, idx) => {
    const label =
      m.direction === 'entrante' ? 'Cliente' : m.sender === 'humano' ? 'Asesor humano' : 'Asistente';
    let body = m.body;
    if (
      idx < compactThreshold &&
      m.direction === 'saliente' &&
      m.sender === 'ia' &&
      body.length > 380 &&
      /[✅🎁]/.test(body)
    ) {
      body = `${body.slice(0, 260).replace(/\n+/g, ' ').trim()} [...]`;
    }
    return `${label}: ${body}`;
  });
  lines.push(
    '\nEl cliente aún no ha respondido tras los mensajes anteriores. Redacta el seguimiento en JSON sin repetir mensajes previos.',
  );
  return lines.join('\n');
}

interface FollowupRawJson {
  replyText?: string;
  reasoning?: string;
}

async function callFollowupModelWithRetries(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  model: string;
  followupType: 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
  product: ProductSheet;
  history: AISalesTurnInput['history'];
  customerName?: string;
  customerCity?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  sellerName?: string;
  styleGuide?: string;
  linkAlreadySent: boolean;
  followupAfterPricePreQuestion?: boolean;
  customerMemory?: CustomerMemoryRecord | null;
  extraCorrection?: string;
  attemptsLog: GeminiAttemptLog[];
  delaysMs: readonly number[];
  maxAttempts?: number;
  usedFallbackModel?: boolean;
  deferConsoleErrorOnFailover?: boolean;
  hooks?: GeminiRuntimeHooks;
}): Promise<FollowupRawJson> {
  const {
    ai,
    model,
    attemptsLog,
    delaysMs,
    maxAttempts,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    hooks,
  } = params;
  const thinkingLevel = resolveThinkingLevel(model);
  const callConfig = resolveInteractiveCallConfig(model, false, hooks);

  return executeWithGeminiRetries({
    model,
    scope: params.followupType,
    attemptsLog,
    delaysMs,
    maxAttempts,
    timeoutMs: callConfig.timeoutMs,
    maxTimeoutRetries: callConfig.maxTimeoutRetries,
    maxTotalRetryWaitMs: callConfig.maxTotalRetryWaitMs,
    usedFallbackModel,
    deferConsoleErrorOnFailover,
    sleepFn: hooks?.sleepFn,
    jitterFn: hooks?.jitterFn,
    onErrorLogged: hooks?.onErrorLogged,
    operation: async (_attempt, abortSignal) => {
      const response = await ai.models.generateContent({
        model,
        contents: buildFollowupTranscript(params.history),
        config: {
          systemInstruction: buildFollowupSystemInstruction({
            followupType: params.followupType,
            product: params.product,
            customerName: params.customerName,
            customerCity: params.customerCity,
            customerCountry: params.customerCountry,
            productPrices: params.productPrices,
            sellerName: params.sellerName,
            styleGuide: params.styleGuide,
            linkAlreadySent: params.linkAlreadySent,
            followupAfterPricePreQuestion: params.followupAfterPricePreQuestion,
            customerMemory: params.customerMemory,
            extraCorrection: params.extraCorrection,
          }),
          ...(abortSignal ? { abortSignal } : {}),
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              replyText: {
                type: Type.STRING,
                description:
                  'Mensaje breve, cálido y no repetitivo de seguimiento para WhatsApp que incluya exactamente UNA pregunta amable con signo "?".',
              },
              reasoning: {
                type: Type.STRING,
                description: 'Nota interna explicando el enfoque usado en este seguimiento.',
              },
            },
            required: ['replyText', 'reasoning'],
          },
        },
      });

      const rawText = (response.text || '{}').trim();
      return JSON.parse(rawText) as FollowupRawJson;
    },
  });
}

async function invokeFollowupWithFallback(params: {
  ai: Pick<GoogleGenAI, 'models'>;
  followupType: 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
  product: ProductSheet;
  history: AISalesTurnInput['history'];
  customerName?: string;
  customerCity?: string;
  customerCountry?: string;
  productPrices?: ProductPriceRecord[];
  sellerName?: string;
  styleGuide?: string;
  linkAlreadySent: boolean;
  followupAfterPricePreQuestion?: boolean;
  customerMemory?: CustomerMemoryRecord | null;
  primaryModel?: string;
  fallbackModel?: string;
  preferredFirstModel?: string;
  maxAttemptsPerModel?: number;
  extraCorrection?: string;
  attemptsLog: GeminiAttemptLog[];
  hooks?: GeminiRuntimeHooks;
}): Promise<{ raw: FollowupRawJson; modelUsed: string }> {
  return runCandidateModelsWithFallback({
    ai: params.ai,
    scope: params.followupType,
    primaryModel: params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
    fallbackModel: params.fallbackModel,
    preferredFirstModel: params.preferredFirstModel,
    maxAttemptsPerModel: params.maxAttemptsPerModel,
    attemptsLog: params.attemptsLog,
    hooks: params.hooks,
    runForModel: (model, delaysMs, maxAttempts, usedFallbackModel, deferConsoleErrorOnFailover) =>
      callFollowupModelWithRetries({
        ...params,
        model,
        delaysMs,
        maxAttempts,
        usedFallbackModel,
        deferConsoleErrorOnFailover,
      }),
  });
}

export async function generateFollowupMessage(
  params: {
    followupType: 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4';
    product: ProductSheet;
    otherProducts?: ProductSheet[];
    history: AISalesTurnInput['history'];
    customerName?: string;
    customerCity?: string;
    customerCountry?: string;
    productPrices?: ProductPriceRecord[];
    sellerName?: string;
    styleGuide?: string;
    linkAlreadySent: boolean;
    currentStatus: CommercialStatus;
    customerMemory?: CustomerMemoryRecord | null;
    primaryModel?: string;
    fallbackModel?: string;
    maxAttemptsPerModel?: number;
  },
  hooks?: GeminiRuntimeHooks,
): Promise<AISalesTurnResult> {
  const attemptsLog: GeminiAttemptLog[] = [];
  const ai = getGeminiClient(hooks);

  if (!ai) {
    return {
      replyText: '',
      suggestedStatus: params.currentStatus,
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      isFollowupMessage: true,
      followupType: params.followupType,
      errorType: 'CONFIG_ERROR',
      isTemporaryError: false,
      technicalError: 'Configuración pendiente: falta GEMINI_API_KEY en el servidor.',
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: 'GEMINI_API_KEY no configurada en el servidor.',
    };
  }

  const aiTurnStartedAt = performance.now();
  let validatorTotalMs = 0;

  try {
    const followupAfterPricePreQuestion =
      params.followupType === 'followup_1' &&
      !params.linkAlreadySent &&
      didUnansweredPricePreQuestionHappen(params.history);
    const savedFollowupCountry = normalizeCountryValue(
      params.customerCountry || params.customerMemory?.confirmedCountry,
    );
    const effectiveFollowupCountry =
      savedFollowupCountry ||
      extractExplicitCountryFromMessages(
        params.history.filter((m) => m.direction === 'entrante').map((m) => m.body),
      ) ||
      '';

    const firstCall = await invokeFollowupWithFallback({
      ai,
      followupType: params.followupType,
      product: params.product,
      history: params.history,
      customerName: params.customerName || params.customerMemory?.name,
      customerCity: params.customerCity,
      customerCountry: effectiveFollowupCountry,
      productPrices: params.productPrices,
      sellerName: params.sellerName,
      styleGuide: params.styleGuide,
      linkAlreadySent: params.linkAlreadySent,
      followupAfterPricePreQuestion,
      customerMemory: params.customerMemory,
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      maxAttemptsPerModel: params.maxAttemptsPerModel,
      attemptsLog,
      hooks,
    });

    const recentInboundMessages = params.history
      .filter((m) => m.direction === 'entrante')
      .slice(-3)
      .map((m) => m.body);

    const followupCountryPrices = findProductPricesForCountry(
      effectiveFollowupCountry,
      params.productPrices,
    );

    const firstReply = normalizeLocalPriceCurrencyNames(
      normalizePreviousPriceUsdFormat(
        normalizeWhatsAppSingleAsterisks(firstCall.raw.replyText || ''),
        params.product.previousPrice,
      ),
      followupCountryPrices,
    );
    const v1Start = performance.now();
    const firstValidation = validateSalesReply({
      replyText: firstReply,
      product: params.product,
      otherProducts: params.otherProducts,
      linkAlreadySent: params.linkAlreadySent,
      latestCustomerMessages: recentInboundMessages,
      forbidAllUrls: params.followupType !== 'followup_4',
      linkUrl: params.followupType === 'followup_4' ? params.product.affiliateLink : undefined,
      isFollowup: true,
      customerCountry: effectiveFollowupCountry,
      productPrices: params.productPrices,
      followupAfterPricePreQuestion,
      currentStatus: params.currentStatus,
      customerMemory: params.customerMemory,
      welcomeAlreadySent: true,
    });
    validatorTotalMs += performance.now() - v1Start;

    if (firstValidation.valid && firstReply) {
      const telemetry1 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        params.fallbackModel,
      );
      return {
        replyText: firstReply,
        suggestedStatus: params.currentStatus,
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: false,
        isFollowupMessage: true,
        followupType: params.followupType,
        modelUsed: firstCall.modelUsed,
        attemptedModels: telemetry1.attemptedModels,
        fallbackTriggered: telemetry1.fallbackTriggered,
        primaryAttempts: telemetry1.primaryAttempts,
        fallbackAttempts: telemetry1.fallbackAttempts,
        retryAfterMs: telemetry1.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: false,
        reasoning:
          firstCall.raw.reasoning ||
          `Seguimiento ${params.followupType} generado y aprobado por el validador.`,
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    const secondCall = await invokeFollowupWithFallback({
      ai,
      followupType: params.followupType,
      product: params.product,
      history: params.history,
      customerName: params.customerName || params.customerMemory?.name,
      customerCity: params.customerCity,
      customerCountry: effectiveFollowupCountry,
      productPrices: params.productPrices,
      sellerName: params.sellerName,
      styleGuide: params.styleGuide,
      linkAlreadySent: params.linkAlreadySent,
      followupAfterPricePreQuestion,
      customerMemory: params.customerMemory,
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      preferredFirstModel: firstCall.modelUsed,
      maxAttemptsPerModel: params.maxAttemptsPerModel,
      extraCorrection: firstValidation.reasons.join(' | '),
      attemptsLog,
      hooks,
    });

    const secondReply = normalizeLocalPriceCurrencyNames(
      normalizePreviousPriceUsdFormat(
        normalizeWhatsAppSingleAsterisks(secondCall.raw.replyText || ''),
        params.product.previousPrice,
      ),
      followupCountryPrices,
    );
    const v2Start = performance.now();
    const secondValidation = validateSalesReply({
      replyText: secondReply,
      product: params.product,
      otherProducts: params.otherProducts,
      linkAlreadySent: params.linkAlreadySent,
      latestCustomerMessages: recentInboundMessages,
      forbidAllUrls: params.followupType !== 'followup_4',
      linkUrl: params.followupType === 'followup_4' ? params.product.affiliateLink : undefined,
      isFollowup: true,
      customerCountry: effectiveFollowupCountry,
      productPrices: params.productPrices,
      followupAfterPricePreQuestion,
      currentStatus: params.currentStatus,
      customerMemory: params.customerMemory,
      welcomeAlreadySent: true,
    });
    validatorTotalMs += performance.now() - v2Start;

    if (secondValidation.valid && secondReply) {
      const telemetry2 = summarizeAttemptModelsTelemetry(
        attemptsLog,
        params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
        params.fallbackModel,
      );
      return {
        replyText: secondReply,
        suggestedStatus: params.currentStatus,
        optOutDetected: false,
        linkIncluded: false,
        needsHumanReview: false,
        escalatedToHuman: false,
        aiUnavailable: false,
        isFollowupMessage: true,
        followupType: params.followupType,
        modelUsed: secondCall.modelUsed,
        attemptedModels: telemetry2.attemptedModels,
        fallbackTriggered: telemetry2.fallbackTriggered,
        primaryAttempts: telemetry2.primaryAttempts,
        fallbackAttempts: telemetry2.fallbackAttempts,
        retryAfterMs: telemetry2.retryAfterMs,
        attemptsLog,
        validatorPassed: true,
        validatorReasons: [],
        regenerated: true,
        reasoning:
          secondCall.raw.reasoning ||
          `Seguimiento ${params.followupType} aprobado tras regeneración automática.`,
        timings: summarizeAttemptsTimings(
          attemptsLog,
          performance.now() - aiTurnStartedAt,
          validatorTotalMs,
        ),
      };
    }

    const telemetryEsc = summarizeAttemptModelsTelemetry(
      attemptsLog,
      params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      params.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: params.currentStatus,
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: true,
      escalatedToHuman: true,
      aiUnavailable: false,
      isFollowupMessage: true,
      followupType: params.followupType,
      modelUsed: secondCall.modelUsed,
      attemptedModels: telemetryEsc.attemptedModels,
      fallbackTriggered: telemetryEsc.fallbackTriggered,
      primaryAttempts: telemetryEsc.primaryAttempts,
      fallbackAttempts: telemetryEsc.fallbackAttempts,
      retryAfterMs: telemetryEsc.retryAfterMs,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: secondValidation.reasons,
      regenerated: true,
      reasoning: `Seguimiento ${params.followupType} bloqueado por validador: ${secondValidation.reasons.join('; ')}`,
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  } catch (err) {
    const classification = classifyGeminiError(err);
    const telemetryErr = summarizeAttemptModelsTelemetry(
      attemptsLog,
      params.primaryModel || DEFAULT_PRIMARY_GEMINI_MODEL,
      params.fallbackModel,
    );
    return {
      replyText: '',
      suggestedStatus: params.currentStatus,
      optOutDetected: false,
      linkIncluded: false,
      needsHumanReview: false,
      escalatedToHuman: false,
      aiUnavailable: true,
      isFollowupMessage: true,
      followupType: params.followupType,
      errorHttpStatus: classification.httpStatus,
      errorType: classification.errorType,
      isTemporaryError: classification.isTemporary,
      retryAfterMs: telemetryErr.retryAfterMs ?? classification.retryAfterMs,
      technicalError: classification.sanitizedMessage,
      modelUsed: telemetryErr.lastModelUsed || EXCLUSIVE_GEMINI_MODEL,
      attemptedModels: telemetryErr.attemptedModels,
      fallbackTriggered: telemetryErr.fallbackTriggered,
      primaryAttempts: telemetryErr.primaryAttempts,
      fallbackAttempts: telemetryErr.fallbackAttempts,
      attemptsLog,
      validatorPassed: false,
      validatorReasons: [],
      regenerated: false,
      reasoning: `Falló la generación de ${params.followupType} con Gemini tras reintentos.`,
      timings: summarizeAttemptsTimings(
        attemptsLog,
        performance.now() - aiTurnStartedAt,
        validatorTotalMs,
      ),
    };
  }
}
