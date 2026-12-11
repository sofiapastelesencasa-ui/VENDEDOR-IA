import type {
  AISalesTurnResult,
  BootstrapResponse,
  CommercialStatus,
  ConversationRecord,
  IntegrationsStatusResponse,
  MediaPurpose,
  MessageRecord,
  PlatformSettings,
  PriceFlowSetting,
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
  SimulatorStatusResponse,
} from '../../shared/types.ts';
import { auth } from './firebase.ts';

export class ApiRequestError extends Error {
  public readonly status: number;
  public readonly pendingConfig: boolean;
  public readonly missingSecret?: string;

  constructor(
    message: string,
    status: number,
    pendingConfig = false,
    missingSecret?: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.pendingConfig = pendingConfig;
    this.missingSecret = missingSecret;
  }
}

const DEFAULT_API_TIMEOUT_MS = 115_000;

async function apiFetch<T>(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: externalSignal, ...fetchOptions } = options;
  const user = auth.currentUser;
  const token = user ? await user.getIdToken() : null;

  const headers: Record<string, string> = {
    ...(fetchOptions.headers as Record<string, string> | undefined),
  };

  if (fetchOptions.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  let res: Response;
  try {
    res = await fetch(path, { ...fetchOptions, headers, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new ApiRequestError(
        'La solicitud tardó demasiado y fue cancelada para evitar bloqueos. Puedes reintentar.',
        504,
      );
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new ApiRequestError(
      `El servidor devolvió una respuesta no JSON (HTTP ${res.status}). Verifica que el servidor Node.js esté activo.`,
      res.status || 502,
    );
  }

  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ApiRequestError(
      `No se pudo interpretar la respuesta JSON del servidor (HTTP ${res.status}).`,
      res.status || 502,
    );
  }

  if (!res.ok) {
    throw new ApiRequestError(
      String(data.error || `Error HTTP ${res.status}`),
      res.status,
      Boolean(data.pendingConfig),
      typeof data.missingSecret === 'string' ? data.missingSecret : undefined,
    );
  }

  return data as T;
}

export function verifyAdminSession() {
  return apiFetch<{ authorized: boolean; email: string; name: string }>('/api/auth/session');
}

export function fetchBootstrapData() {
  return apiFetch<BootstrapResponse>('/api/bootstrap');
}

export function fetchIntegrationsStatus() {
  return apiFetch<IntegrationsStatusResponse>('/api/integrations/status');
}

export function createProduct(
  payload: Omit<ProductSheet, 'id' | 'createdAt' | 'updatedAt'>,
) {
  return apiFetch<ProductSheet>('/api/products', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateProduct(
  id: string,
  payload: Omit<ProductSheet, 'id' | 'createdAt' | 'updatedAt'>,
) {
  return apiFetch<ProductSheet>(`/api/products/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function activateProduct(id: string, options?: { exclusive?: boolean }) {
  return apiFetch<{ ok: boolean }>(`/api/products/${encodeURIComponent(id)}/activate`, {
    method: 'POST',
    body: JSON.stringify({ exclusive: Boolean(options?.exclusive) }),
  });
}

export function saveProductPrice(
  productId: string,
  payload: {
    id?: string;
    countryCode: string;
    countryName: string;
    currency: string;
    amount: number | null;
    displayText: string;
    verifiedAt?: string;
  },
) {
  return apiFetch<ProductPriceRecord>(`/api/products/${encodeURIComponent(productId)}/prices`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateProductPrice(
  productId: string,
  priceId: string,
  payload: {
    countryCode: string;
    countryName: string;
    currency: string;
    amount: number | null;
    displayText: string;
    verifiedAt?: string;
  },
) {
  return apiFetch<ProductPriceRecord>(
    `/api/products/${encodeURIComponent(productId)}/prices/${encodeURIComponent(priceId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export function deleteProductPrice(productId: string, priceId: string, countryCode?: string) {
  const qs = countryCode ? `?countryCode=${encodeURIComponent(countryCode)}` : '';
  return apiFetch<{ ok: boolean }>(
    `/api/products/${encodeURIComponent(productId)}/prices/${encodeURIComponent(priceId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

export function uploadProductMedia(
  productId: string,
  payload: {
    fileName: string;
    mimeType: string;
    base64Data: string;
    purpose: MediaPurpose;
    title: string;
    caption: string;
    whenToSend: string;
    isActive: boolean;
  },
) {
  return apiFetch<ProductMediaRecord>(`/api/products/${encodeURIComponent(productId)}/media`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateProductMedia(
  mediaId: string,
  payload: {
    purpose?: MediaPurpose;
    title?: string;
    caption?: string;
    whenToSend?: string;
    isActive?: boolean;
    sortOrder?: number;
  },
) {
  return apiFetch<ProductMediaRecord>(`/api/media/${encodeURIComponent(mediaId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function reorderProductMedia(productId: string, orderedIds: string[]) {
  return apiFetch<{ media: ProductMediaRecord[] }>(
    `/api/products/${encodeURIComponent(productId)}/media/reorder`,
    {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    },
  );
}

export function deleteProductMedia(mediaId: string) {
  return apiFetch<{ ok: boolean }>(`/api/media/${encodeURIComponent(mediaId)}`, {
    method: 'DELETE',
  });
}

export function toggleConversationAI(conversationId: string, aiActive: boolean) {
  return apiFetch<ConversationRecord>(
    `/api/conversations/${encodeURIComponent(conversationId)}/ai`,
    {
      method: 'PATCH',
      body: JSON.stringify({ aiActive }),
    },
  );
}

export function updateConversationStatus(
  conversationId: string,
  payload: { commercialStatus?: CommercialStatus; needsHuman?: boolean },
) {
  return apiFetch<ConversationRecord>(
    `/api/conversations/${encodeURIComponent(conversationId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export function sendManualWhatsAppMessage(conversationId: string, text: string) {
  return apiFetch<{ sent: boolean; message: MessageRecord }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/manual`,
    {
      method: 'POST',
      body: JSON.stringify({ text }),
    },
  );
}

export function cancelConversationFollowups(conversationId: string) {
  return apiFetch<{ ok: boolean; cancelled: number }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/followups/cancel`,
    {
      method: 'POST',
    },
  );
}

export function closeConversationTemporarily(conversationId: string) {
  return apiFetch<ConversationRecord>(
    `/api/conversations/${encodeURIComponent(conversationId)}/close`,
    {
      method: 'POST',
    },
  );
}

export function reactivateConversation(conversationId: string) {
  return apiFetch<ConversationRecord | null>(
    `/api/conversations/${encodeURIComponent(conversationId)}/reactivate`,
    {
      method: 'POST',
    },
  );
}

export function setConversationProduct(
  conversationId: string,
  productId: string,
  productConfirmed = true,
) {
  return apiFetch<{ conversation: ConversationRecord | null }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/product`,
    {
      method: 'POST',
      body: JSON.stringify({ productId, productConfirmed }),
    },
  );
}

export function retryConversationAI(conversationId: string) {
  return apiFetch<{
    ok: boolean;
    alreadyAnswered: boolean;
    aiResult: AISalesTurnResult | null;
    savedReply: MessageRecord | null;
  }>(`/api/conversations/${encodeURIComponent(conversationId)}/retry-ai`, {
    method: 'POST',
  });
}

export function updateSettings(patch: {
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
}) {
  return apiFetch<PlatformSettings>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function resetSimulator() {
  return apiFetch<{ conversation: ConversationRecord }>('/api/simulator/reset', {
    method: 'POST',
  });
}

export function setSimulatorCountry(country: string) {
  return apiFetch<{ conversation: ConversationRecord }>('/api/simulator/country', {
    method: 'PATCH',
    body: JSON.stringify({ country }),
  });
}

export function sendSimulatorMessage(
  text: string,
  clientRequestId?: string,
  signal?: AbortSignal,
  image?: {
    imageBase64: string;
    imageMimeType: string;
    fileName?: string;
  },
) {
  return apiFetch<{
    aiResult: AISalesTurnResult | null;
    conversationId: string;
    savedReply: MessageRecord | null;
    alreadyAnswered?: boolean;
    recoveryQueued?: boolean;
    failedInboundMessageId?: string;
  }>('/api/simulator/message', {
    method: 'POST',
    body: JSON.stringify({
      text,
      clientRequestId,
      ...(image
        ? {
            imageBase64: image.imageBase64,
            imageMimeType: image.imageMimeType,
            fileName: image.fileName,
          }
        : {}),
    }),
    signal,
  });
}

export function fetchSimulatorStatus(inboundMessageId?: string, signal?: AbortSignal) {
  const qs = inboundMessageId
    ? `?inboundMessageId=${encodeURIComponent(inboundMessageId)}`
    : '';
  return apiFetch<SimulatorStatusResponse>(`/api/simulator/status${qs}`, {
    signal,
  });
}

export function retrySimulatorResponse(
  payload?: {
    messageId?: string;
    clientRequestId?: string;
  },
  signal?: AbortSignal,
) {
  return apiFetch<{
    aiResult: AISalesTurnResult | null;
    conversationId: string;
    savedReply: MessageRecord | null;
    alreadyAnswered?: boolean;
    recoveryQueued?: boolean;
    failedInboundMessageId?: string;
  }>('/api/simulator/retry', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
    signal,
  });
}

export function advanceSimulatorTime(target: 'intro_info' | 'followup' = 'intro_info') {
  return apiFetch<{
    executed: boolean;
    reason: string;
    taskType?: 'intro_info' | 'followup_1' | 'followup_2' | 'followup_3' | 'followup_4' | null;
    aiResult: AISalesTurnResult | null;
    savedReply: MessageRecord | null;
  }>('/api/simulator/advance-time', {
    method: 'POST',
    body: JSON.stringify({ target }),
  });
}

export function retryRecoveryAlert(alertId: string) {
  return apiFetch<{
    ok: boolean;
    alreadyAnswered?: boolean;
    exhausted?: boolean;
    reason: string;
  }>(`/api/recovery/${encodeURIComponent(alertId)}/retry`, {
    method: 'POST',
  });
}

export function resolveRecoveryAlert(alertId: string) {
  return apiFetch<{ ok: boolean }>(
    `/api/recovery/${encodeURIComponent(alertId)}/resolve`,
    {
      method: 'POST',
    },
  );
}
