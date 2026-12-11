import type { GoogleGenAI } from '@google/genai';
import { sanitizeErrorMessage, withCallTimeout } from './geminiRecovery.ts';

export const DEPRECATED_GEMINI_MODELS = new Set<string>([
  'gemini-1.0-pro',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

export const PAID_ONLY_GEMINI_MODELS = new Set<string>([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
]);

export const EXCLUSIVE_GEMINI_MODEL = 'gemini-3.1-flash-lite';

export const VERIFIED_DEFAULT_MODEL_PRIORITY = [
  EXCLUSIVE_GEMINI_MODEL,
] as const;

const NON_CHAT_MODEL_PATTERN =
  /(?:-(?:image|tts|music|live|transcribe|embedding|veo|lyria|decision|omni)\b|imagen-|veo-|lyria-|embedding|gemma-)/i;

const MODEL_LIST_CACHE_TTL_MS = 5 * 60_000;
const MODEL_LIST_TIMEOUT_MS = 4_000;

export interface VerifiedModelEntry {
  name: string;
  supportedActions: string[];
}

export interface ModelListVerificationResult {
  apiCheckOk: boolean;
  verifiedAvailable: string[];
  modelDetails: VerifiedModelEntry[];
  apiCheckError?: string;
}

export interface ResolvedModelChain {
  candidates: string[];
  primaryModel: string;
  configuredFallback: string;
  apiCheckOk: boolean;
  verifiedAvailable: string[];
  skippedModels: Array<{ model: string; reason: string }>;
}

let cachedListResult: {
  expiresAt: number;
  result: ModelListVerificationResult;
} | null = null;

export function clearGeminiModelVerificationCache(): void {
  cachedListResult = null;
}

export function normalizeGeminiModelName(name: string | undefined | null): string {
  const raw = (name || '').trim();
  if (!raw) return '';
  return raw.replace(/^models\//i, '').trim();
}

export function isModelCompatibleForSalesChat(
  modelName: string | undefined | null,
  options?: {
    allowPaidIfConfigured?: boolean;
    supportedActions?: string[];
  },
): { compatible: boolean; reason?: string } {
  const clean = normalizeGeminiModelName(modelName).toLowerCase();
  if (!clean) {
    return { compatible: false, reason: 'Nombre de modelo vacío.' };
  }
  if (!clean.startsWith('gemini-')) {
    return { compatible: false, reason: 'El modelo no pertenece a la familia Gemini.' };
  }
  if (
    DEPRECATED_GEMINI_MODELS.has(clean) ||
    clean.startsWith('gemini-1.') ||
    clean.startsWith('gemini-2.0-')
  ) {
    return { compatible: false, reason: `Modelo deprecado o retirado (${clean}).` };
  }
  if (NON_CHAT_MODEL_PATTERN.test(clean)) {
    return { compatible: false, reason: `Modelo no compatible con generación de texto/chat (${clean}).` };
  }
  if (!options?.allowPaidIfConfigured && PAID_ONLY_GEMINI_MODELS.has(clean)) {
    return { compatible: false, reason: `Modelo restringido a nivel de pago no configurado (${clean}).` };
  }
  if (Array.isArray(options?.supportedActions) && options.supportedActions.length > 0) {
    const supportsGenerateContent = options.supportedActions.some(
      (act) => act.toLowerCase() === 'generatecontent',
    );
    if (!supportsGenerateContent) {
      return { compatible: false, reason: `El modelo ${clean} no soporta generateContent.` };
    }
  }
  return { compatible: true };
}

export async function verifyAvailableGeminiModels(
  ai: Pick<GoogleGenAI, 'models'> | null | undefined,
  options?: {
    skipCache?: boolean;
    timeoutMs?: number;
  },
): Promise<ModelListVerificationResult> {
  if (!ai || !ai.models || typeof (ai.models as { list?: unknown }).list !== 'function') {
    return {
      apiCheckOk: false,
      verifiedAvailable: [],
      modelDetails: [],
    };
  }

  const now = Date.now();
  if (!options?.skipCache && cachedListResult && cachedListResult.expiresAt > now) {
    return cachedListResult.result;
  }

  try {
    const listFn = (ai.models as unknown as {
      list: (params?: { config?: { pageSize?: number } }) => Promise<unknown>;
    }).list.bind(ai.models);

    const pagerOrRes = await withCallTimeout(
      listFn({ config: { pageSize: 100 } }),
      options?.timeoutMs ?? MODEL_LIST_TIMEOUT_MS,
    );

    const rawItems: Array<{ name?: string; supportedActions?: string[] }> = [];
    const maxCollect = 100;

    if (pagerOrRes && typeof pagerOrRes === 'object') {
      const asAny = pagerOrRes as Record<string, unknown>;
      if (Array.isArray(asAny.models)) {
        for (const item of asAny.models) {
          if (item && typeof item === 'object') {
            rawItems.push(item as { name?: string; supportedActions?: string[] });
          }
          if (rawItems.length >= maxCollect) break;
        }
      } else if (Array.isArray(asAny.page)) {
        for (const item of asAny.page) {
          if (item && typeof item === 'object') {
            rawItems.push(item as { name?: string; supportedActions?: string[] });
          }
          if (rawItems.length >= maxCollect) break;
        }
      } else if (Symbol.asyncIterator in asAny) {
        const iterable = pagerOrRes as AsyncIterable<{ name?: string; supportedActions?: string[] }>;
        for await (const item of iterable) {
          if (item && typeof item === 'object') {
            rawItems.push(item);
          }
          if (rawItems.length >= maxCollect) break;
        }
      }
    }

    const seen = new Set<string>();
    const modelDetails: VerifiedModelEntry[] = [];
    const verifiedAvailable: string[] = [];

    for (const item of rawItems) {
      const cleanName = normalizeGeminiModelName(item.name);
      if (!cleanName || seen.has(cleanName)) continue;
      seen.add(cleanName);
      const supportedActions = Array.isArray(item.supportedActions)
        ? item.supportedActions.filter((s): s is string => typeof s === 'string')
        : [];
      const compat = isModelCompatibleForSalesChat(cleanName, {
        allowPaidIfConfigured: true,
        supportedActions,
      });
      if (compat.compatible) {
        modelDetails.push({ name: cleanName, supportedActions });
        verifiedAvailable.push(cleanName);
      }
    }

    const result: ModelListVerificationResult = {
      apiCheckOk: true,
      verifiedAvailable,
      modelDetails,
    };

    if (!options?.skipCache) {
      cachedListResult = {
        expiresAt: now + MODEL_LIST_CACHE_TTL_MS,
        result,
      };
    }

    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      apiCheckOk: false,
      verifiedAvailable: [],
      modelDetails: [],
      apiCheckError: sanitizeErrorMessage(msg),
    };
  }
}

export async function resolveModelCandidateChain(params: {
  ai?: Pick<GoogleGenAI, 'models'> | null;
  primaryModel?: string;
  fallbackModel?: string;
  envFallbackModels?: string;
  skipModelListCache?: boolean;
  timeoutMs?: number;
}): Promise<ResolvedModelChain> {
  const requestedPrimary = normalizeGeminiModelName(params.primaryModel);
  const requestedFallback = normalizeGeminiModelName(params.fallbackModel);
  const envRaw =
    typeof params.envFallbackModels === 'string'
      ? params.envFallbackModels
      : process.env.GEMINI_FALLBACK_MODELS || '';
  const envFallbacks = envRaw
    .split(',')
    .map((m) => normalizeGeminiModelName(m))
    .filter(Boolean);

  const skippedModels: Array<{ model: string; reason: string }> = [];
  if (requestedPrimary && requestedPrimary.toLowerCase() !== EXCLUSIVE_GEMINI_MODEL) {
    skippedModels.push({
      model: requestedPrimary,
      reason: `Modelo ignorado por política de modelo único: solo se utiliza ${EXCLUSIVE_GEMINI_MODEL}.`,
    });
  }
  if (requestedFallback) {
    skippedModels.push({
      model: requestedFallback,
      reason: `Modelo alternativo deshabilitado: solo se utiliza ${EXCLUSIVE_GEMINI_MODEL} sin cambios automáticos.`,
    });
  }
  for (const envModel of envFallbacks) {
    skippedModels.push({
      model: envModel,
      reason: `Modelo alternativo de entorno deshabilitado: solo se utiliza ${EXCLUSIVE_GEMINI_MODEL}.`,
    });
  }

  const verification = await verifyAvailableGeminiModels(params.ai, {
    skipCache: params.skipModelListCache,
    timeoutMs: params.timeoutMs,
  });

  const verifiedMap = new Map<string, VerifiedModelEntry>();
  for (const entry of verification.modelDetails) {
    verifiedMap.set(entry.name.toLowerCase(), entry);
  }

  const candidates: string[] = [];
  const exclusiveEntry = verifiedMap.get(EXCLUSIVE_GEMINI_MODEL);

  if (verification.apiCheckOk) {
    if (exclusiveEntry) {
      candidates.push(exclusiveEntry.name);
    } else {
      skippedModels.push({
        model: EXCLUSIVE_GEMINI_MODEL,
        reason: `El modelo ${EXCLUSIVE_GEMINI_MODEL} no figura disponible o habilitado en la API de Gemini para este entorno (no se sustituye automáticamente por otro modelo).`,
      });
    }
  } else {
    candidates.push(EXCLUSIVE_GEMINI_MODEL);
  }

  return {
    candidates,
    primaryModel: EXCLUSIVE_GEMINI_MODEL,
    configuredFallback: '',
    apiCheckOk: verification.apiCheckOk,
    verifiedAvailable: verification.verifiedAvailable,
    skippedModels,
  };
}

export interface GeminiAvailabilityProbeResult {
  available: boolean;
  checkedAt: string;
  verifiedModels: string[];
  error?: string;
}

export async function probeGeminiAvailability(
  ai: Pick<GoogleGenAI, 'models'> | null | undefined,
  options?: {
    preferredModels?: string[];
    skipCache?: boolean;
    timeoutMs?: number;
  },
): Promise<GeminiAvailabilityProbeResult> {
  const checkedAt = new Date().toISOString();
  if (!ai) {
    return {
      available: false,
      checkedAt,
      verifiedModels: [],
      error: 'Cliente Gemini no configurado.',
    };
  }

  const verification = await verifyAvailableGeminiModels(ai, {
    skipCache: options?.skipCache ?? true,
    timeoutMs: options?.timeoutMs ?? MODEL_LIST_TIMEOUT_MS,
  });

  if (!verification.apiCheckOk) {
    return {
      available: false,
      checkedAt,
      verifiedModels: [],
      error: verification.apiCheckError || 'API de Gemini no disponible.',
    };
  }

  const preferredRaw = (options?.preferredModels || [])
    .map((m) => normalizeGeminiModelName(m).toLowerCase())
    .filter((m) => m === EXCLUSIVE_GEMINI_MODEL);
  const preferred = preferredRaw.length > 0 ? preferredRaw : [EXCLUSIVE_GEMINI_MODEL];
  const availableLower = new Set(verification.verifiedAvailable.map((m) => m.toLowerCase()));
  const hasPreferred = preferred.some((p) => availableLower.has(p));

  return {
    available: hasPreferred && verification.verifiedAvailable.length > 0,
    checkedAt,
    verifiedModels: verification.verifiedAvailable,
    ...(!hasPreferred
      ? {
          error: `El modelo exclusivo ${EXCLUSIVE_GEMINI_MODEL} no está disponible actualmente en la API de Gemini.`,
        }
      : {}),
  };
}
