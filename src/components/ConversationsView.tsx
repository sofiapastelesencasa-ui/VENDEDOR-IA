import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Brain,
  CheckCircle2,
  Clock,
  ExternalLink,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  UserCheck,
  XCircle,
} from 'lucide-react';
import {
  BUYING_STAGE_LABELS,
  COMMERCIAL_STATUS_LABELS,
  COMMERCIAL_STATUS_LIST,
  CONSULTATIVE_SALES_STAGE_LABELS,
  CONVERSATION_LIFECYCLE_LABELS,
  CONVERSATION_LIFECYCLE_LIST,
  FOLLOWUP_TRACKING_LABELS,
  INBOUND_IMAGE_CATEGORY_LABELS,
  MEDIA_PURPOSE_LABELS,
  PRIOR_EXPERIENCE_LABELS,
  type CommercialStatus,
  type ConversationLifecycleState,
  type ConversationRecord,
  type CustomerRecord,
  type GeminiErrorAlertRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductMediaRecord,
  type ProductSheet,
  type ScheduledTaskRecord,
} from '../../shared/types.ts';
import { formatCountryLabel } from '../../shared/countries.ts';
import {
  ApiRequestError,
  cancelConversationFollowups,
  closeConversationTemporarily,
  reactivateConversation,
  retryConversationAI,
  sendManualWhatsAppMessage,
  toggleConversationAI,
  updateConversationStatus,
} from '../lib/apiClient.ts';

interface ConversationsViewProps {
  customers: CustomerRecord[];
  conversations: ConversationRecord[];
  messages: MessageRecord[];
  scheduledTasks: ScheduledTaskRecord[];
  productMedia: ProductMediaRecord[];
  products?: ProductSheet[];
  settings: PlatformSettings | null;
  geminiErrorAlerts?: GeminiErrorAlertRecord[];
  onRefresh: () => Promise<void>;
}

const LIFECYCLE_BADGE_CLASSES: Record<ConversationLifecycleState, string> = {
  activa: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  inactiva: 'bg-slate-100 border-slate-300 text-slate-700',
  en_seguimiento: 'bg-amber-50 border-amber-200 text-amber-800',
  compra_confirmada: 'bg-teal-50 border-teal-200 text-teal-900',
};

function resolveLifecycleState(conv: ConversationRecord): ConversationLifecycleState {
  if (conv.lifecycleState) return conv.lifecycleState;
  if (conv.commercialStatus === 'compra_confirmada') return 'compra_confirmada';
  if (conv.closedAt && !conv.reactivatedAt) return 'inactiva';
  if (conv.commercialStatus === 'seguimiento_pendiente') return 'en_seguimiento';
  return 'activa';
}

function resolveCtaFooterText(guarantee?: string | null): string | undefined {
  const clean = (guarantee || '').trim();
  if (!clean) return undefined;
  if (/7\s*d[ií]as/i.test(clean)) return 'Garantía de 7 días';
  return clean.slice(0, 60);
}

function formatDateTime(ts: unknown, timeZone?: string): string {
  if (!ts || typeof ts !== 'string') return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return date.toLocaleString('es-PE', {
      ...(timeZone ? { timeZone } : {}),
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleString('es-ES', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

export const ConversationsView: React.FC<ConversationsViewProps> = ({
  customers,
  conversations,
  messages,
  scheduledTasks,
  productMedia,
  products = [],
  settings,
  geminiErrorAlerts = [],
  onRefresh,
}) => {
  const latestAlertByConvId = useMemo(() => {
    const map = new Map<string, GeminiErrorAlertRecord>();
    for (const alert of geminiErrorAlerts) {
      if (!map.has(alert.conversationId)) {
        map.set(alert.conversationId, alert);
      }
    }
    return map;
  }, [geminiErrorAlerts]);

  const mediaById = useMemo(() => {
    const map = new Map<string, ProductMediaRecord>();
    for (const item of productMedia) {
      map.set(item.id, item);
    }
    return map;
  }, [productMedia]);
  const realConversations = useMemo(
    () =>
      conversations
        .filter((c) => !c.isSimulator)
        .sort((a, b) => Number(b.needsHuman) - Number(a.needsHuman)),
    [conversations],
  );

  const attentionCount = useMemo(
    () => realConversations.filter((c) => c.needsHuman).length,
    [realConversations],
  );

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<CommercialStatus | 'todos' | 'atencion_humana'>(
    'todos',
  );
  const [lifecycleFilter, setLifecycleFilter] = useState<ConversationLifecycleState | 'todos'>(
    'todos',
  );
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [manualText, setManualText] = useState('');
  const [sending, setSending] = useState(false);
  const [togglingAI, setTogglingAI] = useState(false);
  const [clearingAttention, setClearingAttention] = useState(false);
  const [cancellingFollowups, setCancellingFollowups] = useState(false);
  const [closingConv, setClosingConv] = useState(false);
  const [reactivatingConv, setReactivatingConv] = useState(false);
  const [retryingAI, setRetryingAI] = useState(false);
  const [lifecycleFeedback, setLifecycleFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [sendFeedback, setSendFeedback] = useState<{
    type: 'ok' | 'pending' | 'err';
    text: string;
  } | null>(null);

  const filteredConversations = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return realConversations.filter((conv) => {
      if (statusFilter === 'atencion_humana' && !conv.needsHuman) {
        return false;
      }
      if (
        statusFilter !== 'todos' &&
        statusFilter !== 'atencion_humana' &&
        conv.commercialStatus !== statusFilter
      ) {
        return false;
      }
      if (lifecycleFilter !== 'todos' && resolveLifecycleState(conv) !== lifecycleFilter) {
        return false;
      }
      if (!term) return true;
      return (
        conv.phone.toLowerCase().includes(term) ||
        (conv.customerName || '').toLowerCase().includes(term) ||
        (conv.lastMessagePreview || '').toLowerCase().includes(term)
      );
    });
  }, [realConversations, searchTerm, statusFilter, lifecycleFilter]);

  useEffect(() => {
    if (
      filteredConversations.length > 0 &&
      (!selectedConvId || !filteredConversations.some((c) => c.id === selectedConvId))
    ) {
      setSelectedConvId(filteredConversations[0].id);
    }
  }, [filteredConversations, selectedConvId]);

  const selectedConv =
    realConversations.find((c) => c.id === selectedConvId) || null;
  const selectedCustomer = selectedConv
    ? customers.find((cu) => cu.id === selectedConv.customerId) || null
    : null;

  const threadMessages = useMemo(() => {
    if (!selectedConv) return [];
    return messages
      .filter((m) => m.conversationId === selectedConv.id)
      .slice()
      .sort((a, b) => {
        const diff = Date.parse(a.createdAt || '') - Date.parse(b.createdAt || '');
        if (diff !== 0 && Number.isFinite(diff)) return diff;
        const aIsImg = a.status?.startsWith('image:') ? 1 : 0;
        const bIsImg = b.status?.startsWith('image:') ? 1 : 0;
        return aIsImg - bIsImg;
      });
  }, [messages, selectedConv]);

  const customerFollowupTasks = useMemo(() => {
    if (!selectedConv) return [];
    return scheduledTasks
      .filter(
        (t) =>
          t.customerId === selectedConv.customerId &&
          (t.taskType === 'followup_1' || t.taskType === 'followup_2'),
      )
      .sort((a, b) => new Date(b.runAt).getTime() - new Date(a.runAt).getTime())
      .slice(0, 6);
  }, [scheduledTasks, selectedConv]);

  const hasPendingFollowups = useMemo(
    () => customerFollowupTasks.some((t) => t.status === 'pending'),
    [customerFollowupTasks],
  );

  const hasUnansweredInbound = useMemo(() => {
    const substantive = threadMessages.filter((m) => m.status !== 'fallback_wait_notice');
    if (substantive.length === 0) return false;
    return substantive[substantive.length - 1]?.direction === 'entrante';
  }, [threadMessages]);

  const handleToggleAI = async () => {
    if (!selectedConv) return;
    setTogglingAI(true);
    try {
      await toggleConversationAI(selectedConv.id, !selectedConv.aiActive);
      await onRefresh();
    } finally {
      setTogglingAI(false);
    }
  };

  const handleStatusChange = async (newStatus: CommercialStatus) => {
    if (!selectedConv) return;
    await updateConversationStatus(selectedConv.id, { commercialStatus: newStatus });
    await onRefresh();
  };

  const handleResolveAttention = async () => {
    if (!selectedConv) return;
    setClearingAttention(true);
    try {
      await updateConversationStatus(selectedConv.id, {
        needsHuman: false,
      });
      await onRefresh();
    } finally {
      setClearingAttention(false);
    }
  };

  const handleCancelFollowups = async () => {
    if (!selectedConv) return;
    setCancellingFollowups(true);
    setSendFeedback(null);
    try {
      const res = await cancelConversationFollowups(selectedConv.id);
      await onRefresh();
      setSendFeedback({
        type: 'ok',
        text:
          res.cancelled > 0
            ? `Se cancelaron ${res.cancelled} seguimiento(s) pendiente(s).`
            : 'No había seguimientos pendientes para cancelar.',
      });
    } catch (err) {
      setSendFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error cancelando seguimientos.',
      });
    } finally {
      setCancellingFollowups(false);
    }
  };

  const handleCloseTemporarily = async () => {
    if (!selectedConv || closingConv) return;
    setClosingConv(true);
    setLifecycleFeedback(null);
    try {
      await closeConversationTemporarily(selectedConv.id);
      await onRefresh();
      setLifecycleFeedback({
        type: 'ok',
        text: 'Conversación cerrada temporalmente (estado: Inactiva). Todos los mensajes y la memoria del cliente se mantienen guardados en Supabase.',
      });
    } catch (err) {
      setLifecycleFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al cerrar temporalmente la conversación.',
      });
    } finally {
      setClosingConv(false);
    }
  };

  const handleReactivate = async () => {
    if (!selectedConv || reactivatingConv) return;
    setReactivatingConv(true);
    setLifecycleFeedback(null);
    try {
      await reactivateConversation(selectedConv.id);
      await onRefresh();
      setLifecycleFeedback({
        type: 'ok',
        text: 'Conversación reactivada (estado: Activa). Se conservó todo el historial de mensajes y la memoria del cliente.',
      });
    } catch (err) {
      setLifecycleFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al reactivar la conversación.',
      });
    } finally {
      setReactivatingConv(false);
    }
  };

  const handleRetryConversationAI = async () => {
    if (!selectedConv || retryingAI) return;
    setRetryingAI(true);
    setSendFeedback(null);
    try {
      const res = await retryConversationAI(selectedConv.id);
      await onRefresh();
      if (res.alreadyAnswered) {
        setSendFeedback({
          type: 'ok',
          text: 'Esta conversación ya tenía una respuesta registrada; no se reenvió nada duplicado.',
        });
      } else if (res.ok) {
        setSendFeedback({
          type: 'ok',
          text: 'Respuesta de IA generada y enviada correctamente por WhatsApp.',
        });
      } else if (res.aiResult?.aiUnavailable) {
        setSendFeedback({
          type: 'pending',
          text: `Gemini sigue con error temporal${res.aiResult.errorHttpStatus ? ` (HTTP ${res.aiResult.errorHttpStatus})` : ''}. La recuperación automática continúa en segundo plano o puedes responder manualmente.`,
        });
      } else {
        setSendFeedback({
          type: 'err',
          text: 'No se pudo completar la respuesta automática. Puedes intentarlo nuevamente o responder manual.',
        });
      }
    } catch (err) {
      setSendFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error reintentando la respuesta automática.',
      });
    } finally {
      setRetryingAI(false);
    }
  };

  const handleSendManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedConv || !manualText.trim()) return;

    setSending(true);
    setSendFeedback(null);
    const trimmed = manualText.trim();

    try {
      await sendManualWhatsAppMessage(selectedConv.id, trimmed);
      setManualText('');
      await onRefresh();
      setSendFeedback({
        type: 'ok',
        text: 'Mensaje enviado por WhatsApp y guardado en PostgreSQL.',
      });
    } catch (err) {
      if (err instanceof ApiRequestError && err.pendingConfig) {
        setSendFeedback({
          type: 'pending',
          text: err.message,
        });
      } else {
        setSendFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'Error enviando mensaje manual.',
        });
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Clientes de WhatsApp</h2>
            <span className="text-xs text-slate-500 tabular-nums">
              {realConversations.length}
            </span>
          </div>

          {attentionCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setStatusFilter((prev) =>
                  prev === 'atencion_humana' ? 'todos' : 'atencion_humana',
                )
              }
              className={`w-full px-3 py-2 rounded-lg border text-xs font-medium flex items-center justify-between gap-2 transition-colors ${
                statusFilter === 'atencion_humana'
                  ? 'bg-amber-100 border-amber-300 text-amber-950'
                  : 'bg-amber-50 border-amber-200 text-amber-900 hover:bg-amber-100/70'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                Requieren atención humana
              </span>
              <span className="font-mono tabular-nums">{attentionCount}</span>
            </button>
          )}

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar teléfono o nombre..."
              className="w-full pl-9 pr-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(
                e.target.value as CommercialStatus | 'todos' | 'atencion_humana',
              )
            }
            aria-label="Filtrar por estado comercial"
            className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
          >
            <option value="todos">Todos los estados comerciales</option>
            <option value="atencion_humana">Requiere atención humana</option>
            {COMMERCIAL_STATUS_LIST.map((st) => (
              <option key={st} value={st}>
                {COMMERCIAL_STATUS_LABELS[st]}
              </option>
            ))}
          </select>

          <select
            value={lifecycleFilter}
            onChange={(e) =>
              setLifecycleFilter(e.target.value as ConversationLifecycleState | 'todos')
            }
            aria-label="Filtrar por estado de ciclo de conversación"
            className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
          >
            <option value="todos">Todos los ciclos de conversación</option>
            {CONVERSATION_LIFECYCLE_LIST.map((lc) => (
              <option key={lc} value={lc}>
                {CONVERSATION_LIFECYCLE_LABELS[lc]}
              </option>
            ))}
          </select>
        </div>

        <div className="divide-y divide-slate-100 max-h-[560px] overflow-y-auto">
          {filteredConversations.length === 0 ? (
            <div className="p-6 text-center space-y-2">
              <p className="text-sm font-medium text-slate-700">
                Sin conversaciones reales todavía
              </p>
              <p className="text-xs text-slate-500 leading-relaxed">
                Cuando lleguen mensajes al webhook de WhatsApp aparecerán aquí aunque tengas el navegador cerrado al momento de recibirlos.
              </p>
            </div>
          ) : (
            filteredConversations.map((conv) => {
              const active = conv.id === selectedConvId;
              return (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => {
                    setSelectedConvId(conv.id);
                    setSendFeedback(null);
                    setLifecycleFeedback(null);
                  }}
                  className={`w-full text-left p-4 transition-colors ${
                    conv.needsHuman
                      ? active
                        ? 'bg-amber-50'
                        : 'bg-amber-50/40 hover:bg-amber-50/80'
                      : active
                        ? 'bg-slate-50'
                        : 'hover:bg-slate-50/70'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 truncate">
                      {conv.customerName || conv.phone}
                    </span>
                    <span className="text-xs font-mono text-slate-400 tabular-nums shrink-0">
                      {formatDateTime(conv.updatedAt)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="font-mono tabular-nums">{conv.phone}</span>
                    {conv.customerCity && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{conv.customerCity}</span>
                      </>
                    )}
                    {conv.customerCountry && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate font-medium text-slate-700">
                          {formatCountryLabel(conv.customerCountry)}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-700 font-medium">
                      {COMMERCIAL_STATUS_LABELS[conv.commercialStatus]}
                    </span>
                    {(() => {
                      const convProdName =
                        products.find((p) => p.id === conv.productId)?.name ||
                        conv.customerMemory?.interestedProductName;
                      if (!convProdName) return null;
                      return (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate max-w-[180px] text-indigo-700 font-medium">
                            {convProdName}
                          </span>
                        </>
                      );
                    })()}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                    {(() => {
                      const lc = resolveLifecycleState(conv);
                      return (
                        <span
                          className={`inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium rounded border ${LIFECYCLE_BADGE_CLASSES[lc]}`}
                        >
                          {CONVERSATION_LIFECYCLE_LABELS[lc]}
                        </span>
                      );
                    })()}
                    {conv.needsHuman && (
                      <span className="inline-flex items-center gap-1 text-amber-800 font-semibold">
                        <AlertTriangle className="w-3 h-3" />
                        Requiere atención humana
                      </span>
                    )}
                    {(() => {
                      const alert = latestAlertByConvId.get(conv.id);
                      if (
                        alert &&
                        (alert.recoveryStatus === 'pending' || alert.recoveryStatus === 'retrying')
                      ) {
                        return (
                          <span className="text-amber-700 font-medium">
                            Recuperando IA{alert.errorCode ? ` (${alert.errorCode})` : ''}
                            {alert.hasPendingMessage ? ' · Pendiente' : ''}
                            {alert.isStalled ? ' · Bloqueado' : ''}
                          </span>
                        );
                      }
                      if (alert && alert.recoveryStatus === 'failed') {
                        return (
                          <span className="text-rose-700 font-medium">
                            Error Gemini{alert.errorCode ? ` ${alert.errorCode}` : ''}
                            {alert.hasPendingMessage ? ' · Pendiente' : ''}
                          </span>
                        );
                      }
                      return null;
                    })()}
                    {conv.optOut ? (
                      <span className="text-rose-700 font-medium">Opt-out activo</span>
                    ) : conv.aiActive ? (
                      <span className="text-emerald-700">IA activa</span>
                    ) : (
                      <span className="text-amber-700">IA pausada</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl flex flex-col min-h-[600px]">
        {!selectedConv ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <UserCheck className="w-8 h-8 text-slate-300 mb-3" />
            <h3 className="text-sm font-semibold text-slate-900">
              Selecciona una conversación
            </h3>
            <p className="text-xs text-slate-500 mt-1 max-w-sm">
              Aquí verás el historial guardado en PostgreSQL, alertas de atención humana, control de IA y envío manual por WhatsApp.
            </p>
          </div>
        ) : (
          <>
            <div className="p-4 border-b border-slate-200 flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      {selectedConv.customerName || selectedConv.phone}
                    </h3>
                    {(() => {
                      const lc = resolveLifecycleState(selectedConv);
                      return (
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded border ${LIFECYCLE_BADGE_CLASSES[lc]}`}
                        >
                          {CONVERSATION_LIFECYCLE_LABELS[lc]}
                        </span>
                      );
                    })()}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                    <span className="font-mono">{selectedConv.phone}</span>
                    {selectedConv.customerCity && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{selectedConv.customerCity}</span>
                      </>
                    )}
                    {selectedConv.customerCountry && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-medium text-slate-700">
                          País: {formatCountryLabel(selectedConv.customerCountry)}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>
                      Primer contacto: {formatDateTime(selectedCustomer?.createdAt)}
                    </span>
                    {(() => {
                      const selectedProdName =
                        products.find((p) => p.id === selectedConv.productId)?.name ||
                        selectedConv.customerMemory?.interestedProductName;
                      if (!selectedProdName) return null;
                      return (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-indigo-700">
                            Producto: {selectedProdName}
                          </span>
                        </>
                      );
                    })()}
                    {selectedConv.optOut && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-rose-700 font-medium">
                          Cliente solicitó no recibir más mensajes
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={selectedConv.commercialStatus}
                    onChange={(e) => void handleStatusChange(e.target.value as CommercialStatus)}
                    aria-label="Estado comercial del cliente"
                    className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-800"
                  >
                    {COMMERCIAL_STATUS_LIST.map((st) => (
                      <option key={st} value={st}>
                        {COMMERCIAL_STATUS_LABELS[st]}
                      </option>
                    ))}
                  </select>

                  {resolveLifecycleState(selectedConv) === 'inactiva' ? (
                    <button
                      type="button"
                      disabled={reactivatingConv || selectedConv.optOut}
                      onClick={() => void handleReactivate()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors whitespace-nowrap disabled:opacity-50"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      {reactivatingConv ? 'Reactivando...' : 'Reactivar conversación'}
                    </button>
                  ) : (
                    resolveLifecycleState(selectedConv) !== 'compra_confirmada' && (
                      <button
                        type="button"
                        disabled={closingConv}
                        onClick={() => void handleCloseTemporarily()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100 transition-colors whitespace-nowrap disabled:opacity-50"
                      >
                        <Archive className="w-3.5 h-3.5" />
                        {closingConv ? 'Cerrando...' : 'Cerrar temporalmente'}
                      </button>
                    )
                  )}

                  <button
                    type="button"
                    disabled={togglingAI || selectedConv.optOut}
                    onClick={() => void handleToggleAI()}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap disabled:opacity-50 ${
                      selectedConv.aiActive
                        ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                        : 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                    }`}
                  >
                    {selectedConv.aiActive ? (
                      <>
                        <Pause className="w-3.5 h-3.5" />
                        Pausar IA
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        Reactivar IA
                      </>
                    )}
                  </button>
                </div>
              </div>

              {lifecycleFeedback && (
                <div
                  role="status"
                  className={`px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
                    lifecycleFeedback.type === 'ok'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-rose-50 border-rose-200 text-rose-900'
                  }`}
                >
                  <span>{lifecycleFeedback.text}</span>
                  <button
                    type="button"
                    onClick={() => setLifecycleFeedback(null)}
                    className="text-[11px] font-medium underline shrink-0"
                  >
                    Ocultar
                  </button>
                </div>
              )}

              {!lifecycleFeedback && resolveLifecycleState(selectedConv) === 'inactiva' && (
                <div className="px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-700 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <span>
                    Conversación en estado <strong>Inactiva</strong>. Todos los mensajes y la memoria del cliente se mantienen guardados; si el cliente vuelve a escribir se reactivará automáticamente.
                  </span>
                  <button
                    type="button"
                    disabled={reactivatingConv || selectedConv.optOut}
                    onClick={() => void handleReactivate()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border border-emerald-300 bg-white text-emerald-800 hover:bg-emerald-50 whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    <RefreshCw className="w-3 h-3" />
                    {reactivatingConv ? 'Reactivando...' : 'Reactivar conversación'}
                  </button>
                </div>
              )}
              {(() => {
                const selectedAlert = latestAlertByConvId.get(selectedConv.id);
                if (
                  !selectedAlert ||
                  (selectedAlert.recoveryStatus !== 'pending' &&
                    selectedAlert.recoveryStatus !== 'retrying' &&
                    selectedAlert.recoveryStatus !== 'failed' &&
                    !selectedAlert.isStalled)
                ) {
                  return null;
                }
                const attemptsCount =
                  typeof selectedAlert.totalAttempts === 'number' && selectedAlert.totalAttempts > 0
                    ? selectedAlert.totalAttempts
                    : Math.max(1, selectedAlert.retryCount);
                const primaryAtt =
                  typeof selectedAlert.primaryAttempts === 'number'
                    ? selectedAlert.primaryAttempts
                    : attemptsCount;
                const fallbackAtt =
                  typeof selectedAlert.fallbackAttempts === 'number'
                    ? selectedAlert.fallbackAttempts
                    : 0;
                const cyclesUsed = selectedAlert.recoveryCycles ?? 0;
                const cyclesMax =
                  selectedAlert.maxRecoveryCycles ?? selectedAlert.maxBackgroundRetries ?? 4;
                const hasPending =
                  typeof selectedAlert.hasPendingMessage === 'boolean'
                    ? selectedAlert.hasPendingMessage
                    : selectedAlert.recoveryStatus === 'pending' ||
                      selectedAlert.recoveryStatus === 'retrying' ||
                      selectedAlert.recoveryStatus === 'failed';
                const stateLabel =
                  selectedAlert.messageState === 'entregado'
                    ? 'Entregado'
                    : selectedAlert.messageState === 'resuelto'
                      ? 'Resuelto'
                      : selectedAlert.messageState === 'fallido_en_espera' ||
                          selectedAlert.recoveryStatus === 'failed'
                        ? 'Fallido en espera'
                        : selectedAlert.messageState === 'en_recuperacion' ||
                            selectedAlert.recoveryStatus === 'retrying'
                          ? 'En recuperación'
                          : 'Pendiente';
                const nextRetryText = selectedAlert.nextRetryAt
                  ? (() => {
                      const diffSec = Math.max(
                        0,
                        Math.ceil((Date.parse(selectedAlert.nextRetryAt) - Date.now()) / 1000),
                      );
                      return diffSec > 0 ? `en ${diffSec}s` : 'listo';
                    })()
                  : null;
                return (
                  <div
                    className={`px-3 py-2 rounded-lg border text-xs flex flex-wrap items-center gap-x-3 gap-y-1 ${
                      selectedAlert.recoveryStatus === 'failed' || selectedAlert.isStalled
                        ? 'bg-rose-50 border-rose-200 text-rose-900'
                        : 'bg-amber-50 border-amber-200 text-amber-950'
                    }`}
                  >
                    <span className="font-semibold">
                      Recuperación Gemini (Solo Admin): {stateLabel}
                    </span>
                    <span>
                      Total: <strong className="font-mono">{attemptsCount}</strong>
                    </span>
                    <span>
                      Principal: <strong className="font-mono">{primaryAtt}</strong> · Alternativo:{' '}
                      <strong className="font-mono">{fallbackAtt}</strong>
                    </span>
                    <span>
                      Ciclos: <strong className="font-mono">{cyclesUsed}/{cyclesMax}</strong>
                    </span>
                    {nextRetryText && (
                      <span>
                        Próximo intento: <strong className="font-mono">{nextRetryText}</strong>
                      </span>
                    )}
                    <span>
                      Error:{' '}
                      {selectedAlert.errorCode
                        ? `HTTP ${selectedAlert.errorCode}`
                        : selectedAlert.errorType}
                    </span>
                    <span>Mensaje pendiente: {hasPending ? 'Sí' : 'No'}</span>
                    {selectedAlert.isStalled && (
                      <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-semibold">
                        Bloqueado &gt;10m
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>

            {(() => {
              const mem = selectedConv.customerMemory || selectedCustomer?.memory;
              if (!mem) return null;
              const flags: Array<{ label: string; active: boolean }> = [
                { label: 'Bienvenida', active: mem.welcomeSent },
                { label: 'Presentación', active: mem.introInfoSent },
                { label: 'Precio/Promo', active: mem.receivedPriceAndPromo },
                { label: 'Garantía', active: mem.receivedGuaranteeExplanation },
                { label: 'Img. garantía', active: mem.receivedGuaranteeImage },
                { label: 'Enlace', active: mem.receivedEnrollmentLink },
                { label: 'Compra declarada', active: Boolean(mem.purchaseDeclared) },
                { label: 'Acceso notificado', active: Boolean(mem.accessNotificationSent) },
              ];
              return (
                <div className="px-4 py-3 bg-slate-50/70 border-b border-slate-200 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                      <Brain className="w-3.5 h-3.5 text-emerald-700" />
                      Memoria del cliente
                    </span>
                    <div className="flex flex-wrap items-center gap-2 text-slate-600">
                      <span>
                        Etapa:{' '}
                        <strong className="text-slate-900">
                          {mem.salesStage
                            ? CONSULTATIVE_SALES_STAGE_LABELS[mem.salesStage] || mem.salesStage
                            : BUYING_STAGE_LABELS[mem.buyingStage] || mem.buyingStage}
                        </strong>
                      </span>
                      {(mem.city || selectedCustomer?.city) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            Ciudad:{' '}
                            <strong className="text-slate-900">
                              {mem.city || selectedCustomer?.city}
                            </strong>
                          </span>
                        </>
                      )}
                      {mem.confirmedCountry && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            País confirmado:{' '}
                            <strong className="text-slate-900">
                              {formatCountryLabel(mem.confirmedCountry)}
                            </strong>
                          </span>
                        </>
                      )}
                      {mem.priorExperience && mem.priorExperience !== 'desconocida' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            Experiencia:{' '}
                            <strong className="text-slate-900">
                              {PRIOR_EXPERIENCE_LABELS[mem.priorExperience] || mem.priorExperience}
                            </strong>
                          </span>
                        </>
                      )}
                      {mem.followupStatus && mem.followupStatus !== 'sin_seguimiento' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            Seguimiento:{' '}
                            <strong className="text-slate-900">
                              {FOLLOWUP_TRACKING_LABELS[mem.followupStatus] || mem.followupStatus}
                            </strong>
                          </span>
                        </>
                      )}
                      {mem.interestedProductName && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            Producto:{' '}
                            <strong className="text-slate-900">
                              {mem.interestedProductName}
                            </strong>
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {flags.map((flag) => (
                      <span
                        key={flag.label}
                        className={`px-2 py-0.5 text-[11px] rounded border ${
                          flag.active
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800 font-medium'
                            : 'bg-white border-slate-200 text-slate-400'
                        }`}
                      >
                        {flag.label}
                      </span>
                    ))}
                  </div>
                  {(mem.askedQuestions.length > 0 ||
                    mem.objections.length > 0 ||
                    mem.motivation ||
                    mem.lastConversationPoint) && (
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] text-slate-600 pt-0.5">
                      {mem.askedQuestions.length > 0 && (
                        <div className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5">
                          <span className="font-semibold text-slate-700">Preguntas: </span>
                          <span>{mem.askedQuestions.join(', ')}</span>
                        </div>
                      )}
                      {mem.objections.length > 0 && (
                        <div className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5">
                          <span className="font-semibold text-slate-700">Objeciones/Dudas: </span>
                          <span>{mem.objections.join(', ')}</span>
                        </div>
                      )}
                      {(mem.motivation || mem.lastConversationPoint) && (
                        <div className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5">
                          {mem.motivation && (
                            <div className="mb-0.5">
                              <span className="font-semibold text-slate-700">Motivación: </span>
                              <span>{mem.motivation}</span>
                            </div>
                          )}
                          {mem.lastConversationPoint && (
                            <div>
                              <span className="font-semibold text-slate-700">Último punto: </span>
                              <span>{mem.lastConversationPoint}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {selectedConv.needsHuman && (
              <div className="px-4 py-3 bg-amber-50 border-b border-amber-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div className="flex items-start gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Requiere atención humana</p>
                    <p className="text-amber-800 mt-0.5">
                      {selectedConv.humanReason ||
                        'El cliente espera respuesta de un operador.'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={clearingAttention}
                  onClick={() => void handleResolveAttention()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-amber-300 text-amber-900 rounded-lg hover:bg-amber-100 whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {clearingAttention ? 'Actualizando...' : 'Marcar atendida'}
                </button>
              </div>
            )}

            {!selectedConv.needsHuman &&
              selectedCustomer?.internalNotes &&
              selectedCustomer.internalNotes.includes('[Imagen no enviada]') && (
                <div className="px-4 py-2.5 bg-amber-50/80 border-b border-amber-200 flex items-start gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div className="whitespace-pre-wrap">
                    <span className="font-semibold">Aviso técnico de imagen (no enviado al cliente): </span>
                    {selectedCustomer.internalNotes}
                  </div>
                </div>
              )}

            {customerFollowupTasks.length > 0 && (
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                    <Clock className="w-3.5 h-3.5 text-slate-600" />
                    <span>Seguimientos automáticos (ventana 24h)</span>
                  </div>
                  {hasPendingFollowups && (
                    <button
                      type="button"
                      disabled={cancellingFollowups}
                      onClick={() => void handleCancelFollowups()}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-white border border-rose-200 text-rose-700 rounded-lg hover:bg-rose-50 disabled:opacity-50"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      {cancellingFollowups ? 'Cancelando...' : 'Cancelar seguimientos'}
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {customerFollowupTasks.map((task) => {
                    const isDone =
                      task.status === 'completed' ||
                      task.status === 'sent' ||
                      task.status === 'done';
                    const isPending = task.status === 'pending';
                    return (
                      <div
                        key={task.id}
                        className="px-2.5 py-2 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-mono font-semibold text-slate-800">
                            {task.taskType === 'followup_1' ? 'Seguimiento 1' : 'Seguimiento 2'}
                          </p>
                          <p className="text-[11px] text-slate-500 tabular-nums">
                            {formatDateTime(task.runAt, settings?.quietHoursTimezone || 'America/Lima')}
                          </p>
                        </div>
                        <span
                          className={`text-[11px] font-medium shrink-0 ${
                            isDone
                              ? 'text-emerald-700'
                              : isPending
                                ? 'text-amber-700'
                                : 'text-slate-500'
                          }`}
                        >
                          {isDone
                            ? 'Enviado'
                            : isPending
                              ? 'Programado'
                              : task.status === 'cancelled'
                                ? 'Cancelado'
                                : task.status}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[420px] bg-slate-50/50">
              {threadMessages.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-8">
                  No hay mensajes registrados en esta conversación.
                </p>
              ) : (
                threadMessages.map((msg) => {
                  const isInbound = msg.direction === 'entrante';
                  const imageMediaId = msg.status?.startsWith('image:')
                    ? msg.status.slice('image:'.length)
                    : msg.status?.startsWith('cta_url_fallback:')
                      ? msg.status.slice('cta_url_fallback:'.length)
                      : null;
                  const isCtaUrl =
                    msg.status === 'cta_url' || Boolean(msg.status?.startsWith('cta_url:'));
                  const ctaMediaId = msg.status?.startsWith('cta_url:')
                    ? msg.status.slice('cta_url:'.length)
                    : null;
                  const sentMedia = imageMediaId
                    ? mediaById.get(imageMediaId)
                    : ctaMediaId
                      ? mediaById.get(ctaMediaId)
                      : null;
                  const convProduct = products.find((p) => p.id === selectedConv?.productId);
                  const ctaFooter = isCtaUrl
                    ? resolveCtaFooterText(convProduct?.guarantee)
                    : undefined;

                  if (isCtaUrl) {
                    return (
                      <div key={msg.id} className="flex flex-col items-end">
                        <div className="max-w-[82%] w-full sm:w-[340px] rounded-xl overflow-hidden bg-white border border-emerald-200 text-slate-900 shadow-xs">
                          <div className="px-3.5 py-2 flex items-center gap-2 text-[11px] text-emerald-800 bg-emerald-50 border-b border-emerald-100">
                            <ExternalLink className="w-3 h-3" />
                            <span>Botón de inscripción (cta_url)</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatDateTime(msg.createdAt)}
                            </span>
                          </div>
                          {ctaMediaId && sentMedia?.imageUrl && (
                            <img
                              src={sentMedia.imageUrl}
                              alt={sentMedia.title || 'Imagen de inscripción'}
                              className="w-full max-h-52 object-cover border-b border-slate-100 bg-slate-50"
                            />
                          )}
                          <div className="px-3.5 py-2.5 space-y-1.5 text-sm leading-relaxed">
                            <p className="whitespace-pre-wrap break-words">{msg.body}</p>
                            {ctaFooter && (
                              <p className="text-[11px] text-slate-500">{ctaFooter}</p>
                            )}
                          </div>
                          <div className="border-t border-emerald-100 px-3.5 py-2 bg-emerald-50/50 flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700">
                            <ExternalLink className="w-3.5 h-3.5" />
                            <span>Inscribirme ahora</span>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isInbound ? 'items-start' : 'items-end'}`}
                    >
                      <div
                        className={`max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed border ${
                          isInbound
                            ? 'bg-white border-slate-200 text-slate-900'
                            : msg.sender === 'humano'
                              ? 'bg-slate-900 border-slate-900 text-white'
                              : 'bg-emerald-50 border-emerald-200 text-slate-900'
                        }`}
                      >
                        <div className="flex items-center gap-2 mb-1 text-[11px] opacity-75">
                          {msg.sender === 'ia' &&
                            (imageMediaId ? (
                              <ImageIcon className="w-3 h-3" />
                            ) : (
                              <Bot className="w-3 h-3" />
                            ))}
                          <span>
                            {msg.sender === 'cliente'
                              ? 'Cliente'
                              : msg.sender === 'ia'
                                ? imageMediaId
                                  ? msg.status?.startsWith('cta_url_fallback:')
                                    ? 'Enlace de inscripción (Plan B con imagen)'
                                    : `Imagen enviada (${sentMedia ? MEDIA_PURPOSE_LABELS[sentMedia.purpose] : 'media'}${!msg.body.trim() ? ' · sin texto' : ''})`
                                  : msg.status === 'welcome_message'
                                    ? 'Bienvenida automática'
                                    : msg.status === 'fallback_wait_notice'
                                      ? 'Aviso histórico de espera (heredado)'
                                      : msg.status === 'intro_info'
                                        ? 'Info automática (intro_info)'
                                        : msg.status === 'followup_1'
                                          ? 'Seguimiento 1 (followup_1)'
                                          : msg.status === 'followup_2'
                                            ? 'Seguimiento 2 (followup_2)'
                                            : 'IA Vendedora'
                                : 'Operador humano'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatDateTime(msg.createdAt)}
                          </span>
                        </div>
                        {imageMediaId && (
                          <div className={msg.body.trim() ? 'mb-2' : ''}>
                            {sentMedia?.imageUrl ? (
                              <img
                                src={sentMedia.imageUrl}
                                alt={sentMedia.title || 'Imagen enviada por WhatsApp'}
                                className="max-h-52 w-auto rounded-lg border border-emerald-200 object-cover bg-white"
                              />
                            ) : (
                              <div className="px-2.5 py-2 rounded-lg bg-white border border-slate-200 text-xs text-slate-500">
                                Imagen archivada o eliminada ({imageMediaId})
                              </div>
                            )}
                          </div>
                        )}
                        {isInbound && msg.inboundImage && (
                          <div className="mb-2 space-y-1.5">
                            {msg.inboundImage.imageUrl ? (
                              <img
                                src={msg.inboundImage.imageUrl}
                                alt="Imagen enviada por el cliente"
                                className="max-h-56 w-auto rounded-lg border border-slate-200 object-cover bg-slate-50"
                              />
                            ) : (
                              <div className="px-2.5 py-2 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-500">
                                {msg.inboundImage.downloadError || 'Imagen recibida del cliente'}
                              </div>
                            )}
                          </div>
                        )}
                        {(!imageMediaId || msg.body.trim().length > 0) && (
                          <p className="whitespace-pre-wrap break-words">{msg.body}</p>
                        )}
                        {isInbound && msg.inboundImage?.analysis && (
                          <div
                            className={`mt-2 p-2 rounded-lg border text-xs space-y-1 ${
                              msg.inboundImage.analysis.isPaymentReceipt
                                ? 'bg-amber-50 border-amber-200 text-amber-950'
                                : 'bg-slate-50 border-slate-200 text-slate-700'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-semibold">
                              <span>
                                Análisis visual:{' '}
                                {INBOUND_IMAGE_CATEGORY_LABELS[msg.inboundImage.analysis.category]}
                              </span>
                              <span className="font-normal text-slate-500">
                                {msg.inboundImage.analysis.isClear ? 'Clara' : 'Poco clara'}
                              </span>
                            </div>
                            <p className="text-[11px] leading-snug">
                              {msg.inboundImage.analysis.summary}
                            </p>
                            {msg.inboundImage.analysis.isPaymentReceipt && (
                              <p className="text-[11px] font-medium text-amber-800">
                                Comprobante recibido: no confirma la compra por sí solo; requiere verificación real en Hotmart.
                              </p>
                            )}
                          </div>
                        )}
                        {msg.status === 'needs_human_review' && (
                          <div className="mt-2 pt-1.5 border-t border-amber-300/60 flex items-center gap-1.5 text-xs text-amber-800">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>Requiere revisión humana</span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {(() => {
              const selectedConvAlert = latestAlertByConvId.get(selectedConv.id);
              const isRecovering =
                selectedConvAlert?.recoveryStatus === 'retrying' ||
                selectedConvAlert?.recoveryStatus === 'pending';
              const isFailed = selectedConvAlert?.recoveryStatus === 'failed';
              if (!isRecovering && !isFailed && !(hasUnansweredInbound && !selectedConv.optOut)) {
                return null;
              }
              return (
                <div
                  className={`px-4 py-2.5 border-t flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs ${
                    isFailed
                      ? 'bg-rose-50 border-rose-200 text-rose-950'
                      : 'bg-amber-50/70 border-amber-200 text-amber-950'
                  }`}
                >
                  <span>
                    {isRecovering
                      ? `Recuperación silenciosa en curso${selectedConvAlert?.errorCode ? ` (HTTP ${selectedConvAlert.errorCode})` : ''} · ${selectedConvAlert?.retryCount || 0} reintento(s). El cliente no recibió ningún aviso de error.`
                      : isFailed
                        ? `Recuperación automática agotada${selectedConvAlert?.errorCode ? ` (HTTP ${selectedConvAlert.errorCode})` : ''} tras ${selectedConvAlert?.retryCount || 0} reintento(s). Responde manualmente o reintenta cuando Gemini esté estable.`
                        : 'Mensaje del cliente pendiente de respuesta automática (sin aviso de error al cliente).'}
                  </span>
                  <button
                    type="button"
                    disabled={retryingAI}
                    onClick={() => void handleRetryConversationAI()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-amber-300 text-amber-900 rounded-lg hover:bg-amber-100 whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {retryingAI ? 'Reintentando...' : 'Reintentar IA ahora'}
                  </button>
                </div>
              );
            })()}

            <form
              onSubmit={handleSendManual}
              className="p-4 border-t border-slate-200 bg-white space-y-2.5"
            >
              {sendFeedback && (
                <div
                  className={`p-2.5 rounded-lg border text-xs ${
                    sendFeedback.type === 'ok'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : sendFeedback.type === 'pending'
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : 'bg-rose-50 border-rose-200 text-rose-800'
                  }`}
                >
                  {sendFeedback.text}
                </div>
              )}

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={manualText}
                  onChange={(e) => setManualText(e.target.value)}
                  placeholder="Escribe un mensaje manual para enviar por WhatsApp..."
                  className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                />
                <button
                  type="submit"
                  disabled={sending || !manualText.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  {sending ? 'Enviando...' : 'Enviar manual'}
                </button>
              </div>
            </form>
          </>
        )}
      </section>
    </div>
  );
};
