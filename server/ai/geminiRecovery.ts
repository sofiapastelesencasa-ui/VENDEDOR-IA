import type {
  GeminiAttemptLog,
  GeminiMessageDeliveryState,
  GeminiRecoveryStatus,
} from '../../shared/types.ts';

export const DEFAULT_MAX_ATTEMPTS_PER_MODEL = 3;
export const MAX_ALLOWED_ATTEMPTS_PER_MODEL = 5;
export const DEFAULT_GEMINI_RETRY_DELAYS_MS = [1000, 2000] as const;
export const FALLBACK_GEMINI_RETRY_DELAYS_MS = [1000, 2000] as const;
export const BACKGROUND_RECOVERY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000] as const;
export const MAX_BACKGROUND_RECOVERY_ATTEMPTS = BACKGROUND_RECOVERY_DELAYS_MS.length;
export const DEFAULT_GEMINI_CALL_TIMEOUT_MS = 25_000;
export const MAX_TIMEOUT_RETRIES_PER_MODEL = 1;
export const MAX_RETRY_AFTER_MS = 15_000;
export const MAX_BACKGROUND_RETRY_AFTER_MS = 60_000;
export const DEFAULT_AVAILABILITY_PROBE_COOLDOWN_MS = 120_000;
export const MAX_JITTER_MS = 250;
export const STALE_PROCESSING_LOCK_MS = 90_000;
export const MAX_PENDING_STALL_AGE_MS = 10 * 60_000;

const BASE_RETRY_LADDER_MS = [1000, 2000, 4000, 8000] as const;

export interface ResolvedGeminiRetryPolicy {
  maxAttemptsPerModel: number;
  maxRecoveryCycles: number;
  primaryDelaysMs: readonly number[];
  fallbackDelaysMs: readonly number[];
  backgroundDelaysMs: readonly number[];
  availabilityProbeCooldownMs: number;
}

export function buildRetryDelaysForAttemptLimit(
  maxAttemptsPerModel: number,
  ladder: readonly number[] = BASE_RETRY_LADDER_MS,
): number[] {
  const safeMax = clampInt(maxAttemptsPerModel, 1, MAX_ALLOWED_ATTEMPTS_PER_MODEL);
  const retryCount = Math.max(0, safeMax - 1);
  const out: number[] = [];
  for (let i = 0; i < retryCount; i++) {
    out.push(ladder[Math.min(i, ladder.length - 1)]);
  }
  return out;
}

function clampInt(raw: unknown, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function resolveGeminiRetryPolicy(overrides?: {
  maxAttemptsPerModel?: number;
  maxRecoveryCycles?: number;
  availabilityProbeCooldownMs?: number;
}): ResolvedGeminiRetryPolicy {
  const envAttempts = Number(process.env.GEMINI_MAX_ATTEMPTS_PER_MODEL);
  const envCycles = Number(process.env.GEMINI_MAX_RECOVERY_CYCLES);
  const envProbeCooldown = Number(process.env.GEMINI_AVAILABILITY_PROBE_COOLDOWN_MS);

  const rawMaxAttempts =
    typeof overrides?.maxAttemptsPerModel === 'number' && Number.isFinite(overrides.maxAttemptsPerModel)
      ? overrides.maxAttemptsPerModel
      : Number.isFinite(envAttempts) && envAttempts > 0
        ? envAttempts
        : DEFAULT_MAX_ATTEMPTS_PER_MODEL;

  const rawMaxCycles =
    typeof overrides?.maxRecoveryCycles === 'number' && Number.isFinite(overrides.maxRecoveryCycles)
      ? overrides.maxRecoveryCycles
      : Number.isFinite(envCycles) && envCycles > 0
        ? envCycles
        : MAX_BACKGROUND_RECOVERY_ATTEMPTS;

  const rawCooldown =
    typeof overrides?.availabilityProbeCooldownMs === 'number' &&
    Number.isFinite(overrides.availabilityProbeCooldownMs)
      ? overrides.availabilityProbeCooldownMs
      : Number.isFinite(envProbeCooldown) && envProbeCooldown >= 1_000
        ? envProbeCooldown
        : DEFAULT_AVAILABILITY_PROBE_COOLDOWN_MS;

  const maxAttemptsPerModel = clampInt(rawMaxAttempts, 1, MAX_ALLOWED_ATTEMPTS_PER_MODEL);
  const maxRecoveryCycles = clampInt(rawMaxCycles, 1, 10);
  const availabilityProbeCooldownMs = clampInt(rawCooldown, 1_000, 600_000);
  const delays = buildRetryDelaysForAttemptLimit(maxAttemptsPerModel);

  return {
    maxAttemptsPerModel,
    maxRecoveryCycles,
    primaryDelaysMs: delays,
    fallbackDelaysMs: delays,
    backgroundDelaysMs: BACKGROUND_RECOVERY_DELAYS_MS,
    availabilityProbeCooldownMs,
  };
}

export function deriveMessageDeliveryState(params: {
  recoveryStatus: GeminiRecoveryStatus;
  hasPendingMessage?: boolean;
}): GeminiMessageDeliveryState {
  if (params.recoveryStatus === 'recovered') return 'entregado';
  if (params.recoveryStatus === 'resolved') return 'resuelto';
  if (params.recoveryStatus === 'failed') {
    return params.hasPendingMessage === false ? 'resuelto' : 'fallido_en_espera';
  }
  if (params.recoveryStatus === 'retrying') return 'en_recuperacion';
  return 'pendiente';
}

export function summarizeModelAttemptsBreakdown(params: {
  attemptsLog?: GeminiAttemptLog[];
  primaryModel?: string;
  fallbackModel?: string;
}): {
  totalAttempts: number;
  primaryAttempts: number;
  fallbackAttempts: number;
  attemptedModels: string[];
  lastModelUsed?: string;
} {
  const logs = params.attemptsLog || [];
  const norm = (m?: string) => (m || '').trim().replace(/^models\//i, '').toLowerCase();
  const primaryNorm = norm(params.primaryModel);
  const fallbackNorm = norm(params.fallbackModel);

  let primaryAttempts = 0;
  let fallbackAttempts = 0;
  const seen = new Set<string>();
  const attemptedModels: string[] = [];
  let lastModelUsed: string | undefined;

  for (const entry of logs) {
    const model = (entry.model || '').trim();
    const modelNorm = norm(model);
    if (model) {
      lastModelUsed = model;
      if (!seen.has(model)) {
        seen.add(model);
        attemptedModels.push(model);
      }
    }

    const isFallback =
      Boolean(entry.usedFallbackModel) ||
      (Boolean(fallbackNorm) && modelNorm === fallbackNorm && modelNorm !== primaryNorm) ||
      (Boolean(primaryNorm) && Boolean(modelNorm) && modelNorm !== primaryNorm);

    if (isFallback) {
      fallbackAttempts += 1;
    } else {
      primaryAttempts += 1;
    }
  }

  return {
    totalAttempts: primaryAttempts + fallbackAttempts,
    primaryAttempts,
    fallbackAttempts,
    attemptedModels,
    ...(lastModelUsed ? { lastModelUsed } : {}),
  };
}

export type GeminiErrorType =
  | 'RATE_LIMIT'
  | 'INTERNAL_ERROR'
  | 'BAD_GATEWAY'
  | 'SERVICE_UNAVAILABLE'
  | 'GATEWAY_TIMEOUT'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'CLIENT_ERROR'
  | 'AUTH_ERROR'
  | 'NOT_FOUND'
  | 'CONFIG_ERROR'
  | 'UNKNOWN_ERROR';

export interface GeminiErrorClassification {
  httpStatus?: number;
  errorType: GeminiErrorType;
  isTemporary: boolean;
  retryAfterMs?: number;
  sanitizedMessage: string;
}

export interface SanitizedGeminiErrorLog {
  timestamp: string;
  scope: string;
  model: string;
  errorType: GeminiErrorType;
  httpStatus?: number;
  isTemporary: boolean;
  message: string;
}

export function sanitizeErrorMessage(raw: string): string {
  return (raw || '')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /\b(api[_-]?key|token|secret|password|authorization)\b\s*[:=]\s*["']?[^\s"',}]+["']?/gi,
      '$1=[REDACTED]',
    )
    .replace(/\+?\b\d{8,15}\b/g, '[REDACTED_PHONE]')
    .slice(0, 320);
}

function readHeaderCaseInsensitive(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const maybeHeadersObj = headers as { get?: (key: string) => string | null };
  if (typeof maybeHeadersObj.get === 'function') {
    const val = maybeHeadersObj.get(name);
    return val ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
    if (k.toLowerCase() === target && Array.isArray(v) && typeof v[0] === 'string') {
      return v[0];
    }
  }
  return undefined;
}

export function parseRetryAfterMs(
  rawValue: unknown,
  maxCapMs = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue >= 0) {
    return Math.min(Math.round(rawValue), maxCapMs);
  }
  if (typeof rawValue === 'object' && rawValue !== null) {
    const rec = rawValue as Record<string, unknown>;
    if (typeof rec.seconds === 'number' && Number.isFinite(rec.seconds) && rec.seconds >= 0) {
      const nanosMs = typeof rec.nanos === 'number' ? Math.round(rec.nanos / 1_000_000) : 0;
      return Math.min(Math.round(rec.seconds * 1000 + nanosMs), maxCapMs);
    }
  }
  if (typeof rawValue !== 'string') return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;

  const durationMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|minutes?)$/i);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const unit = durationMatch[2].toLowerCase();
    if (Number.isFinite(amount) && amount >= 0) {
      const multiplier = unit === 'ms' ? 1 : unit.startsWith('m') ? 60_000 : 1000;
      return Math.min(Math.round(amount * multiplier), maxCapMs);
    }
  }

  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
    return Math.min(Math.round(numericSeconds * 1000), maxCapMs);
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const delta = parsedDateMs - Date.now();
    if (delta > 0) {
      return Math.min(Math.round(delta), maxCapMs);
    }
  }

  return undefined;
}

export function extractRetryAfterMsFromError(
  err: unknown,
  maxCapMs = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (!err || typeof err !== 'object') {
    const rawMsg = typeof err === 'string' ? err : '';
    const msgMatch = rawMsg.match(/(?:retry\s+(?:in|after)|retryDelay["']?\s*[:=]\s*["']?)(\d+(?:\.\d+)?\s*(?:ms|s|m)?)/i);
    return msgMatch ? parseRetryAfterMs(msgMatch[1], maxCapMs) : undefined;
  }
  const rec = err as Record<string, unknown>;
  if (typeof rec.retryAfterMs === 'number') {
    return parseRetryAfterMs(rec.retryAfterMs, maxCapMs);
  }
  const directHeader = readHeaderCaseInsensitive(rec.headers, 'retry-after');
  if (directHeader) {
    return parseRetryAfterMs(directHeader, maxCapMs);
  }
  if (rec.response && typeof rec.response === 'object') {
    const resp = rec.response as Record<string, unknown>;
    const respHeader = readHeaderCaseInsensitive(resp.headers, 'retry-after');
    if (respHeader) {
      return parseRetryAfterMs(respHeader, maxCapMs);
    }
  }
  const innerError =
    rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : undefined;
  const detailsCandidates = [rec.details, innerError?.details];
  for (const details of detailsCandidates) {
    if (Array.isArray(details)) {
      for (const item of details) {
        if (item && typeof item === 'object' && 'retryDelay' in item) {
          const parsed = parseRetryAfterMs((item as Record<string, unknown>).retryDelay, maxCapMs);
          if (parsed !== undefined) return parsed;
        }
      }
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const msgMatch = msg.match(
    /(?:retry\s+(?:in|after)|retryDelay["']?\s*[:=]\s*["']?)(\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?|m|min)?)/i,
  );
  if (msgMatch) {
    return parseRetryAfterMs(msgMatch[1], maxCapMs);
  }
  return undefined;
}

export function extractHttpStatusFromError(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return rec.status;
    if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) return rec.statusCode;
    if (typeof rec.code === 'number' && Number.isFinite(rec.code)) return rec.code;
    if (rec.response && typeof rec.response === 'object') {
      const resp = rec.response as Record<string, unknown>;
      if (typeof resp.status === 'number' && Number.isFinite(resp.status)) return resp.status;
    }
    if (rec.error && typeof rec.error === 'object') {
      const inner = rec.error as Record<string, unknown>;
      if (typeof inner.code === 'number' && Number.isFinite(inner.code)) return inner.code;
      if (typeof inner.status === 'number' && Number.isFinite(inner.status)) return inner.status;
    }
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (/GEMINI_TIMEOUT|DEADLINE_EXCEEDED/i.test(msg)) return 504;
  if (/\b504\b|Gateway\s+Timeout/i.test(msg)) return 504;
  if (/\b503\b|UNAVAILABLE|high\s+demand|overloaded/i.test(msg)) return 503;
  if (/\b502\b|Bad\s+Gateway/i.test(msg)) return 502;
  if (/\b500\b|INTERNAL/i.test(msg)) return 500;
  if (/\b429\b|RESOURCE_EXHAUSTED|Too\s+Many\s+Requests/i.test(msg)) return 429;
  if (/\b401\b|UNAUTHENTICATED/i.test(msg)) return 401;
  if (/\b403\b|PERMISSION_DENIED/i.test(msg)) return 403;
  if (/\b404\b|NOT_FOUND/i.test(msg)) return 404;
  if (/\b400\b|INVALID_ARGUMENT/i.test(msg)) return 400;
  return undefined;
}

export function classifyGeminiError(err: unknown): GeminiErrorClassification {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const sanitizedMessage = sanitizeErrorMessage(rawMessage);
  const httpStatus = extractHttpStatusFromError(err);
  const retryAfterMs = extractRetryAfterMsFromError(err);

  if (httpStatus === 429 || /RESOURCE_EXHAUSTED|Too\s+Many\s+Requests/i.test(rawMessage)) {
    return {
      httpStatus: httpStatus ?? 429,
      errorType: 'RATE_LIMIT',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (httpStatus === 500 || /\b500\b|\bINTERNAL\b/i.test(rawMessage)) {
    return {
      httpStatus: httpStatus ?? 500,
      errorType: 'INTERNAL_ERROR',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (httpStatus === 502 || /\b502\b|Bad\s+Gateway/i.test(rawMessage)) {
    return {
      httpStatus: httpStatus ?? 502,
      errorType: 'BAD_GATEWAY',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (
    httpStatus === 503 ||
    /\b503\b|UNAVAILABLE|overloaded|high\s+demand/i.test(rawMessage)
  ) {
    return {
      httpStatus: httpStatus ?? 503,
      errorType: 'SERVICE_UNAVAILABLE',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (httpStatus === 504 || /GEMINI_TIMEOUT|DEADLINE_EXCEEDED|Gateway\s+Timeout/i.test(rawMessage)) {
    const isLocalTimeout = /GEMINI_TIMEOUT/i.test(rawMessage);
    return {
      httpStatus: httpStatus ?? 504,
      errorType: isLocalTimeout ? 'TIMEOUT' : 'GATEWAY_TIMEOUT',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (
    /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|fetch\s+failed|network\s+error|socket\s+hang\s+up|aborted/i.test(
      rawMessage,
    )
  ) {
    return {
      httpStatus,
      errorType: 'NETWORK_ERROR',
      isTemporary: true,
      retryAfterMs,
      sanitizedMessage,
    };
  }

  if (httpStatus === 401 || httpStatus === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|API_KEY_INVALID/i.test(rawMessage)) {
    return {
      httpStatus: httpStatus ?? 401,
      errorType: 'AUTH_ERROR',
      isTemporary: false,
      sanitizedMessage,
    };
  }

  if (httpStatus === 404 || /NOT_FOUND/i.test(rawMessage)) {
    return {
      httpStatus: httpStatus ?? 404,
      errorType: 'NOT_FOUND',
      isTemporary: false,
      sanitizedMessage,
    };
  }

  if (
    (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500) ||
    /INVALID_ARGUMENT/i.test(rawMessage)
  ) {
    return {
      httpStatus: httpStatus ?? 400,
      errorType: 'CLIENT_ERROR',
      isTemporary: false,
      sanitizedMessage,
    };
  }

  return {
    httpStatus,
    errorType: 'UNKNOWN_ERROR',
    isTemporary: false,
    sanitizedMessage,
  };
}

export function computeRetryDelayMs(
  baseDelayMs: number,
  retryAfterMs?: number,
  jitterFn: () => number = Math.random,
): number {
  const safeRandom = Math.max(0, Math.min(1, jitterFn()));
  const jitterMs = Math.round(safeRandom * MAX_JITTER_MS);
  const baseWithJitter = Math.max(0, baseDelayMs + jitterMs);
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(baseWithJitter, Math.min(Math.round(retryAfterMs), MAX_RETRY_AFTER_MS));
  }
  return baseWithJitter;
}

export function getBackgroundRecoveryDelayMs(
  retryIndex: number,
  retryAfterMs?: number,
  jitterFn: () => number = Math.random,
): number {
  const clampedIdx = Math.max(
    0,
    Math.min(BACKGROUND_RECOVERY_DELAYS_MS.length - 1, Math.floor(retryIndex)),
  );
  const baseMs = BACKGROUND_RECOVERY_DELAYS_MS[clampedIdx];
  const safeRandom = Math.max(0, Math.min(1, jitterFn()));
  const jitterMs = Math.round(safeRandom * 1000);
  const computed = baseMs + jitterMs;
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(computed, Math.min(Math.round(retryAfterMs), MAX_BACKGROUND_RETRY_AFTER_MS));
  }
  return computed;
}

export async function withCallTimeout<T>(
  promiseOrFactory: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const targetPromise =
      typeof promiseOrFactory === 'function'
        ? promiseOrFactory(controller.signal)
        : promiseOrFactory;

    return await Promise.race([
      targetPromise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const timeoutErr = new Error(
            `GEMINI_TIMEOUT: la llamada superó ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
          );
          (timeoutErr as Error & { status?: number }).status = 504;
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function logSanitizedGeminiError(params: {
  scope: string;
  model: string;
  classification: GeminiErrorClassification;
  logger?: (entry: SanitizedGeminiErrorLog) => void;
  warnOnly?: boolean;
}): SanitizedGeminiErrorLog {
  const entry: SanitizedGeminiErrorLog = {
    timestamp: new Date().toISOString(),
    scope: params.scope,
    model: params.model || 'unknown',
    errorType: params.classification.errorType,
    httpStatus: params.classification.httpStatus,
    isTemporary: params.classification.isTemporary,
    message: params.classification.sanitizedMessage,
  };
  if (params.logger) {
    params.logger(entry);
  } else if (params.warnOnly) {
    console.warn('[GeminiFallback]', JSON.stringify(entry));
  } else {
    console.error('[GeminiError]', JSON.stringify(entry));
  }
  return entry;
}

export async function executeWithGeminiRetries<T>(params: {
  model: string;
  scope: string;
  operation: (attempt: number, abortSignal?: AbortSignal) => Promise<T>;
  attemptsLog: GeminiAttemptLog[];
  delaysMs?: readonly number[];
  maxAttempts?: number;
  timeoutMs?: number;
  maxTimeoutRetries?: number;
  maxTotalRetryWaitMs?: number;
  usedFallbackModel?: boolean;
  deferConsoleErrorOnFailover?: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  jitterFn?: () => number;
  onErrorLogged?: (entry: SanitizedGeminiErrorLog) => void;
}): Promise<T> {
  const {
    model,
    scope,
    operation,
    attemptsLog,
    delaysMs = DEFAULT_GEMINI_RETRY_DELAYS_MS,
    maxAttempts: explicitMaxAttempts,
    timeoutMs = DEFAULT_GEMINI_CALL_TIMEOUT_MS,
    maxTimeoutRetries = MAX_TIMEOUT_RETRIES_PER_MODEL,
    maxTotalRetryWaitMs,
    usedFallbackModel,
    deferConsoleErrorOnFailover = false,
    sleepFn = defaultSleep,
    jitterFn = Math.random,
    onErrorLogged,
  } = params;

  const effectiveMaxAttempts =
    typeof explicitMaxAttempts === 'number' && Number.isFinite(explicitMaxAttempts)
      ? clampInt(explicitMaxAttempts, 1, MAX_ALLOWED_ATTEMPTS_PER_MODEL)
      : Math.min(MAX_ALLOWED_ATTEMPTS_PER_MODEL, delaysMs.length + 1);
  const maxRetriesAllowed = Math.max(0, Math.min(delaysMs.length, effectiveMaxAttempts - 1));
  let cumulativeWaitMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    const attemptStartedAt = performance.now();
    try {
      const result = await withCallTimeout((signal) => operation(attempt, signal), timeoutMs);
      const durationMs = Math.max(0, Math.round(performance.now() - attemptStartedAt));
      attemptsLog.push({
        model,
        attempt,
        ok: true,
        durationMs,
        ...(usedFallbackModel ? { usedFallbackModel: true } : {}),
      });
      return result;
    } catch (err) {
      const durationMs = Math.max(0, Math.round(performance.now() - attemptStartedAt));
      lastError = err;
      const classification = classifyGeminiError(err);
      const maxRetriesForError =
        classification.errorType === 'TIMEOUT'
          ? Math.min(maxRetriesAllowed, maxTimeoutRetries)
          : maxRetriesAllowed;
      const canRetryBase = classification.isTemporary && attempt <= maxRetriesForError;
      const delayCandidate = delaysMs[Math.min(attempt - 1, Math.max(0, delaysMs.length - 1))] ?? 1000;
      const candidateWaitMs = canRetryBase
        ? computeRetryDelayMs(delayCandidate, classification.retryAfterMs, jitterFn)
        : undefined;
      const withinWaitBudget =
        candidateWaitMs !== undefined &&
        (typeof maxTotalRetryWaitMs !== 'number' ||
          cumulativeWaitMs + candidateWaitMs <= maxTotalRetryWaitMs);
      const canRetry = canRetryBase && withinWaitBudget;
      const waitMs = canRetry ? candidateWaitMs : undefined;

      attemptsLog.push({
        model,
        attempt,
        statusCode: classification.httpStatus,
        ok: false,
        durationMs,
        error: classification.sanitizedMessage,
        waitMsBeforeRetry: waitMs,
        ...(classification.retryAfterMs !== undefined
          ? { retryAfterMs: classification.retryAfterMs }
          : {}),
        ...(usedFallbackModel ? { usedFallbackModel: true } : {}),
      });

      if (!canRetry || waitMs === undefined) {
        logSanitizedGeminiError({
          scope,
          model,
          classification,
          logger: onErrorLogged,
          warnOnly: deferConsoleErrorOnFailover,
        });
        throw err;
      }

      cumulativeWaitMs += waitMs;
      await sleepFn(waitMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// Per-conversation mutex / concurrency guard
const conversationQueues = new Map<string, Promise<unknown>>();
const activeConversationCounts = new Map<string, number>();

export function isConversationProcessing(conversationId: string): boolean {
  return (activeConversationCounts.get(conversationId) || 0) > 0;
}

export async function runWithConversationLock<T>(
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = (conversationId || '').trim() || '__global__';
  const previous = conversationQueues.get(key) || Promise.resolve();
  activeConversationCounts.set(key, (activeConversationCounts.get(key) || 0) + 1);

  const runCurrent = previous
    .catch(() => undefined)
    .then(async () => await fn());

  const cleanupChain = runCurrent.then(
    () => undefined,
    () => undefined,
  );
  conversationQueues.set(key, cleanupChain);

  try {
    return await runCurrent;
  } finally {
    const nextCount = (activeConversationCounts.get(key) || 1) - 1;
    if (nextCount <= 0) {
      activeConversationCounts.delete(key);
    } else {
      activeConversationCounts.set(key, nextCount);
    }
    if (conversationQueues.get(key) === cleanupChain) {
      conversationQueues.delete(key);
    }
  }
}

// Duplicate request protection (short-TTL in-memory idempotency cache)
interface CachedIdempotentEntry<T> {
  expiresAt: number;
  promise: Promise<T>;
}

const idempotentRequests = new Map<string, CachedIdempotentEntry<unknown>>();
const DEFAULT_IDEMPOTENCY_TTL_MS = 60_000;

export function runIdempotentRequest<T>(
  requestKey: string | undefined | null,
  fn: () => Promise<T>,
  ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
): Promise<T> {
  const cleanKey = (requestKey || '').trim();
  if (!cleanKey) {
    return fn();
  }

  const now = Date.now();
  for (const [k, entry] of idempotentRequests.entries()) {
    if (entry.expiresAt <= now) {
      idempotentRequests.delete(k);
    }
  }

  const existing = idempotentRequests.get(cleanKey);
  if (existing && existing.expiresAt > now) {
    return existing.promise as Promise<T>;
  }

  const promise = fn().catch((err) => {
    idempotentRequests.delete(cleanKey);
    throw err;
  });

  idempotentRequests.set(cleanKey, {
    expiresAt: now + ttlMs,
    promise,
  });

  return promise;
}

export interface PendingInboundTurnMessage {
  id: string;
  direction: 'entrante' | 'saliente';
  sender: 'cliente' | 'ia' | 'humano';
  body: string;
  status?: string;
  inboundImage?: import('../../shared/types.ts').InboundImageAttachment;
  createdAt?: string;
}

export interface PendingInboundTurnResult {
  hasPendingInbound: boolean;
  pendingMessages: PendingInboundTurnMessage[];
  historyBefore: Array<{
    direction: 'entrante' | 'saliente';
    sender: 'cliente' | 'ia' | 'humano';
    body: string;
    status?: string;
    inboundImage?: import('../../shared/types.ts').InboundImageAttachment;
  }>;
  latestAnsweredReply?: PendingInboundTurnMessage;
}

export function extractPendingInboundTurn(
  chronologicalMessages: PendingInboundTurnMessage[],
): PendingInboundTurnResult {
  const substantive = chronologicalMessages.filter((m) => m.status !== 'fallback_wait_notice');
  if (substantive.length === 0) {
    return {
      hasPendingInbound: false,
      pendingMessages: [],
      historyBefore: [],
    };
  }

  let lastOutboundIdx = -1;
  for (let i = substantive.length - 1; i >= 0; i--) {
    if (substantive[i].direction === 'saliente') {
      lastOutboundIdx = i;
      break;
    }
  }

  if (lastOutboundIdx === substantive.length - 1) {
    return {
      hasPendingInbound: false,
      pendingMessages: [],
      historyBefore: substantive.map((m) => ({
        direction: m.direction,
        sender: m.sender,
        body: m.body,
        ...(m.status ? { status: m.status } : {}),
        ...(m.inboundImage ? { inboundImage: m.inboundImage } : {}),
      })),
      latestAnsweredReply: substantive[lastOutboundIdx],
    };
  }

  const pendingMessages = substantive.slice(lastOutboundIdx + 1).filter((m) => m.direction === 'entrante');
  const historyBefore = substantive.slice(0, lastOutboundIdx + 1).map((m) => ({
    direction: m.direction,
    sender: m.sender,
    body: m.body,
    ...(m.status ? { status: m.status } : {}),
    ...(m.inboundImage ? { inboundImage: m.inboundImage } : {}),
  }));

  return {
    hasPendingInbound: pendingMessages.length > 0,
    pendingMessages,
    historyBefore,
  };
}

export function buildResponseTimingAttemptMeta(
  aiResult: Pick<import('../../shared/types.ts').AISalesTurnResult, 'attemptsLog' | 'fallbackTriggered' | 'modelUsed'>,
  primaryModel?: string,
): {
  primaryModel?: string;
  fallbackUsed: boolean;
  attempts: GeminiAttemptLog[];
} {
  const cleanPrimary = (primaryModel || '').trim() || undefined;
  const attempts: GeminiAttemptLog[] = (aiResult.attemptsLog || []).map((a) => ({
    attempt: a.attempt,
    model: a.model,
    ok: a.ok,
    ...(typeof a.durationMs === 'number' ? { durationMs: Math.round(a.durationMs) } : {}),
    ...(typeof a.statusCode === 'number' ? { statusCode: a.statusCode } : {}),
    ...(a.error ? { error: a.error } : {}),
    ...(typeof a.waitMsBeforeRetry === 'number' ? { waitMsBeforeRetry: Math.round(a.waitMsBeforeRetry) } : {}),
    ...(a.usedFallbackModel !== undefined ? { usedFallbackModel: a.usedFallbackModel } : {}),
    ...(typeof a.retryAfterMs === 'number' ? { retryAfterMs: Math.round(a.retryAfterMs) } : {}),
  }));
  const fallbackUsed =
    Boolean(aiResult.fallbackTriggered) ||
    attempts.some((a) => Boolean(a.usedFallbackModel)) ||
    Boolean(cleanPrimary && aiResult.modelUsed && aiResult.modelUsed !== cleanPrimary);

  return {
    ...(cleanPrimary ? { primaryModel: cleanPrimary } : {}),
    fallbackUsed,
    attempts,
  };
}


