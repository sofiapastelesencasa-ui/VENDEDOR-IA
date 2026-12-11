import type {
  CustomerMemoryRecord,
  MessageDirection,
  MessageSenderRole,
} from '../../shared/types.ts';
import { detectPurchaseReport } from './customerMemory.ts';

export const CUSTOMER_DECLARED_ACCESS_NOTIFICATION_MESSAGE = [
  '¡Felicidades por tu inscripción! 🎉😊',
  '',
  '¡Qué alegría que formes parte de este curso!',
  '',
  'Tu acceso llegará al correo electrónico que registraste al momento de realizar tu inscripción en Hotmart.',
  '',
  'Te recomiendo revisar tu bandeja de entrada y también la carpeta de spam o correo no deseado.',
  '',
  '¡Prepárate para comenzar esta nueva experiencia! ❤️',
].join('\n');

const NEGATIVE_OR_FAILED_PAYMENT_RX =
  /\b(?:todav[ií]a\s+no|a[uú]n\s+no|no\s+(?:he|pude|me\s+dej[oó]|se\s+pudo)|intent[eé]|me\s+dio\s+error|sali[oó]\s+error|error\s+al\s+pagar|fall[oó]|rechaz(?:ado|ada|[oó])|no\s+se\s+proces[oó]|c[oó]mo\s+(?:se\s+)?paga|c[oó]mo\s+pagar|puedo\s+pagar|si\s+pago|antes\s+de\s+pagar|cuando\s+pague|quiero\s+(?:pagar|inscribirme|comprar)|voy\s+a\s+(?:pagar|inscribirme|comprar))\b/i;

const ASSISTANT_ASKED_COMPLETION_RX =
  /¿[^?]*(?:ya\s+(?:realizaste|completaste|hiciste|terminaste)|pudiste\s+(?:realizar|completar|hacer|terminar)|lograste\s+(?:realizar|completar|inscribirte))[^?]*(?:compra|pago|inscripci[oó]n)[^?]*\?/i;

const SHORT_AFFIRMATIVE_RX =
  /^\s*(?:s[ií]+|sip|claro|listo|ya|s[ií]+\s*(?:,\s*)?(?:ya|claro|listo)|ya\s+(?:qued[oó]|est[aá]|lo\s+hice|la\s+hice|la\s+complet[eé]))[!.,\s😊🎉❤️👍✅]*$/i;

export function isExplicitCustomerPurchaseConfirmation(params: {
  latestCustomerMessages: string[];
  history?: Array<{
    direction: MessageDirection;
    sender: MessageSenderRole;
    body: string;
    status?: string;
  }>;
}): boolean {
  const joined = params.latestCustomerMessages.join(' ').trim();
  if (!joined) return false;
  if (NEGATIVE_OR_FAILED_PAYMENT_RX.test(joined)) {
    return false;
  }
  if (detectPurchaseReport(params.latestCustomerMessages)) {
    return true;
  }

  const lastAssistantMsg = [...(params.history || [])]
    .reverse()
    .find(
      (m) =>
        m.direction === 'saliente' &&
        m.sender !== 'cliente' &&
        m.status !== 'fallback_wait_notice' &&
        !m.status?.startsWith('image:'),
    );

  if (
    lastAssistantMsg &&
    ASSISTANT_ASKED_COMPLETION_RX.test(lastAssistantMsg.body || '') &&
    SHORT_AFFIRMATIVE_RX.test(joined.replace(/\p{Extended_Pictographic}/gu, '').trim())
  ) {
    return true;
  }

  return false;
}

export function hasAlreadySentAccessNotification(params: {
  productId?: string | null;
  customerMemory?: CustomerMemoryRecord | null;
  history?: Array<{
    direction: MessageDirection;
    sender: MessageSenderRole;
    body: string;
    status?: string;
    createdAt?: string;
  }>;
}): boolean {
  const mem = params.customerMemory;
  const pid = params.productId || null;

  if (pid && mem?.productStates?.[pid]?.accessNotificationSent) {
    return true;
  }
  if (
    mem?.accessNotificationSent &&
    (!pid || !mem.interestedProductId || mem.interestedProductId === pid)
  ) {
    return true;
  }

  const switchMs = mem?.productSwitchAtIso ? Date.parse(mem.productSwitchAtIso) : NaN;
  const scopedHistory = (params.history || []).filter((m) => {
    if (m.direction !== 'saliente') return false;
    if (Number.isFinite(switchMs)) {
      if (!m.createdAt) return false;
      return Date.parse(m.createdAt) >= switchMs;
    }
    return true;
  });

  if (pid && mem?.interestedProductId && mem.interestedProductId !== pid) {
    return Boolean(mem.productStates?.[pid]?.accessNotificationSent);
  }

  return scopedHistory.some(
    (m) =>
      m.status === 'purchase_access_notification' ||
      (/¡felicidades\s+por\s+tu\s+inscripci[oó]n!/i.test(m.body || '') &&
        /bandeja\s+de\s+entrada/i.test(m.body || '')),
  );
}
