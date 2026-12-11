import crypto from 'node:crypto';
import type {
  GeminiErrorAlertRecord,
  GeminiRecoveryStatus,
} from '../../shared/types.ts';
import { getSupabaseAdmin } from '../db/supabaseClient.ts';
import {
  BACKGROUND_RECOVERY_DELAYS_MS,
  DEFAULT_MAX_ATTEMPTS_PER_MODEL,
  deriveMessageDeliveryState,
  getBackgroundRecoveryDelayMs,
  MAX_BACKGROUND_RECOVERY_ATTEMPTS,
  MAX_PENDING_STALL_AGE_MS,
  resolveGeminiRetryPolicy,
  sanitizeErrorMessage,
  STALE_PROCESSING_LOCK_MS,
} from './geminiRecovery.ts';

export const RECOVERY_QUEUE_SETTINGS_KEY = 'ai_recovery_queue';
export const GEMINI_ERROR_LOGS_SETTINGS_KEY = 'gemini_error_logs';
const MAX_STORED_ALERTS = 60;
const MAX_STORED_JOBS = 100;
const SERVER_BOOT_INSTANCE_ID = `srv_${crypto.randomUUID()}`;

export interface PendingQueueMessageItem {
  id: string;
  body: string;
  createdAt: string;
  requestId?: string;
}

export interface AiRecoveryJobRecord {
  id: string;
  alertId: string;
  conversationId: string;
  customerId: string;
  customerLabel: string;
  isSimulator: boolean;
  source: 'whatsapp' | 'simulator';
  attempts: number;
  maxAttempts: number;
  maxAttemptsPerModel?: number;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';
  nextRunAt: string;
  lastErrorCode: number | null;
  lastErrorType: string;
  lastErrorMessage: string;
  modelUsed: string;
  primaryModel?: string;
  fallbackModel?: string;
  attemptedModels?: string[];
  totalAttempts?: number;
  primaryAttempts?: number;
  fallbackAttempts?: number;
  deliveryAttempts?: number;
  inboundMessageIds?: string[];
  pendingMessages?: PendingQueueMessageItem[];
  pendingMessagePreview: string;
  processingStartedAt?: string | null;
  processingInstanceId?: string | null;
  lastAvailabilityCheckAt?: string | null;
  nextAvailabilityCheckAt?: string | null;
  isStalled?: boolean;
  stalledReason?: string | null;
  stalledDetectedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecoveryStorageAdapter {
  readSettingJson<T>(key: string): Promise<T | null>;
  writeSettingJson(key: string, value: unknown): Promise<void>;
}

const supabaseRecoveryStorage: RecoveryStorageAdapter = {
  async readSettingJson<T>(key: string): Promise<T | null> {
    const db = getSupabaseAdmin();
    if (!db) return null;
    const { data, error } = await db
      .from('settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    if (error || !data) return null;
    let raw: unknown = (data as { value?: unknown }).value;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    return (raw as T) ?? null;
  },
  async writeSettingJson(key: string, value: unknown): Promise<void> {
    const db = getSupabaseAdmin();
    if (!db) return;
    const { error } = await db.from('settings').upsert(
      {
        key,
        value,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
    if (error) {
      console.error(`[RecoveryStore] Error guardando ${key} en Supabase:`, error.message);
      throw new Error(`Error guardando ${key} en recuperación: ${error.message}`);
    }
  },
};

export function createMemoryRecoveryStorage(initial?: {
  jobs?: AiRecoveryJobRecord[];
  alerts?: GeminiErrorAlertRecord[];
}): RecoveryStorageAdapter {
  const store = new Map<string, unknown>();
  if (initial?.jobs) store.set(RECOVERY_QUEUE_SETTINGS_KEY, structuredClone(initial.jobs));
  if (initial?.alerts) store.set(GEMINI_ERROR_LOGS_SETTINGS_KEY, structuredClone(initial.alerts));
  return {
    async readSettingJson<T>(key: string): Promise<T | null> {
      const val = store.get(key);
      return val === undefined ? null : (structuredClone(val) as T);
    },
    async writeSettingJson(key: string, value: unknown): Promise<void> {
      store.set(key, structuredClone(value));
    },
  };
}

function mergeStringListUnique(existing?: string[], incoming?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of [...(existing || []), ...(incoming || [])]) {
    const clean = (val || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergePendingMessagesChronologically(
  existing?: PendingQueueMessageItem[],
  incoming?: PendingQueueMessageItem[],
): PendingQueueMessageItem[] {
  const byId = new Map<string, PendingQueueMessageItem>();
  for (const item of [...(existing || []), ...(incoming || [])]) {
    const id = (item?.id || '').trim();
    if (!id) continue;
    const body = (item.body || '').trim();
    const createdAt = (item.createdAt || '').trim() || new Date().toISOString();
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, {
        id,
        body,
        createdAt,
        ...(item.requestId ? { requestId: item.requestId } : {}),
      });
    } else {
      byId.set(id, {
        id,
        body: body || prev.body,
        createdAt: Date.parse(createdAt) < Date.parse(prev.createdAt) ? createdAt : prev.createdAt,
        ...(item.requestId || prev.requestId ? { requestId: item.requestId || prev.requestId } : {}),
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function getJobOldestTimestampMs(job: AiRecoveryJobRecord): number {
  const firstMsg = job.pendingMessages && job.pendingMessages[0];
  const msgMs = firstMsg ? Date.parse(firstMsg.createdAt) : Number.NaN;
  if (Number.isFinite(msgMs)) return msgMs;
  const createdMs = Date.parse(job.createdAt);
  if (Number.isFinite(createdMs)) return createdMs;
  return Date.parse(job.nextRunAt) || 0;
}

export interface RecoveryStore {
  listErrorAlerts(): Promise<GeminiErrorAlertRecord[]>;
  listRecoveryJobs(): Promise<AiRecoveryJobRecord[]>;
  getDuePendingRecoveryJobs(nowMs?: number): Promise<AiRecoveryJobRecord[]>;
  getAvailabilityProbeCandidateJobs(nowMs?: number): Promise<AiRecoveryJobRecord[]>;
  deferAvailabilityProbe(jobId: string, nextProbeIso: string, errorMsg?: string): Promise<void>;
  claimRecoveryJob(jobId: string): Promise<AiRecoveryJobRecord | null>;
  claimJobForManualRetry(jobId: string): Promise<AiRecoveryJobRecord | null>;
  reclaimStaleAndDetectStalledJobs(nowMs?: number): Promise<
    Array<{ job: AiRecoveryJobRecord; alert: GeminiErrorAlertRecord | null }>
  >;
  hasCompletedJobForInboundId(conversationId: string, inboundMessageId: string): Promise<boolean>;
  enqueueFailureForRecovery(params: {
    conversationId: string;
    customerId: string;
    customerLabel: string;
    isSimulator: boolean;
    source: 'whatsapp' | 'simulator';
    errorCode?: number;
    errorType: string;
    errorMessage: string;
    modelUsed: string;
    primaryModel?: string;
    fallbackModel?: string;
    attemptedModels?: string[];
    initialRetriesCount: number;
    primaryAttemptsCount?: number;
    fallbackAttemptsCount?: number;
    maxAttemptsPerModel?: number;
    maxRecoveryCycles?: number;
    pendingMessagePreview: string;
    inboundMessageIds?: string[];
    pendingMessages?: PendingQueueMessageItem[];
    isTemporary: boolean;
    retryAfterMs?: number;
    immediate?: boolean;
  }): Promise<{
    job: AiRecoveryJobRecord;
    alert: GeminiErrorAlertRecord;
    exhaustedImmediately: boolean;
  }>;
  recordBackgroundRecoveryRetry(params: {
    jobId: string;
    errorCode?: number;
    errorType: string;
    errorMessage: string;
    modelUsed: string;
    attemptedModels?: string[];
    attemptRetriesCount: number;
    primaryAttemptsCount?: number;
    fallbackAttemptsCount?: number;
    deliveryFailed?: boolean;
    isTemporary: boolean;
    retryAfterMs?: number;
  }): Promise<{
    job: AiRecoveryJobRecord | null;
    alert: GeminiErrorAlertRecord | null;
    exhausted: boolean;
  }>;
  markRecoverySuccessForConversation(params: {
    conversationId: string;
    jobId?: string;
    extraRetries?: number;
    extraPrimaryAttempts?: number;
    extraFallbackAttempts?: number;
    incrementDeliveryAttempt?: boolean;
    modelUsed?: string;
    attemptedModels?: string[];
    recoveredAtIso?: string;
  }): Promise<void>;
  cancelRecoveryForConversation(params: {
    conversationId: string;
    resolution?: 'resolved' | 'recovered';
  }): Promise<void>;
  recordTransientRecoveredTurn(params: {
    conversationId: string;
    customerId: string;
    customerLabel: string;
    isSimulator: boolean;
    source: 'whatsapp' | 'simulator' | 'scheduler';
    taskType: 'normal' | 'intro_info' | 'followup_1' | 'followup_2';
    errorCode?: number;
    errorType: string;
    errorMessage: string;
    modelUsed: string;
    primaryModel?: string;
    fallbackModel?: string;
    attemptedModels?: string[];
    inboundMessageIds?: string[];
    retryCount: number;
    primaryAttemptsCount?: number;
    fallbackAttemptsCount?: number;
    maxAttemptsPerModel?: number;
    maxRecoveryCycles?: number;
    pendingMessagePreview: string;
  }): Promise<GeminiErrorAlertRecord>;
  recordScheduledTaskFailureOrRecovery(params: {
    conversationId: string;
    customerId: string;
    customerLabel: string;
    isSimulator: boolean;
    taskType: 'intro_info' | 'followup_1' | 'followup_2';
    errorCode?: number;
    errorType: string;
    errorMessage: string;
    modelUsed: string;
    primaryModel?: string;
    fallbackModel?: string;
    attemptedModels?: string[];
    retryCount: number;
    primaryAttemptsCount?: number;
    fallbackAttemptsCount?: number;
    recoveryCycles?: number;
    maxRecoveryCycles?: number;
    maxAttemptsPerModel?: number;
    deliveryAttempts?: number;
    status: 'retrying' | 'recovered' | 'failed';
    nextRetryAt?: string | null;
  }): Promise<GeminiErrorAlertRecord>;
  resolveAlertById(alertId: string, resolution?: 'resolved' | 'recovered'): Promise<GeminiErrorAlertRecord | null>;
  getAlertById(alertId: string): Promise<GeminiErrorAlertRecord | null>;
  getConversationRecoveryState(conversationId: string): Promise<{
    job: AiRecoveryJobRecord | null;
    alert: GeminiErrorAlertRecord | null;
  }>;
}

export function createRecoveryStore(
  adapter: RecoveryStorageAdapter = supabaseRecoveryStorage,
  options?: { instanceId?: string },
): RecoveryStore {
  const instanceId = (options?.instanceId || '').trim() || SERVER_BOOT_INSTANCE_ID;
  let opQueue: Promise<unknown> = Promise.resolve();
  let jobsCache: AiRecoveryJobRecord[] | null = null;
  let alertsCache: GeminiErrorAlertRecord[] | null = null;

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.catch(() => undefined).then(fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function loadJobs(): Promise<AiRecoveryJobRecord[]> {
    const fromStorage = await adapter.readSettingJson<unknown>(RECOVERY_QUEUE_SETTINGS_KEY);
    if (Array.isArray(fromStorage)) {
      jobsCache = fromStorage.filter(
        (j): j is AiRecoveryJobRecord => Boolean(j && typeof j === 'object' && 'id' in j && 'conversationId' in j),
      );
    } else if (jobsCache === null) {
      jobsCache = [];
    }
    return [...jobsCache];
  }

  async function saveJobs(next: AiRecoveryJobRecord[]): Promise<void> {
    const trimmed = next.slice(0, MAX_STORED_JOBS);
    await adapter.writeSettingJson(RECOVERY_QUEUE_SETTINGS_KEY, trimmed);
    jobsCache = trimmed;
  }

  async function loadAlerts(): Promise<GeminiErrorAlertRecord[]> {
    const fromStorage = await adapter.readSettingJson<unknown>(GEMINI_ERROR_LOGS_SETTINGS_KEY);
    if (Array.isArray(fromStorage)) {
      alertsCache = fromStorage.filter(
        (a): a is GeminiErrorAlertRecord =>
          Boolean(a && typeof a === 'object' && 'id' in a && 'conversationId' in a),
      );
    } else if (alertsCache === null) {
      alertsCache = [];
    }
    return [...alertsCache];
  }

  async function saveAlerts(next: GeminiErrorAlertRecord[]): Promise<void> {
    const trimmed = next.slice(0, MAX_STORED_ALERTS);
    await adapter.writeSettingJson(GEMINI_ERROR_LOGS_SETTINGS_KEY, trimmed);
    alertsCache = trimmed;
  }

  async function reclaimAndDetectStalledUnlocked(nowMs: number): Promise<
    Array<{ job: AiRecoveryJobRecord; alert: GeminiErrorAlertRecord | null }>
  > {
    const nowIso = new Date(nowMs).toISOString();
    const jobs = await loadJobs();
    const alerts = await loadAlerts();
    let jobsChanged = false;
    let alertsChanged = false;
    const newlyStalled: Array<{ job: AiRecoveryJobRecord; alert: GeminiErrorAlertRecord | null }> = [];

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];

      // 1. Recover abandoned/crashed 'processing' locks without resetting counters or bypassing future backoff
      if (job.status === 'processing') {
        const lockRefMs = Date.parse(job.processingStartedAt || job.updatedAt);
        const ownedByPreviousInstance = Boolean(
          job.processingInstanceId && job.processingInstanceId !== instanceId,
        );
        if (
          ownedByPreviousInstance ||
          !Number.isFinite(lockRefMs) ||
          nowMs - lockRefMs >= STALE_PROCESSING_LOCK_MS
        ) {
          const exhaustedByAttempts = job.attempts >= job.maxAttempts;
          const existingNextRunMs = Date.parse(job.nextRunAt || '');
          const preserveFutureNextRun =
            !exhaustedByAttempts && Number.isFinite(existingNextRunMs) && existingNextRunMs > nowMs;
          const updatedJob: AiRecoveryJobRecord = {
            ...job,
            status: exhaustedByAttempts ? 'failed' : 'pending',
            processingStartedAt: null,
            processingInstanceId: null,
            nextRunAt: preserveFutureNextRun ? job.nextRunAt : nowIso,
            updatedAt: nowIso,
          };
          jobs[i] = updatedJob;
          jobsChanged = true;

          const alertIdx = alerts.findIndex((a) => a.id === updatedJob.alertId);
          if (alertIdx >= 0) {
            const nextRecoveryStatus: GeminiRecoveryStatus = exhaustedByAttempts ? 'failed' : 'retrying';
            alerts[alertIdx] = {
              ...alerts[alertIdx],
              recoveryStatus: nextRecoveryStatus,
              messageState: deriveMessageDeliveryState({
                recoveryStatus: nextRecoveryStatus,
                hasPendingMessage: true,
              }),
              nextRetryAt: exhaustedByAttempts ? alerts[alertIdx].nextRetryAt ?? null : updatedJob.nextRunAt,
              recoveryCycles: updatedJob.attempts,
              maxRecoveryCycles: updatedJob.maxAttempts,
              primaryAttempts: updatedJob.primaryAttempts ?? alerts[alertIdx].primaryAttempts ?? 0,
              fallbackAttempts: updatedJob.fallbackAttempts ?? alerts[alertIdx].fallbackAttempts ?? 0,
              totalAttempts: updatedJob.totalAttempts ?? alerts[alertIdx].totalAttempts,
              deliveryAttempts: updatedJob.deliveryAttempts ?? alerts[alertIdx].deliveryAttempts ?? 0,
              updatedAt: nowIso,
            };
            alertsChanged = true;
          }
        }
      }

      // 2. Detect jobs stuck longer than MAX_PENDING_STALL_AGE_MS
      const currentJob = jobs[i];
      if (
        (currentJob.status === 'pending' || currentJob.status === 'processing') &&
        !currentJob.isStalled
      ) {
        const refMs = getJobOldestTimestampMs(currentJob);
        if (Number.isFinite(refMs) && nowMs - refMs >= MAX_PENDING_STALL_AGE_MS) {
          const stalledReason =
            'Solicitud pendiente bloqueada o retrasada más de 10 minutos; requiere revisión del administrador.';
          const stalledJob: AiRecoveryJobRecord = {
            ...currentJob,
            isStalled: true,
            stalledReason,
            stalledDetectedAt: nowIso,
            updatedAt: nowIso,
          };
          jobs[i] = stalledJob;
          jobsChanged = true;

          let matchedAlert: GeminiErrorAlertRecord | null = null;
          const alertIdx = alerts.findIndex((a) => a.id === stalledJob.alertId);
          if (alertIdx >= 0) {
            matchedAlert = {
              ...alerts[alertIdx],
              hasPendingMessage: true,
              isStalled: true,
              stalledReason,
              stalledDetectedAt: nowIso,
              updatedAt: nowIso,
            };
            alerts[alertIdx] = matchedAlert;
            alertsChanged = true;
          }
          newlyStalled.push({ job: stalledJob, alert: matchedAlert });
        }
      }
    }

    const saves: Promise<void>[] = [];
    if (jobsChanged) saves.push(saveJobs(jobs));
    if (alertsChanged) saves.push(saveAlerts(alerts));
    if (saves.length > 0) await Promise.all(saves);

    return newlyStalled;
  }

  return {
    listErrorAlerts() {
      return serialize(async () => loadAlerts());
    },

    listRecoveryJobs() {
      return serialize(async () => loadJobs());
    },

    reclaimStaleAndDetectStalledJobs(nowMs = Date.now()) {
      return serialize(async () => reclaimAndDetectStalledUnlocked(nowMs));
    },

    hasCompletedJobForInboundId(conversationId: string, inboundMessageId: string) {
      return serialize(async () => {
        const cleanId = (inboundMessageId || '').trim();
        if (!cleanId) return false;
        const jobs = await loadJobs();
        return jobs.some(
          (j) =>
            j.conversationId === conversationId &&
            j.status === 'completed' &&
            ((j.inboundMessageIds || []).includes(cleanId) ||
              (j.pendingMessages || []).some(
                (m) => m.id === cleanId || m.requestId === cleanId,
              )),
        );
      });
    },

    getDuePendingRecoveryJobs(nowMs = Date.now()) {
      return serialize(async () => {
        await reclaimAndDetectStalledUnlocked(nowMs);
        const jobs = await loadJobs();
        return jobs
          .filter((j) => {
            if (j.status !== 'pending') return false;
            const runMs = Date.parse(j.nextRunAt);
            return !Number.isFinite(runMs) || runMs <= nowMs;
          })
          .sort((a, b) => {
            const oldestDiff = getJobOldestTimestampMs(a) - getJobOldestTimestampMs(b);
            if (oldestDiff !== 0) return oldestDiff;
            return Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt);
          });
      });
    },

    getAvailabilityProbeCandidateJobs(nowMs = Date.now()) {
      return serialize(async () => {
        await reclaimAndDetectStalledUnlocked(nowMs);
        const jobs = await loadJobs();
        return jobs
          .filter((j) => {
            if (j.status !== 'failed') return false;
            const hasPendingPayload =
              (j.inboundMessageIds && j.inboundMessageIds.length > 0) ||
              (j.pendingMessages && j.pendingMessages.length > 0) ||
              Boolean((j.pendingMessagePreview || '').trim());
            if (!hasPendingPayload) return false;
            if (!j.nextAvailabilityCheckAt) return true;
            const checkMs = Date.parse(j.nextAvailabilityCheckAt);
            return !Number.isFinite(checkMs) || checkMs <= nowMs;
          })
          .sort((a, b) => getJobOldestTimestampMs(a) - getJobOldestTimestampMs(b));
      });
    },

    deferAvailabilityProbe(jobId: string, nextProbeIso: string, errorMsg?: string) {
      return serialize(async () => {
        const nowIso = new Date().toISOString();
        const jobs = await loadJobs();
        const alerts = await loadAlerts();
        const idx = jobs.findIndex((j) => j.id === jobId);
        if (idx < 0) return;

        const existing = jobs[idx];
        jobs[idx] = {
          ...existing,
          lastAvailabilityCheckAt: nowIso,
          nextAvailabilityCheckAt: nextProbeIso,
          ...(errorMsg ? { lastErrorMessage: sanitizeErrorMessage(errorMsg) } : {}),
          updatedAt: nowIso,
        };

        const alertIdx = alerts.findIndex((a) => a.id === existing.alertId);
        if (alertIdx >= 0) {
          alerts[alertIdx] = {
            ...alerts[alertIdx],
            nextRetryAt: nextProbeIso,
            hasPendingMessage: true,
            recoveryStatus: 'failed',
            messageState: deriveMessageDeliveryState({
              recoveryStatus: 'failed',
              hasPendingMessage: true,
            }),
            updatedAt: nowIso,
          };
        }

        await Promise.all([
          saveJobs(jobs),
          ...(alertIdx >= 0 ? [saveAlerts(alerts)] : []),
        ]);
      });
    },

    claimRecoveryJob(jobId: string) {
      return serialize(async () => {
        const jobs = await loadJobs();
        const idx = jobs.findIndex((j) => j.id === jobId);
        if (idx < 0) return null;
        if (jobs[idx].status !== 'pending') return null;
        const nowIso = new Date().toISOString();
        const updated: AiRecoveryJobRecord = {
          ...jobs[idx],
          status: 'processing',
          processingStartedAt: nowIso,
          processingInstanceId: instanceId,
          updatedAt: nowIso,
        };
        jobs[idx] = updated;
        await saveJobs(jobs);
        return updated;
      });
    },

    claimJobForManualRetry(jobId: string) {
      return serialize(async () => {
        const jobs = await loadJobs();
        const idx = jobs.findIndex((j) => j.id === jobId);
        if (idx < 0) return null;
        if (jobs[idx].status !== 'pending' && jobs[idx].status !== 'failed') {
          return null;
        }
        const nowIso = new Date().toISOString();
        const updated: AiRecoveryJobRecord = {
          ...jobs[idx],
          status: 'processing',
          processingStartedAt: nowIso,
          processingInstanceId: instanceId,
          updatedAt: nowIso,
        };
        jobs[idx] = updated;
        await saveJobs(jobs);
        return updated;
      });
    },

    enqueueFailureForRecovery(params) {
      return serialize(async () => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const policy = resolveGeminiRetryPolicy({
          maxAttemptsPerModel: params.maxAttemptsPerModel,
          maxRecoveryCycles: params.maxRecoveryCycles,
        });
        const sanitized = sanitizeErrorMessage(params.errorMessage || 'Error temporal de Gemini');
        const preview = (params.pendingMessagePreview || '').trim().slice(0, 140);
        const incomingAttempted = mergeStringListUnique(
          params.attemptedModels,
          params.modelUsed ? [params.modelUsed] : [],
        );
        const incomingIds = mergeStringListUnique(
          params.inboundMessageIds,
          (params.pendingMessages || []).map((m) => m.id),
        );
        const jobs = await loadJobs();
        const alerts = await loadAlerts();

        const addedPrimary =
          params.primaryAttemptsCount !== undefined
            ? Math.max(0, params.primaryAttemptsCount)
            : Math.max(0, params.initialRetriesCount);
        const addedFallback =
          params.fallbackAttemptsCount !== undefined
            ? Math.max(0, params.fallbackAttemptsCount)
            : 0;
        const addedTotal = addedPrimary + addedFallback;

        let existingJobIdx = jobs.findIndex(
          (j) =>
            j.conversationId === params.conversationId &&
            (j.status === 'pending' || j.status === 'processing'),
        );

        // Reuse any unresolved 'failed' job for the same conversation rather than creating duplicates
        if (existingJobIdx < 0) {
          existingJobIdx = jobs.findIndex(
            (j) => j.conversationId === params.conversationId && j.status === 'failed',
          );
        }

        const exhaustedImmediately = !params.isTemporary;
        const delayMs = params.immediate
          ? 0
          : getBackgroundRecoveryDelayMs(0, params.retryAfterMs);
        const nextRunAt =
          exhaustedImmediately || delayMs <= 0
            ? nowIso
            : new Date(nowMs + delayMs).toISOString();
        const nextProbeIso = new Date(nowMs + policy.availabilityProbeCooldownMs).toISOString();

        if (existingJobIdx >= 0) {
          const existingJob = jobs[existingJobIdx];
          const existingIdSet = new Set(existingJob.inboundMessageIds || []);
          const hasBrandNewInbound =
            incomingIds.length > 0 && incomingIds.some((id) => !existingIdSet.has(id));

          const mergedPending = mergePendingMessagesChronologically(
            existingJob.pendingMessages,
            params.pendingMessages,
          );
          const mergedInboundIds = mergeStringListUnique(
            existingJob.inboundMessageIds,
            incomingIds,
          );
          const mergedAttempted = mergeStringListUnique(
            existingJob.attemptedModels,
            incomingAttempted,
          );

          const nextPrimary = (existingJob.primaryAttempts ?? 0) + addedPrimary;
          const nextFallback = (existingJob.fallbackAttempts ?? 0) + addedFallback;
          const totalAttempts = Math.max(
            (existingJob.totalAttempts ?? existingJob.attempts) + addedTotal,
            nextPrimary + nextFallback,
          );

          const wasFailed = existingJob.status === 'failed';
          const effectiveMaxAttempts =
            wasFailed && hasBrandNewInbound
              ? existingJob.attempts + policy.maxRecoveryCycles
              : Math.max(existingJob.maxAttempts, policy.maxRecoveryCycles);
          const keepFailed = exhaustedImmediately || (wasFailed && !hasBrandNewInbound);
          const nextJobStatus: AiRecoveryJobRecord['status'] = keepFailed
            ? 'failed'
            : existingJob.status === 'processing'
              ? 'pending'
              : 'pending';

          // Preserve existing future backoff timer if duplicate/overlapping call arrives on a pending job
          const existingNextMs = Date.parse(existingJob.nextRunAt || '');
          const effectiveNextRunAt = keepFailed
            ? nowIso
            : !params.immediate &&
                existingJob.status === 'pending' &&
                Number.isFinite(existingNextMs) &&
                existingNextMs > nowMs
              ? existingJob.nextRunAt
              : nextRunAt;

          const updatedJob: AiRecoveryJobRecord = {
            ...existingJob,
            maxAttempts: effectiveMaxAttempts,
            maxAttemptsPerModel:
              params.maxAttemptsPerModel ??
              existingJob.maxAttemptsPerModel ??
              policy.maxAttemptsPerModel,
            status: nextJobStatus,
            processingStartedAt: null,
            processingInstanceId: null,
            nextRunAt: effectiveNextRunAt,
            nextAvailabilityCheckAt: keepFailed
              ? nextProbeIso
              : existingJob.nextAvailabilityCheckAt ?? null,
            lastErrorCode: params.errorCode ?? existingJob.lastErrorCode,
            lastErrorType: params.errorType,
            lastErrorMessage: sanitized,
            modelUsed: params.modelUsed || existingJob.modelUsed,
            primaryModel: params.primaryModel || existingJob.primaryModel,
            fallbackModel: params.fallbackModel ?? existingJob.fallbackModel,
            attemptedModels: mergedAttempted,
            totalAttempts,
            primaryAttempts: nextPrimary,
            fallbackAttempts: nextFallback,
            deliveryAttempts: existingJob.deliveryAttempts ?? 0,
            inboundMessageIds: mergedInboundIds,
            pendingMessages: mergedPending,
            pendingMessagePreview: preview || existingJob.pendingMessagePreview,
            updatedAt: nowIso,
          };
          jobs[existingJobIdx] = updatedJob;

          const nextRecoveryStatus: GeminiRecoveryStatus = keepFailed ? 'failed' : 'retrying';
          const nextAlertRetryAt = keepFailed ? nextProbeIso : effectiveNextRunAt;

          const alertIdx = alerts.findIndex((a) => a.id === updatedJob.alertId);
          let updatedAlert: GeminiErrorAlertRecord;
          if (alertIdx >= 0) {
            const prevAlert = alerts[alertIdx];
            const alertAttempted = mergeStringListUnique(prevAlert.attemptedModels, mergedAttempted);
            const alertRetryCount = prevAlert.retryCount + Math.max(0, addedTotal || params.initialRetriesCount);
            updatedAlert = {
              ...prevAlert,
              errorCode: params.errorCode ?? prevAlert.errorCode,
              errorType: params.errorType,
              errorMessage: sanitized,
              modelUsed: params.modelUsed || prevAlert.modelUsed,
              primaryModel: params.primaryModel || prevAlert.primaryModel,
              fallbackModel: params.fallbackModel ?? prevAlert.fallbackModel,
              attemptedModels: alertAttempted,
              retryCount: alertRetryCount,
              totalAttempts: Math.max(alertRetryCount, totalAttempts),
              primaryAttempts: nextPrimary,
              fallbackAttempts: nextFallback,
              recoveryCycles: updatedJob.attempts,
              maxRecoveryCycles: updatedJob.maxAttempts,
              maxAttemptsPerModel: updatedJob.maxAttemptsPerModel,
              deliveryAttempts: updatedJob.deliveryAttempts ?? prevAlert.deliveryAttempts ?? 0,
              maxBackgroundRetries: updatedJob.maxAttempts,
              hasPendingMessage: true,
              inboundMessageIds: mergeStringListUnique(prevAlert.inboundMessageIds, mergedInboundIds),
              recoveryStatus: nextRecoveryStatus,
              messageState: deriveMessageDeliveryState({
                recoveryStatus: nextRecoveryStatus,
                hasPendingMessage: true,
              }),
              nextRetryAt: nextAlertRetryAt,
              pendingMessagePreview: preview || prevAlert.pendingMessagePreview,
              updatedAt: nowIso,
            };
            alerts[alertIdx] = updatedAlert;
          } else {
            updatedAlert = {
              id: updatedJob.alertId,
              conversationId: params.conversationId,
              customerId: params.customerId,
              customerLabel: params.customerLabel,
              isSimulator: params.isSimulator,
              source: params.source,
              taskType: 'normal',
              errorCode: params.errorCode ?? null,
              errorType: params.errorType,
              errorMessage: sanitized,
              modelUsed: params.modelUsed,
              primaryModel: params.primaryModel,
              fallbackModel: params.fallbackModel,
              attemptedModels: mergedAttempted,
              retryCount: addedTotal || Math.max(0, params.initialRetriesCount),
              totalAttempts,
              primaryAttempts: nextPrimary,
              fallbackAttempts: nextFallback,
              recoveryCycles: updatedJob.attempts,
              maxRecoveryCycles: updatedJob.maxAttempts,
              maxAttemptsPerModel: updatedJob.maxAttemptsPerModel,
              deliveryAttempts: updatedJob.deliveryAttempts ?? 0,
              maxBackgroundRetries: updatedJob.maxAttempts,
              recoveryStatus: nextRecoveryStatus,
              messageState: deriveMessageDeliveryState({
                recoveryStatus: nextRecoveryStatus,
                hasPendingMessage: true,
              }),
              nextRetryAt: nextAlertRetryAt,
              hasPendingMessage: true,
              inboundMessageIds: mergedInboundIds,
              pendingMessagePreview: preview,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            alerts.unshift(updatedAlert);
          }

          await Promise.all([saveJobs(jobs), saveAlerts(alerts)]);
          return { job: updatedJob, alert: updatedAlert, exhaustedImmediately };
        }

        const alertId = `gerr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const jobId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const initialRetry = addedTotal || Math.max(0, params.initialRetriesCount);
        const totalAttempts = addedTotal > 0 ? addedTotal : Math.max(0, initialRetry);
        const orderedPending = mergePendingMessagesChronologically([], params.pendingMessages);
        const initialRecoveryStatus: GeminiRecoveryStatus = exhaustedImmediately
          ? 'failed'
          : 'retrying';

        const newAlert: GeminiErrorAlertRecord = {
          id: alertId,
          conversationId: params.conversationId,
          customerId: params.customerId,
          customerLabel: params.customerLabel,
          isSimulator: params.isSimulator,
          source: params.source,
          taskType: 'normal',
          errorCode: params.errorCode ?? null,
          errorType: params.errorType,
          errorMessage: sanitized,
          modelUsed: params.modelUsed,
          primaryModel: params.primaryModel,
          fallbackModel: params.fallbackModel,
          attemptedModels: incomingAttempted,
          retryCount: initialRetry,
          totalAttempts,
          primaryAttempts: addedPrimary,
          fallbackAttempts: addedFallback,
          recoveryCycles: 0,
          maxRecoveryCycles: policy.maxRecoveryCycles,
          maxAttemptsPerModel: policy.maxAttemptsPerModel,
          deliveryAttempts: 0,
          maxBackgroundRetries: policy.maxRecoveryCycles,
          recoveryStatus: initialRecoveryStatus,
          messageState: deriveMessageDeliveryState({
            recoveryStatus: initialRecoveryStatus,
            hasPendingMessage: true,
          }),
          nextRetryAt: exhaustedImmediately ? nextProbeIso : nextRunAt,
          hasPendingMessage: true,
          inboundMessageIds: incomingIds,
          pendingMessagePreview: preview,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const newJob: AiRecoveryJobRecord = {
          id: jobId,
          alertId,
          conversationId: params.conversationId,
          customerId: params.customerId,
          customerLabel: params.customerLabel,
          isSimulator: params.isSimulator,
          source: params.source,
          attempts: 0,
          maxAttempts: policy.maxRecoveryCycles,
          maxAttemptsPerModel: policy.maxAttemptsPerModel,
          status: exhaustedImmediately ? 'failed' : 'pending',
          nextRunAt,
          nextAvailabilityCheckAt: exhaustedImmediately ? nextProbeIso : null,
          lastErrorCode: params.errorCode ?? null,
          lastErrorType: params.errorType,
          lastErrorMessage: sanitized,
          modelUsed: params.modelUsed,
          primaryModel: params.primaryModel,
          fallbackModel: params.fallbackModel,
          attemptedModels: incomingAttempted,
          totalAttempts,
          primaryAttempts: addedPrimary,
          fallbackAttempts: addedFallback,
          deliveryAttempts: 0,
          inboundMessageIds: incomingIds,
          pendingMessages: orderedPending,
          pendingMessagePreview: preview,
          processingStartedAt: null,
          processingInstanceId: null,
          isStalled: false,
          stalledReason: null,
          stalledDetectedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        jobs.unshift(newJob);
        alerts.unshift(newAlert);
        await Promise.all([saveJobs(jobs), saveAlerts(alerts)]);
        return { job: newJob, alert: newAlert, exhaustedImmediately };
      });
    },

    recordBackgroundRecoveryRetry(params) {
      return serialize(async () => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const sanitized = sanitizeErrorMessage(params.errorMessage || 'Error temporal de Gemini');
        const jobs = await loadJobs();
        const alerts = await loadAlerts();

        const idx = jobs.findIndex((j) => j.id === params.jobId);
        if (idx < 0) {
          return { job: null, alert: null, exhausted: true };
        }

        const existing = jobs[idx];
        const policy = resolveGeminiRetryPolicy({
          maxAttemptsPerModel: existing.maxAttemptsPerModel,
          maxRecoveryCycles: existing.maxAttempts,
        });
        const nextAttempts = existing.attempts + 1;
        const exhausted = !params.isTemporary || nextAttempts >= existing.maxAttempts;
        const mergedAttempted = mergeStringListUnique(existing.attemptedModels, [
          ...(params.attemptedModels || []),
          ...(params.modelUsed ? [params.modelUsed] : []),
        ]);

        const addedPrimary =
          params.primaryAttemptsCount !== undefined
            ? Math.max(0, params.primaryAttemptsCount)
            : params.deliveryFailed
              ? 0
              : Math.max(0, params.attemptRetriesCount);
        const addedFallback =
          params.fallbackAttemptsCount !== undefined
            ? Math.max(0, params.fallbackAttemptsCount)
            : 0;
        const addedAttemptCount = params.deliveryFailed
          ? addedPrimary + addedFallback
          : Math.max(1, addedPrimary + addedFallback || params.attemptRetriesCount);

        const nextPrimary = (existing.primaryAttempts ?? 0) + addedPrimary;
        const nextFallback = (existing.fallbackAttempts ?? 0) + addedFallback;
        const nextTotalAttempts = Math.max(
          (existing.totalAttempts ?? existing.attempts) + addedAttemptCount,
          nextPrimary + nextFallback,
        );
        const nextDeliveryAttempts =
          (existing.deliveryAttempts ?? 0) + (params.deliveryFailed ? 1 : 0);

        const delayMs = getBackgroundRecoveryDelayMs(
          Math.min(BACKGROUND_RECOVERY_DELAYS_MS.length - 1, nextAttempts),
          params.retryAfterMs,
        );
        const nextRunAt = new Date(nowMs + delayMs).toISOString();
        const nextProbeIso = new Date(nowMs + policy.availabilityProbeCooldownMs).toISOString();

        const updatedJob: AiRecoveryJobRecord = {
          ...existing,
          attempts: nextAttempts,
          status: exhausted ? 'failed' : 'pending',
          processingStartedAt: null,
          processingInstanceId: null,
          nextRunAt: exhausted ? nowIso : nextRunAt,
          nextAvailabilityCheckAt: exhausted ? nextProbeIso : existing.nextAvailabilityCheckAt ?? null,
          lastErrorCode: params.errorCode ?? existing.lastErrorCode,
          lastErrorType: params.errorType,
          lastErrorMessage: sanitized,
          modelUsed: params.modelUsed || existing.modelUsed,
          attemptedModels: mergedAttempted,
          totalAttempts: nextTotalAttempts,
          primaryAttempts: nextPrimary,
          fallbackAttempts: nextFallback,
          deliveryAttempts: nextDeliveryAttempts,
          updatedAt: nowIso,
        };
        jobs[idx] = updatedJob;

        const nextRecoveryStatus: GeminiRecoveryStatus = exhausted ? 'failed' : 'retrying';
        const alertIdx = alerts.findIndex((a) => a.id === existing.alertId);
        let updatedAlert: GeminiErrorAlertRecord | null = null;
        if (alertIdx >= 0) {
          const prevAlert = alerts[alertIdx];
          const nextRetryCount = prevAlert.retryCount + addedAttemptCount;
          updatedAlert = {
            ...prevAlert,
            errorCode: params.errorCode ?? prevAlert.errorCode,
            errorType: params.errorType,
            errorMessage: sanitized,
            modelUsed: params.modelUsed || prevAlert.modelUsed,
            attemptedModels: mergeStringListUnique(prevAlert.attemptedModels, mergedAttempted),
            retryCount: nextRetryCount,
            totalAttempts: Math.max(nextRetryCount, nextTotalAttempts),
            primaryAttempts: nextPrimary,
            fallbackAttempts: nextFallback,
            recoveryCycles: nextAttempts,
            maxRecoveryCycles: existing.maxAttempts,
            maxAttemptsPerModel: existing.maxAttemptsPerModel ?? DEFAULT_MAX_ATTEMPTS_PER_MODEL,
            deliveryAttempts: nextDeliveryAttempts,
            maxBackgroundRetries: existing.maxAttempts,
            hasPendingMessage: true,
            recoveryStatus: nextRecoveryStatus,
            messageState: deriveMessageDeliveryState({
              recoveryStatus: nextRecoveryStatus,
              hasPendingMessage: true,
            }),
            nextRetryAt: exhausted ? nextProbeIso : nextRunAt,
            updatedAt: nowIso,
          };
          alerts[alertIdx] = updatedAlert;
        }

        await Promise.all([saveJobs(jobs), saveAlerts(alerts)]);
        return { job: updatedJob, alert: updatedAlert, exhausted };
      });
    },

    markRecoverySuccessForConversation(params) {
      return serialize(async () => {
        const nowIso = params.recoveredAtIso || new Date().toISOString();
        const jobs = await loadJobs();
        const alerts = await loadAlerts();
        let jobsChanged = false;
        let alertsChanged = false;

        const hasExplicitBreakdown =
          params.extraPrimaryAttempts !== undefined || params.extraFallbackAttempts !== undefined;
        const fallbackExtra = Math.max(0, params.extraRetries || 0);
        const shouldCountDelivery = params.incrementDeliveryAttempt !== false;

        const targetAlertIds = new Set<string>();
        const breakdownByAlertId = new Map<
          string,
          {
            primaryAttempts: number;
            fallbackAttempts: number;
            totalAttempts: number;
            recoveryCycles: number;
            maxRecoveryCycles: number;
            deliveryAttempts: number;
          }
        >();

        for (let i = 0; i < jobs.length; i++) {
          const j = jobs[i];
          const matchesJob = params.jobId ? j.id === params.jobId : j.conversationId === params.conversationId;
          if (matchesJob && (j.status === 'pending' || j.status === 'processing' || j.status === 'failed')) {
            const addedPrimary = hasExplicitBreakdown
              ? Math.max(0, params.extraPrimaryAttempts ?? 0)
              : params.jobId
                ? 1 + fallbackExtra
                : fallbackExtra;
            const addedFallback = hasExplicitBreakdown
              ? Math.max(0, params.extraFallbackAttempts ?? 0)
              : 0;
            const addedTotal = addedPrimary + addedFallback;
            const nextPrimary = (j.primaryAttempts ?? 0) + addedPrimary;
            const nextFallback = (j.fallbackAttempts ?? 0) + addedFallback;
            const nextTotal = Math.max(
              (j.totalAttempts ?? j.attempts) + addedTotal,
              nextPrimary + nextFallback,
            );
            const nextCycles =
              params.jobId && shouldCountDelivery ? j.attempts + 1 : j.attempts;
            const nextDelivery = (j.deliveryAttempts ?? 0) + (shouldCountDelivery ? 1 : 0);

            jobs[i] = {
              ...j,
              attempts: nextCycles,
              status: 'completed',
              processingStartedAt: null,
              processingInstanceId: null,
              nextAvailabilityCheckAt: null,
              isStalled: false,
              stalledReason: null,
              modelUsed: params.modelUsed || j.modelUsed,
              attemptedModels: mergeStringListUnique(j.attemptedModels, [
                ...(params.attemptedModels || []),
                ...(params.modelUsed ? [params.modelUsed] : []),
              ]),
              totalAttempts: nextTotal,
              primaryAttempts: nextPrimary,
              fallbackAttempts: nextFallback,
              deliveryAttempts: nextDelivery,
              updatedAt: nowIso,
            };
            targetAlertIds.add(j.alertId);
            breakdownByAlertId.set(j.alertId, {
              primaryAttempts: nextPrimary,
              fallbackAttempts: nextFallback,
              totalAttempts: nextTotal,
              recoveryCycles: nextCycles,
              maxRecoveryCycles: j.maxAttempts,
              deliveryAttempts: nextDelivery,
            });
            jobsChanged = true;
          }
        }

        for (let i = 0; i < alerts.length; i++) {
          const a = alerts[i];
          const matchesAlert =
            targetAlertIds.has(a.id) ||
            (a.conversationId === params.conversationId &&
              (!a.taskType || a.taskType === 'normal') &&
              (a.recoveryStatus === 'pending' ||
                a.recoveryStatus === 'retrying' ||
                a.recoveryStatus === 'failed'));
          if (matchesAlert) {
            const jobBreakdown = breakdownByAlertId.get(a.id);
            const addedPrimary = hasExplicitBreakdown
              ? Math.max(0, params.extraPrimaryAttempts ?? 0)
              : fallbackExtra;
            const addedFallback = hasExplicitBreakdown
              ? Math.max(0, params.extraFallbackAttempts ?? 0)
              : 0;
            const nextPrimary =
              jobBreakdown?.primaryAttempts ?? (a.primaryAttempts ?? 0) + addedPrimary;
            const nextFallback =
              jobBreakdown?.fallbackAttempts ?? (a.fallbackAttempts ?? 0) + addedFallback;
            const nextRetryCount = a.retryCount + (addedPrimary + addedFallback);
            const nextTotal =
              jobBreakdown?.totalAttempts ??
              Math.max(
                (a.totalAttempts ?? a.retryCount) + addedPrimary + addedFallback + (hasExplicitBreakdown ? 0 : 1),
                nextPrimary + nextFallback,
              );

            alerts[i] = {
              ...a,
              modelUsed: params.modelUsed || a.modelUsed,
              attemptedModels: mergeStringListUnique(a.attemptedModels, [
                ...(params.attemptedModels || []),
                ...(params.modelUsed ? [params.modelUsed] : []),
              ]),
              retryCount: nextRetryCount,
              totalAttempts: nextTotal,
              primaryAttempts: nextPrimary,
              fallbackAttempts: nextFallback,
              recoveryCycles: jobBreakdown?.recoveryCycles ?? a.recoveryCycles ?? 0,
              maxRecoveryCycles:
                jobBreakdown?.maxRecoveryCycles ?? a.maxRecoveryCycles ?? a.maxBackgroundRetries,
              deliveryAttempts:
                jobBreakdown?.deliveryAttempts ??
                (a.deliveryAttempts ?? 0) + (shouldCountDelivery ? 1 : 0),
              hasPendingMessage: false,
              isStalled: false,
              stalledReason: null,
              recoveryStatus: 'recovered',
              messageState: deriveMessageDeliveryState({
                recoveryStatus: 'recovered',
                hasPendingMessage: false,
              }),
              nextRetryAt: null,
              recoveredAt: nowIso,
              updatedAt: nowIso,
            };
            alertsChanged = true;
          }
        }

        const saves: Promise<void>[] = [];
        if (jobsChanged) saves.push(saveJobs(jobs));
        if (alertsChanged) saves.push(saveAlerts(alerts));
        await Promise.all(saves);
      });
    },

    cancelRecoveryForConversation(params) {
      return serialize(async () => {
        const nowIso = new Date().toISOString();
        const resolution: GeminiRecoveryStatus = params.resolution || 'resolved';
        const jobs = await loadJobs();
        const alerts = await loadAlerts();
        let jobsChanged = false;
        let alertsChanged = false;

        for (let i = 0; i < jobs.length; i++) {
          const j = jobs[i];
          if (
            j.conversationId === params.conversationId &&
            (j.status === 'pending' || j.status === 'processing' || j.status === 'failed')
          ) {
            jobs[i] = {
              ...j,
              status: 'cancelled',
              processingStartedAt: null,
              processingInstanceId: null,
              isStalled: false,
              stalledReason: null,
              updatedAt: nowIso,
            };
            jobsChanged = true;
          }
        }

        for (let i = 0; i < alerts.length; i++) {
          const a = alerts[i];
          if (
            a.conversationId === params.conversationId &&
            (a.recoveryStatus === 'pending' ||
              a.recoveryStatus === 'retrying' ||
              a.recoveryStatus === 'failed')
          ) {
            alerts[i] = {
              ...a,
              recoveryStatus: resolution,
              messageState: deriveMessageDeliveryState({
                recoveryStatus: resolution,
                hasPendingMessage: false,
              }),
              hasPendingMessage: false,
              isStalled: false,
              stalledReason: null,
              nextRetryAt: null,
              resolvedAt: nowIso,
              updatedAt: nowIso,
            };
            alertsChanged = true;
          }
        }

        const saves: Promise<void>[] = [];
        if (jobsChanged) saves.push(saveJobs(jobs));
        if (alertsChanged) saves.push(saveAlerts(alerts));
        await Promise.all(saves);
      });
    },

    recordTransientRecoveredTurn(params) {
      return serialize(async () => {
        const nowIso = new Date().toISOString();
        const alerts = await loadAlerts();
        const policy = resolveGeminiRetryPolicy({
          maxAttemptsPerModel: params.maxAttemptsPerModel,
          maxRecoveryCycles: params.maxRecoveryCycles,
        });
        const retries = Math.max(1, params.retryCount);
        const primaryAttempts = params.primaryAttemptsCount ?? retries;
        const fallbackAttempts = params.fallbackAttemptsCount ?? 0;
        const totalAttempts = Math.max(retries + 1, primaryAttempts + fallbackAttempts);
        const entry: GeminiErrorAlertRecord = {
          id: `gerr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          conversationId: params.conversationId,
          customerId: params.customerId,
          customerLabel: params.customerLabel,
          isSimulator: params.isSimulator,
          source: params.source,
          taskType: params.taskType,
          errorCode: params.errorCode ?? null,
          errorType: params.errorType,
          errorMessage: sanitizeErrorMessage(params.errorMessage),
          modelUsed: params.modelUsed,
          primaryModel: params.primaryModel,
          fallbackModel: params.fallbackModel,
          attemptedModels: mergeStringListUnique(
            params.attemptedModels,
            params.modelUsed ? [params.modelUsed] : [],
          ),
          retryCount: retries,
          totalAttempts,
          primaryAttempts,
          fallbackAttempts,
          recoveryCycles: 0,
          maxRecoveryCycles: policy.maxRecoveryCycles,
          maxAttemptsPerModel: policy.maxAttemptsPerModel,
          deliveryAttempts: 1,
          maxBackgroundRetries: policy.maxRecoveryCycles,
          recoveryStatus: 'recovered',
          messageState: 'entregado',
          hasPendingMessage: false,
          inboundMessageIds: params.inboundMessageIds || [],
          nextRetryAt: null,
          pendingMessagePreview: (params.pendingMessagePreview || '').trim().slice(0, 140),
          createdAt: nowIso,
          updatedAt: nowIso,
          recoveredAt: nowIso,
        };
        alerts.unshift(entry);
        await saveAlerts(alerts);
        return entry;
      });
    },

    recordScheduledTaskFailureOrRecovery(params) {
      return serialize(async () => {
        const nowIso = new Date().toISOString();
        const alerts = await loadAlerts();
        const policy = resolveGeminiRetryPolicy({
          maxAttemptsPerModel: params.maxAttemptsPerModel,
          maxRecoveryCycles: params.maxRecoveryCycles,
        });
        const existingIdx = alerts.findIndex(
          (a) =>
            a.conversationId === params.conversationId &&
            a.taskType === params.taskType &&
            (a.recoveryStatus === 'pending' ||
              a.recoveryStatus === 'retrying' ||
              a.recoveryStatus === 'failed'),
        );

        const sanitized = sanitizeErrorMessage(params.errorMessage);
        const attempted = mergeStringListUnique(
          params.attemptedModels,
          params.modelUsed ? [params.modelUsed] : [],
        );
        const hasPending = params.status === 'retrying' || params.status === 'failed';
        const addedPrimary = params.primaryAttemptsCount ?? Math.max(0, params.retryCount);
        const addedFallback = params.fallbackAttemptsCount ?? 0;
        const addedTotal = addedPrimary + addedFallback;

        if (existingIdx >= 0) {
          const prev = alerts[existingIdx];
          const nextPrimary = (prev.primaryAttempts ?? 0) + addedPrimary;
          const nextFallback = (prev.fallbackAttempts ?? 0) + addedFallback;
          const nextRetryCount = prev.retryCount + Math.max(0, params.retryCount);
          const nextTotal = Math.max(
            (prev.totalAttempts ?? prev.retryCount) + Math.max(1, addedTotal || params.retryCount),
            nextPrimary + nextFallback,
            nextRetryCount,
          );
          const updated: GeminiErrorAlertRecord = {
            ...prev,
            errorCode: params.errorCode ?? prev.errorCode,
            errorType: params.errorType,
            errorMessage: sanitized || prev.errorMessage,
            modelUsed: params.modelUsed || prev.modelUsed,
            primaryModel: params.primaryModel || prev.primaryModel,
            fallbackModel: params.fallbackModel ?? prev.fallbackModel,
            attemptedModels: mergeStringListUnique(prev.attemptedModels, attempted),
            retryCount: nextRetryCount,
            totalAttempts: nextTotal,
            primaryAttempts: nextPrimary,
            fallbackAttempts: nextFallback,
            recoveryCycles: params.recoveryCycles ?? (prev.recoveryCycles ?? 0) + 1,
            maxRecoveryCycles: params.maxRecoveryCycles ?? prev.maxRecoveryCycles ?? policy.maxRecoveryCycles,
            maxAttemptsPerModel: params.maxAttemptsPerModel ?? prev.maxAttemptsPerModel ?? policy.maxAttemptsPerModel,
            deliveryAttempts:
              params.deliveryAttempts ??
              ((prev.deliveryAttempts ?? 0) + (params.status === 'recovered' ? 1 : 0)),
            maxBackgroundRetries: params.maxRecoveryCycles ?? prev.maxBackgroundRetries,
            hasPendingMessage: hasPending,
            recoveryStatus: params.status,
            messageState: deriveMessageDeliveryState({
              recoveryStatus: params.status,
              hasPendingMessage: hasPending,
            }),
            nextRetryAt: params.nextRetryAt ?? null,
            recoveredAt: params.status === 'recovered' ? nowIso : prev.recoveredAt,
            updatedAt: nowIso,
          };
          alerts[existingIdx] = updated;
          await saveAlerts(alerts);
          return updated;
        }

        const retries = Math.max(1, addedTotal || params.retryCount);
        const created: GeminiErrorAlertRecord = {
          id: `gerr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          conversationId: params.conversationId,
          customerId: params.customerId,
          customerLabel: params.customerLabel,
          isSimulator: params.isSimulator,
          source: params.isSimulator ? 'simulator' : 'scheduler',
          taskType: params.taskType,
          errorCode: params.errorCode ?? null,
          errorType: params.errorType,
          errorMessage: sanitized,
          modelUsed: params.modelUsed,
          primaryModel: params.primaryModel,
          fallbackModel: params.fallbackModel,
          attemptedModels: attempted,
          retryCount: retries,
          totalAttempts: retries,
          primaryAttempts: addedPrimary || retries,
          fallbackAttempts: addedFallback,
          recoveryCycles: params.recoveryCycles ?? (params.status === 'recovered' ? 0 : 1),
          maxRecoveryCycles: params.maxRecoveryCycles ?? policy.maxRecoveryCycles,
          maxAttemptsPerModel: params.maxAttemptsPerModel ?? policy.maxAttemptsPerModel,
          deliveryAttempts: params.deliveryAttempts ?? (params.status === 'recovered' ? 1 : 0),
          hasPendingMessage: hasPending,
          maxBackgroundRetries: params.maxRecoveryCycles ?? policy.maxRecoveryCycles,
          recoveryStatus: params.status,
          messageState: deriveMessageDeliveryState({
            recoveryStatus: params.status,
            hasPendingMessage: hasPending,
          }),
          nextRetryAt: params.nextRetryAt ?? null,
          pendingMessagePreview: `Tarea programada: ${params.taskType}`,
          createdAt: nowIso,
          updatedAt: nowIso,
          recoveredAt: params.status === 'recovered' ? nowIso : null,
        };
        alerts.unshift(created);
        await saveAlerts(alerts);
        return created;
      });
    },

    resolveAlertById(alertId: string, resolution: 'resolved' | 'recovered' = 'resolved') {
      return serialize(async () => {
        const nowIso = new Date().toISOString();
        const alerts = await loadAlerts();
        const jobs = await loadJobs();
        const idx = alerts.findIndex((a) => a.id === alertId);
        if (idx < 0) return null;
        const updated: GeminiErrorAlertRecord = {
          ...alerts[idx],
          recoveryStatus: resolution,
          messageState: deriveMessageDeliveryState({
            recoveryStatus: resolution,
            hasPendingMessage: false,
          }),
          hasPendingMessage: false,
          isStalled: false,
          stalledReason: null,
          nextRetryAt: null,
          resolvedAt: nowIso,
          updatedAt: nowIso,
        };
        alerts[idx] = updated;

        let jobsChanged = false;
        for (let i = 0; i < jobs.length; i++) {
          if (jobs[i].alertId === alertId && (jobs[i].status === 'pending' || jobs[i].status === 'processing' || jobs[i].status === 'failed')) {
            jobs[i] = {
              ...jobs[i],
              status: 'cancelled',
              processingStartedAt: null,
              processingInstanceId: null,
              isStalled: false,
              stalledReason: null,
              updatedAt: nowIso,
            };
            jobsChanged = true;
          }
        }

        await saveAlerts(alerts);
        if (jobsChanged) await saveJobs(jobs);
        return updated;
      });
    },

    getAlertById(alertId: string) {
      return serialize(async () => {
        const alerts = await loadAlerts();
        return alerts.find((a) => a.id === alertId) || null;
      });
    },

    getConversationRecoveryState(conversationId: string) {
      return serialize(async () => {
        const [jobs, alerts] = await Promise.all([loadJobs(), loadAlerts()]);
        const convJobs = jobs
          .filter((j) => j.conversationId === conversationId)
          .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
        const activeJob =
          convJobs.find((j) => j.status === 'pending' || j.status === 'processing') ||
          convJobs.find((j) => j.status === 'failed') ||
          convJobs[0] ||
          null;

        const convAlerts = alerts
          .filter((a) => a.conversationId === conversationId && (!a.taskType || a.taskType === 'normal'))
          .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
        const activeAlert =
          convAlerts.find(
            (a) =>
              a.recoveryStatus === 'pending' ||
              a.recoveryStatus === 'retrying' ||
              a.recoveryStatus === 'failed',
          ) ||
          convAlerts[0] ||
          null;

        return { job: activeJob, alert: activeAlert };
      });
    },
  };
}

export const defaultRecoveryStore = createRecoveryStore();
