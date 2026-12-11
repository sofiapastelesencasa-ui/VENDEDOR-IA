import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  ExternalLink,
  FastForward,
  Image as ImageIcon,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import {
  BUYING_STAGE_LABELS,
  COMMERCIAL_STATUS_LABELS,
  CONSULTATIVE_SALES_STAGE_LABELS,
  CONVERSATION_LIFECYCLE_LABELS,
  FOLLOWUP_TRACKING_LABELS,
  INBOUND_IMAGE_CATEGORY_LABELS,
  MEDIA_PURPOSE_LABELS,
  PRIOR_EXPERIENCE_LABELS,
  type AISalesTurnResult,
  type ConversationRecord,
  type GeminiErrorAlertRecord,
  type MessageRecord,
  type PlatformSettings,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
  type ScheduledTaskRecord,
} from '../../shared/types.ts';
import {
  COUNTRY_CATALOG,
  findProductPricesForCountry,
  formatCountryLabel,
  getCurrencyWords,
  isAmbiguousCurrencySymbol,
} from '../../shared/countries.ts';
import {
  advanceSimulatorTime,
  closeConversationTemporarily,
  fetchSimulatorStatus,
  reactivateConversation,
  resetSimulator,
  retryRecoveryAlert,
  retrySimulatorResponse,
  sendSimulatorMessage,
  setConversationProduct,
  setSimulatorCountry,
} from '../lib/apiClient.ts';
import { resolveSimulatorMessageOutcome } from '../lib/simulatorResponse.ts';

type ChatRequestStatus = 'idle' | 'loading' | 'recovering' | 'success';

function createClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

interface SimulatorViewProps {
  activeProduct: ProductSheet | null;
  products?: ProductSheet[];
  productPrices: ProductPriceRecord[];
  conversations: ConversationRecord[];
  messages: MessageRecord[];
  scheduledTasks: ScheduledTaskRecord[];
  productMedia: ProductMediaRecord[];
  settings: PlatformSettings | null;
  geminiErrorAlerts?: GeminiErrorAlertRecord[];
  onRefresh: () => Promise<void>;
}

const QUICK_PROMPTS = [
  'Hola, quiero información sobre el curso',
  'Soy Laura, te escribo desde Bogotá',
  '¿Estoy hablando con un bot o con una persona?',
  'Me interesa inscribirme, ¿me pasas el enlace de pago?',
  'Por favor no me escribas más.',
];

const TASK_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente (esperando envío)',
  processing: 'Procesando...',
  completed: 'Enviada',
  sent: 'Enviada',
  done: 'Enviada',
  cancelled: 'Cancelada (cliente respondió o expiró)',
  failed: 'Fallida',
};

function resolveCtaFooterText(guarantee?: string | null): string | undefined {
  const clean = (guarantee || '').trim();
  if (!clean) return undefined;
  if (/7\s*d[ií]as/i.test(clean)) return 'Garantía de 7 días';
  return clean.slice(0, 60);
}

export const SimulatorView: React.FC<SimulatorViewProps> = ({
  activeProduct,
  products = [],
  productPrices,
  conversations,
  messages,
  scheduledTasks,
  productMedia,
  settings,
  geminiErrorAlerts = [],
  onRefresh,
}) => {
  const mediaById = useMemo(() => {
    const map = new Map<string, ProductMediaRecord>();
    for (const m of productMedia) map.set(m.id, m);
    return map;
  }, [productMedia]);
  const simulatorConvs = useMemo(
    () =>
      conversations
        .filter((c) => c.isSimulator)
        .slice()
        .sort((a, b) => {
          const bTs = Date.parse(b.createdAt || b.updatedAt || '');
          const aTs = Date.parse(a.createdAt || a.updatedAt || '');
          return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
        }),
    [conversations],
  );
  const currentSimConv = simulatorConvs[0] || null;
  const activeCatalog = useMemo(() => products.filter((p) => p.isActive), [products]);
  const simConvProduct = useMemo(() => {
    if (currentSimConv?.productId) {
      const matched = products.find((p) => p.id === currentSimConv.productId);
      if (matched) return matched;
    }
    return activeProduct;
  }, [products, currentSimConv?.productId, activeProduct]);

  const [inputText, setInputText] = useState('');
  const [pendingImage, setPendingImage] = useState<{
    base64Data: string;
    mimeType: string;
    fileName: string;
    previewUrl: string;
  } | null>(null);
  const [chatStatus, setChatStatus] = useState<ChatRequestStatus>('idle');
  const [pendingRecovery, setPendingRecovery] = useState<{
    conversationId: string;
    inboundMessageId?: string;
  } | null>(null);
  const [advancingTime, setAdvancingTime] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [retryingAdmin, setRetryingAdmin] = useState(false);
  const [updatingCountry, setUpdatingCountry] = useState(false);
  const [switchingProduct, setSwitchingProduct] = useState(false);
  const [togglingLifecycle, setTogglingLifecycle] = useState(false);
  const [lastInspection, setLastInspection] = useState<AISalesTurnResult | null>(null);
  const [technicalError, setTechnicalError] = useState<string | null>(null);
  const [timeNotice, setTimeNotice] = useState<string | null>(null);

  const sendAbortRef = useRef<AbortController | null>(null);
  const sendSeqRef = useRef(0);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      sendSeqRef.current += 1;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
    };
  }, []);

  const sending = chatStatus === 'loading' || chatStatus === 'recovering';

  const simMessages = useMemo(() => {
    if (!currentSimConv) return [];
    return messages
      .filter((m) => m.conversationId === currentSimConv.id)
      .slice()
      .sort((a, b) => {
        const diff = Date.parse(a.createdAt || '') - Date.parse(b.createdAt || '');
        if (diff !== 0 && Number.isFinite(diff)) return diff;
        const aIsImg = a.status?.startsWith('image:') ? 1 : 0;
        const bIsImg = b.status?.startsWith('image:') ? 1 : 0;
        if (aIsImg !== bIsImg) return aIsImg - bIsImg;
        return (a.id || '').localeCompare(b.id || '');
      });
  }, [messages, currentSimConv]);

  useEffect(() => {
    const el = chatContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [simMessages.length, sending]);

  const hasUnansweredSimInbound = useMemo(() => {
    const substantive = simMessages.filter((m) => m.status !== 'fallback_wait_notice');
    if (substantive.length === 0) return false;
    return substantive[substantive.length - 1]?.direction === 'entrante';
  }, [simMessages]);

  const currentIntroTask = useMemo(() => {
    if (!currentSimConv) return null;
    return (
      scheduledTasks.find(
        (t) => t.conversationId === currentSimConv.id && t.taskType === 'intro_info',
      ) || null
    );
  }, [scheduledTasks, currentSimConv]);

  const currentFollowupTasks = useMemo(() => {
    if (!currentSimConv) return [];
    return scheduledTasks
      .filter(
        (t) =>
          t.conversationId === currentSimConv.id &&
          (t.taskType === 'followup_1' ||
            t.taskType === 'followup_2' ||
            t.taskType === 'followup_3' ||
            t.taskType === 'followup_4'),
      )
      .sort((a, b) => a.taskType.localeCompare(b.taskType));
  }, [scheduledTasks, currentSimConv]);

  const nextPendingFollowup = useMemo(
    () => currentFollowupTasks.find((t) => t.status === 'pending') || null,
    [currentFollowupTasks],
  );

  const hasPendingSimFollowup = useMemo(
    () => currentFollowupTasks.some((t) => t.status === 'pending'),
    [currentFollowupTasks],
  );

  const simAlerts = useMemo(() => {
    if (!currentSimConv) return [];
    return geminiErrorAlerts.filter((a) => a.conversationId === currentSimConv.id);
  }, [geminiErrorAlerts, currentSimConv]);

  const latestSimAlert = simAlerts[0] || null;

  const introDelayMinutes = settings?.introDelayMinutes || 5;

  useEffect(() => {
    if (resetting || chatStatus !== 'idle' || pendingRecovery || !currentSimConv?.id) {
      return;
    }
    const alertActive =
      latestSimAlert?.recoveryStatus === 'pending' ||
      latestSimAlert?.recoveryStatus === 'retrying';
    if (!hasUnansweredSimInbound && !alertActive) {
      return;
    }
    if (currentSimConv.needsHuman && !alertActive && technicalError) {
      return;
    }

    let cancelled = false;
    void fetchSimulatorStatus()
      .then((status) => {
        if (cancelled) return;
        if (status.recoveryStatus === 'pending' || status.recoveryStatus === 'processing') {
          setPendingRecovery({
            conversationId: status.conversationId || currentSimConv.id,
            inboundMessageId: status.pendingInboundMessageId || undefined,
          });
          setChatStatus('recovering');
          setTechnicalError(null);
        } else if (status.recoveryStatus === 'failed' && status.pendingInbound) {
          setTechnicalError(
            'La respuesta no pudo completarse tras los reintentos automáticos. Puedes reintentar manualmente.',
          );
        } else if (!status.pendingInbound && status.recoveredReply && hasUnansweredSimInbound) {
          setTechnicalError(null);
          setChatStatus('success');
          void onRefresh().catch(() => undefined);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [
    resetting,
    chatStatus,
    pendingRecovery,
    currentSimConv?.id,
    currentSimConv?.needsHuman,
    hasUnansweredSimInbound,
    latestSimAlert?.recoveryStatus,
    technicalError,
    onRefresh,
  ]);

  useEffect(() => {
    if (!pendingRecovery || resetting) return;

    if (pendingRecovery.inboundMessageId) {
      const targetIdx = simMessages.findIndex(
        (m) =>
          m.id === pendingRecovery.inboundMessageId ||
          m.waMessageId === pendingRecovery.inboundMessageId,
      );
      if (targetIdx >= 0) {
        const alreadyVisibleReply = simMessages
          .slice(targetIdx + 1)
          .some((m) => m.direction === 'saliente' && m.status !== 'fallback_wait_notice');
        if (alreadyVisibleReply) {
          setPendingRecovery(null);
          setTechnicalError(null);
          setLastInspection((prev) => (prev?.aiUnavailable ? null : prev));
          setChatStatus('success');
          return;
        }
      }
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const status = await fetchSimulatorStatus(pendingRecovery.inboundMessageId);
        if (cancelled) return;

        if (
          status.answeredForInboundId ||
          (!status.pendingInbound && Boolean(status.recoveredReply)) ||
          (status.recoveryStatus === 'recovered' && !status.pendingInbound)
        ) {
          setPendingRecovery(null);
          setTechnicalError(null);
          setLastInspection((prev) => (prev?.aiUnavailable ? null : prev));
          await onRefresh().catch(() => undefined);
          if (!cancelled) {
            setChatStatus('success');
          }
          return;
        }

        if (status.recoveryStatus === 'failed') {
          setPendingRecovery(null);
          await onRefresh().catch(() => undefined);
          if (!cancelled) {
            setChatStatus('idle');
            setTechnicalError(
              'La respuesta no pudo completarse tras los reintentos automáticos. Puedes reintentar manualmente.',
            );
          }
          return;
        }

        if (status.recoveryStatus === 'none' && !status.pendingInbound) {
          setPendingRecovery(null);
          await onRefresh().catch(() => undefined);
          if (!cancelled) {
            setChatStatus('idle');
          }
          return;
        }
      } catch {
        // Keep polling while backend restarts or recovers temporarily
      }

      if (!cancelled) {
        timerId = setTimeout(() => {
          void poll();
        }, 1500);
      }
    };

    timerId = setTimeout(() => {
      void poll();
    }, 1500);

    return () => {
      cancelled = true;
      if (timerId) {
        clearTimeout(timerId);
      }
    };
  }, [pendingRecovery, resetting, simMessages, onRefresh]);

  const handleSelectInboundImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const mimeType = (file.type || '').toLowerCase();
    if (!allowedMimes.has(mimeType)) {
      setTechnicalError('Formato no compatible. Selecciona una imagen JPG, PNG o WebP.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setTechnicalError('La imagen supera el límite de 5 MB permitido para el simulador.');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = dataUrl.indexOf(',');
      if (!dataUrl || commaIdx < 0) {
        setTechnicalError('No se pudo leer la imagen seleccionada.');
        return;
      }
      setTechnicalError(null);
      setPendingImage({
        base64Data: dataUrl.slice(commaIdx + 1),
        mimeType,
        fileName: file.name || 'imagen-cliente.jpg',
        previewUrl: dataUrl,
      });
    };
    reader.onerror = () => {
      setTechnicalError('No se pudo cargar el archivo de imagen seleccionado.');
    };
    reader.readAsDataURL(file);
  };

  const sendMessageToSimulator = async (textToSend: string, attachedImage = pendingImage) => {
    if (
      !activeProduct ||
      (!textToSend.trim() && !attachedImage) ||
      chatStatus === 'loading' ||
      chatStatus === 'recovering' ||
      resetting
    ) {
      return;
    }
    const trimmed = textToSend.trim();
    const clientRequestId = createClientRequestId();
    const seq = ++sendSeqRef.current;
    sendAbortRef.current?.abort();
    const controller = new AbortController();
    sendAbortRef.current = controller;

    setChatStatus('loading');
    setTechnicalError(null);
    setTimeNotice(null);

    try {
      const res = await sendSimulatorMessage(
        trimmed,
        clientRequestId,
        controller.signal,
        attachedImage
          ? {
              imageBase64: attachedImage.base64Data,
              imageMimeType: attachedImage.mimeType,
              fileName: attachedImage.fileName,
            }
          : undefined,
      );
      if (seq !== sendSeqRef.current) return;

      const outcome = resolveSimulatorMessageOutcome(res);
      if (!outcome.preservePreviousInspection || outcome.nextInspection) {
        setLastInspection(outcome.nextInspection);
      }
      if (outcome.recoveryQueued) {
        setPendingRecovery({
          conversationId: outcome.conversationId || currentSimConv?.id || '',
          inboundMessageId: outcome.failedInboundMessageId || undefined,
        });
        setChatStatus('recovering');
        setTechnicalError(null);
      } else {
        setPendingRecovery(null);
        setChatStatus(outcome.nextChatStatus);
        setTechnicalError(outcome.technicalError);
      }
      if (outcome.clearInput) {
        setInputText('');
        if (attachedImage) {
          setPendingImage(null);
        }
      }
      await onRefresh();
    } catch (err) {
      if (
        seq !== sendSeqRef.current ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }

      try {
        const status = await fetchSimulatorStatus();
        if (seq !== sendSeqRef.current) return;

        if (
          status.recoveryStatus === 'pending' ||
          status.recoveryStatus === 'processing' ||
          (status.pendingInbound && status.recoveryStatus !== 'failed')
        ) {
          setPendingRecovery({
            conversationId: status.conversationId || currentSimConv?.id || '',
            inboundMessageId: status.pendingInboundMessageId || undefined,
          });
          setChatStatus('recovering');
          setTechnicalError(null);
          setInputText('');
          if (attachedImage) {
            setPendingImage(null);
          }
          await onRefresh().catch(() => undefined);
          return;
        }

        if (status.recoveredReply && !status.pendingInbound) {
          setPendingRecovery(null);
          setChatStatus('success');
          setTechnicalError(null);
          setInputText('');
          if (attachedImage) {
            setPendingImage(null);
          }
          await onRefresh().catch(() => undefined);
          return;
        }

        if (status.recoveryStatus === 'failed' && status.pendingInbound) {
          setPendingRecovery(null);
          setChatStatus('idle');
          setTechnicalError(
            'La respuesta no pudo completarse tras los reintentos automáticos. Puedes reintentar manualmente.',
          );
          setInputText('');
          if (attachedImage) {
            setPendingImage(null);
          }
          await onRefresh().catch(() => undefined);
          return;
        }
      } catch {
        // Fallback below if status check also fails
      }

      if (seq !== sendSeqRef.current) return;
      setPendingRecovery(null);
      setChatStatus('idle');
      setTechnicalError(
        err instanceof Error ? err.message : 'Error de conexión ejecutando el simulador.',
      );
      await onRefresh().catch(() => undefined);
    } finally {
      if (sendAbortRef.current === controller) {
        sendAbortRef.current = null;
      }
      if (seq === sendSeqRef.current) {
        setChatStatus((prev) => (prev === 'loading' ? 'idle' : prev));
      }
    }
  };

  const handleAdminRetryResponse = async (alertId?: string) => {
    if (!activeProduct || retryingAdmin || chatStatus === 'loading') return;
    setRetryingAdmin(true);
    setTechnicalError(null);

    try {
      if (alertId) {
        const res = await retryRecoveryAlert(alertId);
        if (res.ok) {
          setPendingRecovery(null);
          setChatStatus('success');
          setTechnicalError(null);
        } else if (!res.exhausted) {
          setPendingRecovery({
            conversationId: currentSimConv?.id || '',
          });
          setChatStatus('recovering');
          setTechnicalError(null);
        } else {
          setTechnicalError(res.reason);
        }
      } else {
        const res = await retrySimulatorResponse({
          clientRequestId: createClientRequestId(),
        });
        if (res.aiResult && !res.aiResult.aiUnavailable) {
          setLastInspection(res.aiResult);
        }
        if (res.recoveryQueued || res.aiResult?.aiUnavailable) {
          setPendingRecovery({
            conversationId: res.conversationId || currentSimConv?.id || '',
            inboundMessageId: res.failedInboundMessageId || undefined,
          });
          setChatStatus('recovering');
          setTechnicalError(null);
        } else if (
          res.aiResult &&
          (res.aiResult.escalatedToHuman || !res.savedReply) &&
          !res.alreadyAnswered
        ) {
          const detail =
            res.aiResult.validatorReasons.length > 0
              ? res.aiResult.validatorReasons.join(' | ')
              : res.aiResult.reasoning || 'No se pudo generar una respuesta automática válida.';
          setTechnicalError(`Bloqueado por validador: ${detail}`);
        } else if (res.alreadyAnswered || res.savedReply) {
          setPendingRecovery(null);
          setChatStatus('success');
          setTechnicalError(null);
        }
      }
      await onRefresh();
    } catch (err) {
      setTechnicalError(
        err instanceof Error ? err.message : 'Error de conexión reintentando respuesta.',
      );
    } finally {
      setRetryingAdmin(false);
    }
  };

  const handleAdvanceTime = async (target: 'intro_info' | 'followup') => {
    if (!activeProduct || advancingTime) return;
    setAdvancingTime(true);
    setTechnicalError(null);
    setTimeNotice(null);

    try {
      const res = await advanceSimulatorTime(target);
      if (res.aiResult) {
        setLastInspection(res.aiResult);
      }
      if (!res.executed) {
        if (res.aiResult?.aiUnavailable || res.aiResult?.technicalError) {
          setTechnicalError(
            res.aiResult.technicalError ||
              'Error temporal en Gemini; se reintentará automáticamente.',
          );
        } else {
          setTimeNotice(res.reason);
        }
      } else {
        setTimeNotice(
          target === 'followup'
            ? `Se simuló el paso del tiempo y se ejecutó ${res.taskType || 'el seguimiento automático'}.`
            : `Se simularon +${introDelayMinutes} min y se envió el mensaje intro_info.`,
        );
      }
      await onRefresh();
    } catch (err) {
      setTechnicalError(
        err instanceof Error ? err.message : 'Error simulando el paso del tiempo.',
      );
      await onRefresh().catch(() => undefined);
    } finally {
      setAdvancingTime(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessageToSimulator(inputText);
  };

  const activeProductPrices = useMemo(() => {
    if (!simConvProduct) return [];
    return productPrices.filter((pp) => pp.productId === simConvProduct.id);
  }, [simConvProduct, productPrices]);

  const countryOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of COUNTRY_CATALOG) {
      map.set(entry.code, `${entry.name} (${entry.code})`);
    }
    for (const pp of activeProductPrices) {
      if (pp.countryCode && !map.has(pp.countryCode)) {
        map.set(pp.countryCode, `${pp.countryName} (${pp.countryCode})`);
      }
    }
    return Array.from(map.entries()).map(([code, label]) => ({ code, label }));
  }, [activeProductPrices]);

  const matchedSimPrices = useMemo(
    () => findProductPricesForCountry(currentSimConv?.customerCountry, activeProductPrices),
    [currentSimConv?.customerCountry, activeProductPrices],
  );

  const handleCountryChange = async (nextCountry: string) => {
    if (!activeProduct) return;
    setUpdatingCountry(true);
    setTechnicalError(null);
    try {
      await setSimulatorCountry(nextCountry);
      await onRefresh();
    } catch (err) {
      setTechnicalError(
        err instanceof Error ? err.message : 'Error cambiando el país del cliente simulador.',
      );
    } finally {
      setUpdatingCountry(false);
    }
  };

  const handleProductSwitch = async (nextProductId: string) => {
    if (!currentSimConv || !nextProductId || switchingProduct) return;
    setSwitchingProduct(true);
    setTechnicalError(null);
    setTimeNotice(null);
    try {
      await setConversationProduct(currentSimConv.id, nextProductId, true);
      const targetName = products.find((p) => p.id === nextProductId)?.name || 'nuevo producto';
      await onRefresh();
      setTimeNotice(
        `Producto cambiado a "${targetName}" conservando el historial, nombre y país del cliente.`,
      );
    } catch (err) {
      setTechnicalError(
        err instanceof Error ? err.message : 'Error cambiando el producto del simulador.',
      );
    } finally {
      setSwitchingProduct(false);
    }
  };

  const handleReset = async () => {
    if (resetting) return;
    sendSeqRef.current += 1;
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    setResetting(true);
    setPendingRecovery(null);
    setChatStatus('idle');
    setAdvancingTime(false);
    setInputText('');
    setPendingImage(null);
    setTechnicalError(null);
    setTimeNotice(null);
    setLastInspection(null);
    try {
      await resetSimulator();
      await onRefresh();
      setTimeNotice('Nueva conversación de prueba lista.');
    } catch (err) {
      setTechnicalError(err instanceof Error ? err.message : 'Error reiniciando simulador.');
    } finally {
      setResetting(false);
    }
  };

  const handleToggleSimulatorLifecycle = async () => {
    if (!currentSimConv || togglingLifecycle) return;
    setTogglingLifecycle(true);
    setTechnicalError(null);
    try {
      if (currentSimConv.lifecycleState === 'inactiva') {
        await reactivateConversation(currentSimConv.id);
        setTimeNotice(
          'Conversación simulada reactivada (conserva historial y memoria).',
        );
      } else {
        await closeConversationTemporarily(currentSimConv.id);
        setTimeNotice(
          'Conversación marcada como Inactiva temporalmente. Envía un mensaje como "Hola, volví" para probar la reactivación automática.',
        );
      }
      await onRefresh();
    } catch (err) {
      setTechnicalError(
        err instanceof Error ? err.message : 'Error cambiando ciclo de conversación.',
      );
    } finally {
      setTogglingLifecycle(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl flex flex-col min-h-[600px]">
        <div className="p-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Simulador de ventas con IA (sin envío a WhatsApp)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Bienvenida sin Gemini → espera de {introDelayMinutes} min (o botón Avanzar tiempo) → intro_info automático o respuesta normal.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleAdvanceTime('intro_info')}
              disabled={advancingTime || sending || !activeProduct}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                currentIntroTask?.status === 'pending'
                  ? 'bg-emerald-50 border border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                  : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <FastForward className="w-3.5 h-3.5" />
              {advancingTime ? 'Avanzando...' : `Avanzar intro (+${introDelayMinutes}m)`}
            </button>
            <button
              type="button"
              onClick={() => void handleAdvanceTime('followup')}
              disabled={advancingTime || sending || !activeProduct}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                hasPendingSimFollowup
                  ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                  : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <FastForward className="w-3.5 h-3.5" />
              {advancingTime ? 'Avanzando...' : 'Avanzar seguimiento'}
            </button>
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={resetting || !activeProduct}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {resetting ? 'Reiniciando...' : 'Nueva prueba'}
            </button>
          </div>
        </div>

        <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50/70 flex flex-wrap gap-2">
          {QUICK_PROMPTS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={sending || advancingTime || !activeProduct}
              onClick={() => void sendMessageToSimulator(q)}
              className="px-2.5 py-1 text-xs bg-white border border-slate-200 rounded-md text-slate-700 hover:border-slate-300 hover:bg-slate-50 transition-colors disabled:opacity-50"
            >
              {q}
            </button>
          ))}
        </div>

        {timeNotice && (
          <div className="mx-4 mt-3 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 text-xs text-slate-700">
            {timeNotice}
          </div>
        )}

        <div
          ref={chatContainerRef}
          className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[420px] bg-slate-50/40"
        >
          {simMessages.length === 0 ? (
            <div className="py-12 text-center space-y-1">
              <p className="text-sm font-medium text-slate-700">
                Envía el primer mensaje para activar la bienvenida
              </p>
              <p className="text-xs text-slate-500">
                Después de la bienvenida, pulsa &quot;Avanzar tiempo&quot; para simular que el cliente no respondió y disparar el resumen automático (intro_info), o responde con nombre y ciudad para cancelarlo.
              </p>
            </div>
          ) : (
            simMessages.map((msg) => {
              const isInbound = msg.direction === 'entrante';
              const imageMediaId = msg.status?.startsWith('image:')
                ? msg.status.slice('image:'.length)
                : null;
              const isCtaUrl = msg.status === 'cta_url' || Boolean(msg.status?.startsWith('cta_url:'));
              const ctaMediaId = msg.status?.startsWith('cta_url:')
                ? msg.status.slice('cta_url:'.length)
                : null;
              const sentMedia = imageMediaId
                ? mediaById.get(imageMediaId)
                : ctaMediaId
                  ? mediaById.get(ctaMediaId)
                  : null;
              const ctaFooter = isCtaUrl ? resolveCtaFooterText(simConvProduct?.guarantee) : undefined;

              if (isCtaUrl) {
                return (
                  <div key={msg.id} className="flex flex-col items-start">
                    <div className="max-w-[82%] w-full sm:w-[340px] rounded-xl overflow-hidden bg-white border border-emerald-200 text-slate-900 shadow-xs">
                      <div className="px-3.5 pt-2.5 pb-1.5 flex items-center gap-1.5 text-[11px] text-emerald-800 bg-emerald-50/60 border-b border-emerald-100">
                        <ExternalLink className="w-3 h-3 text-emerald-700" />
                        <span>Botón de inscripción (cta_url)</span>
                      </div>
                      {ctaMediaId && sentMedia?.imageUrl && (
                        <img
                          src={sentMedia.imageUrl}
                          alt={sentMedia.title || 'Imagen de inscripción'}
                          className="w-full max-h-48 object-cover border-b border-slate-100 bg-slate-50"
                        />
                      )}
                      <div className="px-3.5 py-2.5 space-y-1.5 text-sm leading-relaxed">
                        <p className="whitespace-pre-wrap break-words text-slate-900">{msg.body}</p>
                        {ctaFooter && (
                          <p className="text-[11px] text-slate-500">{ctaFooter}</p>
                        )}
                      </div>
                      <div className="border-t border-slate-200 px-3.5 py-2.5 bg-slate-50/70 flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700">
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
                  className={`flex flex-col ${isInbound ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed border ${
                      isInbound
                        ? 'bg-slate-900 border-slate-900 text-white'
                        : 'bg-white border-slate-200 text-slate-900'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 mb-1 text-[11px] opacity-75">
                      {!isInbound &&
                        (imageMediaId ? (
                          <ImageIcon className="w-3 h-3 text-emerald-700" />
                        ) : (
                          <Bot className="w-3 h-3 text-emerald-700" />
                        ))}
                      <span>
                        {isInbound
                          ? 'Cliente (tú)'
                          : imageMediaId
                            ? `Imagen enviada (${sentMedia ? MEDIA_PURPOSE_LABELS[sentMedia.purpose] : 'media'}${!msg.body.trim() ? ' · sin texto' : ''})`
                            : msg.status === 'welcome_message'
                              ? 'Bienvenida automática (sin Gemini)'
                              : msg.status === 'intro_info'
                                ? 'Info automática (intro_info)'
                                : msg.status === 'followup_1'
                                  ? 'Seguimiento 1 (followup_1)'
                                  : msg.status === 'followup_2'
                                    ? 'Seguimiento 2 (followup_2)'
                                    : 'IA Vendedora'}
                      </span>
                    </div>
                    {imageMediaId && (
                      <div className={msg.body.trim() ? 'mb-2' : ''}>
                        {sentMedia?.imageUrl ? (
                          <img
                            src={sentMedia.imageUrl}
                            alt={sentMedia.title || 'Imagen simulada'}
                            className="max-h-48 w-auto rounded-lg border border-slate-200 object-cover"
                          />
                        ) : (
                          <div className="px-2.5 py-1.5 rounded bg-slate-50 border border-slate-200 text-xs text-slate-500">
                            Imagen ({imageMediaId})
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
                            className="max-h-48 w-auto rounded-lg border border-slate-700 object-cover bg-slate-800"
                          />
                        ) : (
                          <div className="px-2.5 py-1.5 rounded bg-slate-800 border border-slate-700 text-xs text-slate-300">
                            {msg.inboundImage.downloadError || 'Imagen recibida del cliente'}
                          </div>
                        )}
                      </div>
                    )}
                    {(!imageMediaId || msg.body.trim().length > 0) && (
                      <p className="whitespace-pre-wrap break-words">{msg.body}</p>
                    )}
                    {isInbound && msg.inboundImage?.analysis && (
                      <div className="mt-2 pt-1.5 border-t border-slate-700/80 text-[11px] text-slate-200 space-y-0.5">
                        <div className="font-medium text-emerald-300">
                          Análisis visual: {INBOUND_IMAGE_CATEGORY_LABELS[msg.inboundImage.analysis.category]}
                          {!msg.inboundImage.analysis.isClear ? ' · Poco clara' : ''}
                          {msg.inboundImage.analysis.isPaymentReceipt
                            ? ' · Requiere verificación en Hotmart'
                            : ''}
                        </div>
                        <p className="text-slate-300 leading-snug">
                          {msg.inboundImage.analysis.summary}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
          {sending && (
            <div className="flex flex-col items-start">
              <div className="max-w-[82%] rounded-xl px-3.5 py-2.5 text-xs border bg-white border-slate-200 text-slate-600 flex items-center gap-2">
                <Bot className="w-3.5 h-3.5 text-emerald-700 animate-pulse shrink-0" />
                <span>Generando respuesta con IA...</span>
              </div>
            </div>
          )}
        </div>

        {technicalError && chatStatus !== 'recovering' && (
          <div className="mx-4 mt-3 px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 flex items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
              <span className="break-words">{technicalError}</span>
            </div>
            {hasUnansweredSimInbound && (
              <button
                type="button"
                disabled={retryingAdmin || sending}
                onClick={() => void handleAdminRetryResponse(latestSimAlert?.id)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white border border-rose-200 text-rose-800 rounded-md hover:bg-rose-100/60 shrink-0 disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" />
                {retryingAdmin ? 'Reintentando...' : 'Reintentar'}
              </button>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="p-4 border-t border-slate-200 space-y-2.5">
          {pendingImage && (
            <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5 min-w-0">
                <img
                  src={pendingImage.previewUrl}
                  alt={pendingImage.fileName}
                  className="w-11 h-11 rounded-md object-cover border border-slate-200 bg-white shrink-0"
                />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-800 truncate">
                    {pendingImage.fileName}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Imagen lista para enviar y analizar con Gemini multimodal
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPendingImage(null)}
                aria-label="Quitar imagen adjunta"
                className="p-1.5 rounded-md border border-slate-200 bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-100 shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleSelectInboundImage}
              className="hidden"
            />
            <button
              type="button"
              disabled={sending || advancingTime || !activeProduct}
              onClick={() => fileInputRef.current?.click()}
              title="Adjuntar imagen de cliente (JPG, PNG, WebP)"
              aria-label="Adjuntar imagen de cliente"
              className="p-2 border border-slate-200 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition-colors shrink-0 disabled:opacity-50"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={
                pendingImage
                  ? 'Agrega un comentario o envía solo la imagen...'
                  : 'Escribe como cliente potencial...'
              }
              disabled={!activeProduct}
              className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
            />
            <button
              type="submit"
              disabled={
                sending ||
                advancingTime ||
                (!inputText.trim() && !pendingImage) ||
                !activeProduct
              }
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {sending ? 'Procesando...' : 'Probar respuesta'}
            </button>
          </div>
        </form>
      </section>

      <aside className="lg:col-span-4 space-y-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Producto de la conversación</h3>
              {activeCatalog.length > 1 && (
                <span className="text-[11px] font-medium text-emerald-700 tabular-nums">
                  {activeCatalog.length} activos en catálogo
                </span>
              )}
            </div>
            <p className="text-sm font-medium text-slate-800">
              {simConvProduct?.name || 'Ninguno seleccionado'}
            </p>
            <p className="text-xs text-slate-500 tabular-nums">
              Precio:{' '}
              {simConvProduct && simConvProduct.price !== null
                ? `${simConvProduct.price}${simConvProduct.currency ? ` ${simConvProduct.currency}` : ''}`
                : 'Pendiente'}
              {simConvProduct &&
              simConvProduct.previousPrice !== null &&
              simConvProduct.previousPrice > 0
                ? ` (antes US$ ${simConvProduct.previousPrice})`
                : ''}{' '}
              · Enlace: {simConvProduct?.affiliateLink?.trim() ? 'Cargado' : 'Pendiente'}
            </p>
            {simConvProduct?.activePromotions?.trim() && (
              <p className="text-[11px] text-emerald-700">
                Promoción activa: {simConvProduct.activePromotions.trim()}
              </p>
            )}
            {activeCatalog.length > 1 && currentSimConv && (
              <p className="text-[11px] text-slate-600">
                Identificación:{' '}
                <span className="font-medium text-slate-900">
                  {currentSimConv.customerMemory?.productConfirmed
                    ? 'Producto confirmado por el cliente'
                    : 'Por identificar (la IA preguntará cuál curso desea)'}
                </span>
              </p>
            )}
            {products.length > 1 && currentSimConv && (
              <div className="pt-1">
                <label
                  htmlFor="sim-product-select"
                  className="text-[11px] font-semibold text-slate-700 block mb-1"
                >
                  Cambiar producto promocionado en esta prueba
                </label>
                <select
                  id="sim-product-select"
                  value={simConvProduct?.id || ''}
                  disabled={switchingProduct || sending}
                  onChange={(e) => void handleProductSwitch(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-900 disabled:opacity-50"
                >
                  {products.map((prod) => (
                    <option key={prod.id} value={prod.id}>
                      {prod.name}
                      {prod.isActive ? '' : ' (Inactivo)'}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="pt-4 border-t border-slate-100 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Datos del cliente y estado</h3>

            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
              <label
                htmlFor="sim-country-select"
                className="text-xs font-semibold text-slate-800 block"
              >
                País de prueba (customers.country)
              </label>
              <select
                id="sim-country-select"
                value={currentSimConv?.customerCountry || ''}
                disabled={updatingCountry || sending || !activeProduct}
                onChange={(e) => void handleCountryChange(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-900 disabled:opacity-50"
              >
                <option value="">Sin definir (se deducirá si dice ciudad/país)</option>
                {countryOptions.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-600 leading-snug">
                {!currentSimConv?.customerCountry
                  ? 'Sin país asignado: usará USD de la ficha ("Al inscribirte lo verás en tu moneda") o deducirá país si el cliente escribe ciudad/país.'
                  : matchedSimPrices.length > 0
                    ? `En product_prices: "${matchedSimPrices[0].displayText}"${isAmbiguousCurrencySymbol(matchedSimPrices[0].displayText) ? ` (${getCurrencyWords(matchedSimPrices[0].currency, matchedSimPrices[0].countryCode)})` : ''} — se cita directo.`
                    : `Sin precio en product_prices para ${formatCountryLabel(currentSimConv.customerCountry)} → usará USD de la ficha ("Al inscribirte lo verás en tu moneda").`}
              </p>
            </div>

            <dl className="space-y-1.5 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Nombre (customers.name)</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.customerName || 'Pendiente'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Ciudad (customers.city)</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.customerCity || 'Pendiente'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">País (customers.country)</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.customerCountry
                    ? formatCountryLabel(currentSimConv.customerCountry)
                    : 'Pendiente'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Estado comercial</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv
                    ? COMMERCIAL_STATUS_LABELS[currentSimConv.commercialStatus]
                    : 'Nuevo contacto'}
                </dd>
              </div>
              <div className="flex justify-between items-center gap-2">
                <dt className="text-slate-500">Ciclo de conversación</dt>
                <dd className="flex items-center gap-1.5 font-medium text-slate-900">
                  <span>
                    {currentSimConv?.lifecycleState
                      ? CONVERSATION_LIFECYCLE_LABELS[currentSimConv.lifecycleState]
                      : 'Activa'}
                  </span>
                  {currentSimConv && currentSimConv.lifecycleState !== 'compra_confirmada' && (
                    <button
                      type="button"
                      disabled={togglingLifecycle || sending}
                      onClick={() => void handleToggleSimulatorLifecycle()}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium border border-slate-200 rounded bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      {currentSimConv.lifecycleState === 'inactiva' ? (
                        <>
                          <RefreshCw className="w-3 h-3" />
                          Reactivar
                        </>
                      ) : (
                        <>
                          <Archive className="w-3 h-3" />
                          Cerrar temp.
                        </>
                      )}
                    </button>
                  )}
                </dd>
              </div>
              {currentSimConv?.customerMemory && (
                <>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Etapa consultiva</dt>
                    <dd className="font-medium text-slate-900 text-right">
                      {currentSimConv.customerMemory.salesStage
                        ? CONSULTATIVE_SALES_STAGE_LABELS[currentSimConv.customerMemory.salesStage] ||
                          currentSimConv.customerMemory.salesStage
                        : BUYING_STAGE_LABELS[currentSimConv.customerMemory.buyingStage] ||
                          currentSimConv.customerMemory.buyingStage}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Experiencia previa</dt>
                    <dd className="font-medium text-slate-900 text-right">
                      {currentSimConv.customerMemory.priorExperience
                        ? PRIOR_EXPERIENCE_LABELS[currentSimConv.customerMemory.priorExperience] ||
                          currentSimConv.customerMemory.priorExperience
                        : 'Aún no identificada'}
                    </dd>
                  </div>
                  {currentSimConv.customerMemory.motivation && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Motivación</dt>
                      <dd className="font-medium text-slate-900 text-right">
                        {currentSimConv.customerMemory.motivation}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Estado de seguimiento</dt>
                    <dd className="font-medium text-slate-900 text-right">
                      {currentSimConv.customerMemory.followupStatus
                        ? FOLLOWUP_TRACKING_LABELS[currentSimConv.customerMemory.followupStatus] ||
                          currentSimConv.customerMemory.followupStatus
                        : 'Sin seguimiento'}
                    </dd>
                  </div>
                </>
              )}
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Flujo de precio (price_flow)</dt>
                <dd className="font-mono font-medium text-slate-900">
                  {currentSimConv?.priceFlow || (settings?.priceFlow === 'direct' ? 'direct' : 'ask_first')}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Tarea intro_info</dt>
                <dd className="font-medium text-slate-900 text-right">
                  {currentIntroTask
                    ? TASK_STATUS_LABELS[currentIntroTask.status] || currentIntroTask.status
                    : 'Sin programar'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Enlace enviado</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.linkSent ? 'Sí' : 'No'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Atención humana</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.needsHuman ? 'Requerida' : 'No'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Opt-out</dt>
                <dd className="font-medium text-slate-900">
                  {currentSimConv?.optOut ? 'Sí (detenido)' : 'No'}
                </dd>
              </div>
              <div className="pt-2 border-t border-slate-100 space-y-1.5">
                <dt className="text-slate-500">Seguimientos programados (24h)</dt>
                {currentFollowupTasks.length === 0 ? (
                  <dd className="text-slate-400">Sin seguimientos activos</dd>
                ) : (
                  currentFollowupTasks.map((ft) => (
                    <dd
                      key={ft.id}
                      className="flex items-center justify-between gap-2 text-[11px] bg-slate-50 border border-slate-200 rounded px-2 py-1"
                    >
                      <span className="font-mono font-medium text-slate-800">{ft.taskType}</span>
                      <span className="text-slate-600 text-right">
                        {TASK_STATUS_LABELS[ft.status] || ft.status} ·{' '}
                        {new Date(ft.runAt).toLocaleString('es-PE', {
                          timeZone: settings?.quietHoursTimezone || 'America/Lima',
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </dd>
                  ))
                )}
              </div>
            </dl>
          </div>

          {lastInspection && (
            <div className="pt-4 border-t border-slate-100 space-y-2">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                {lastInspection.validatorPassed ? (
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                ) : (
                  <ShieldAlert className="w-4 h-4 text-rose-600" />
                )}
                <span>Auditoría de respuesta</span>
              </div>
              {lastInspection.isWelcomeMessage ? (
                <p className="text-xs font-mono text-emerald-700">
                  Bienvenida directa desde settings (0 llamadas a Gemini)
                </p>
              ) : (
                lastInspection.modelUsed && (
                  <p className="text-xs font-mono text-slate-600">
                    {lastInspection.isIntroInfoMessage
                      ? 'intro_info · '
                      : lastInspection.isFollowupMessage
                        ? `${lastInspection.followupType || 'followup'} · `
                        : ''}
                    Modelo usado: {lastInspection.modelUsed}
                  </p>
                )
              )}
              <p className="text-xs text-slate-600 leading-relaxed">
                {lastInspection.validatorPassed
                  ? lastInspection.regenerated
                    ? 'Aprobado tras 1 regeneración automática.'
                    : 'Aprobado en el primer intento.'
                  : 'No se envió respuesta automática al cliente.'}
              </p>
              {lastInspection.reasoning && (
                <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                  {lastInspection.reasoning}
                </p>
              )}
              {lastInspection.inboundImageAnalysis && (
                <div
                  className={`p-2.5 rounded-lg border text-xs space-y-1 ${
                    lastInspection.inboundImageAnalysis.isPaymentReceipt
                      ? 'bg-amber-50 border-amber-200 text-amber-950'
                      : 'bg-slate-50 border-slate-200 text-slate-800'
                  }`}
                >
                  <div className="font-semibold flex items-center justify-between gap-2">
                    <span>
                      Análisis multimodal:{' '}
                      {INBOUND_IMAGE_CATEGORY_LABELS[lastInspection.inboundImageAnalysis.category]}
                    </span>
                    <span className="text-[11px] font-normal">
                      {lastInspection.inboundImageAnalysis.isClear ? 'Nítida' : 'Poco clara'}
                    </span>
                  </div>
                  <p className="text-[11px] leading-snug">
                    {lastInspection.inboundImageAnalysis.summary}
                  </p>
                  {lastInspection.inboundImageAnalysis.isPaymentReceipt && (
                    <p className="text-[11px] font-medium text-amber-800">
                      Comprobante detectado: no confirma compra automáticamente; requiere verificación real en Hotmart.
                    </p>
                  )}
                </div>
              )}
              {lastInspection.ctaEnrollment && (
                <div className="rounded-lg overflow-hidden bg-white border border-emerald-200 space-y-0">
                  <div className="px-3 py-1.5 flex items-center gap-1.5 text-xs font-semibold text-emerald-900 bg-emerald-50/70 border-b border-emerald-200">
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    <span>Mensaje interactivo cta_url</span>
                  </div>
                  {lastInspection.ctaEnrollment.headerImageUrl && (
                    <img
                      src={lastInspection.ctaEnrollment.headerImageUrl}
                      alt="Encabezado de inscripción"
                      className="w-full max-h-36 object-cover border-b border-slate-100 bg-slate-50"
                    />
                  )}
                  <div className="p-3 space-y-1.5 text-xs">
                    <p className="text-slate-800 whitespace-pre-wrap">
                      {lastInspection.ctaEnrollment.bodyText}
                    </p>
                    {lastInspection.ctaEnrollment.footerText && (
                      <p className="text-[11px] text-slate-500">
                        {lastInspection.ctaEnrollment.footerText}
                      </p>
                    )}
                  </div>
                  <div className="border-t border-emerald-100 px-3 py-2 bg-slate-50 flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700">
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{lastInspection.ctaEnrollment.buttonDisplayText}</span>
                  </div>
                </div>
              )}
              {lastInspection.presentationMessages && lastInspection.presentationMessages.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-indigo-800">
                    Presentación en {lastInspection.presentationMessages.length} mensajes seguidos
                  </p>
                  {lastInspection.presentationMessages.map((step, idx) => (
                    <div
                      key={`pres-step-${idx}`}
                      className="p-2.5 rounded-lg bg-indigo-50/60 border border-indigo-200 space-y-1.5"
                    >
                      <p className="text-[11px] font-semibold text-indigo-900">
                        Mensaje {idx + 1}
                        {step.media
                          ? ` + imagen (${MEDIA_PURPOSE_LABELS[step.media.purpose]})`
                          : ''}
                      </p>
                      <p className="text-xs text-slate-700 whitespace-pre-wrap line-clamp-4">
                        {step.text}
                      </p>
                      {step.media && (
                        <div className="pt-1 flex items-center gap-2 text-[11px] text-emerald-800">
                          <img
                            src={step.media.imageUrl}
                            alt={step.media.title}
                            className="w-10 h-10 rounded object-cover border border-emerald-200 bg-white shrink-0"
                          />
                          <div className="min-w-0">
                            <p className="font-medium truncate">{step.media.title}</p>
                            <p className="text-slate-600 truncate">
                              Caption: {step.media.caption.trim() || '(sin caption)'}
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {(() => {
                if (
                  lastInspection.presentationMessages &&
                  lastInspection.presentationMessages.length > 0
                ) {
                  return null;
                }
                const inspectionImages =
                  lastInspection.selectedMediaItems && lastInspection.selectedMediaItems.length > 0
                    ? lastInspection.selectedMediaItems
                    : lastInspection.selectedMedia
                      ? [lastInspection.selectedMedia]
                      : [];
                if (inspectionImages.length === 0) return null;
                return (
                  <div className="space-y-2">
                    {inspectionImages.map((img, idx) => (
                      <div
                        key={`${img.mediaId}-${idx}`}
                        className="p-3 rounded-lg bg-emerald-50/70 border border-emerald-200 space-y-2"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-900">
                          <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            Imagen {inspectionImages.length > 1 ? `${idx + 1} ` : ''}que se enviaría ({MEDIA_PURPOSE_LABELS[img.purpose]})
                          </span>
                        </div>
                        <img
                          src={img.imageUrl}
                          alt={img.title}
                          className="max-h-36 w-auto rounded-lg border border-emerald-200 object-cover bg-white"
                        />
                        <p className="text-xs font-medium text-slate-900">{img.title}</p>
                        <p className="text-xs text-slate-700 whitespace-pre-wrap">
                          <span className="font-semibold">Caption exacto: </span>
                          {img.caption.trim() || '(Vacío — se envía solo la imagen sin texto)'}
                        </p>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {(technicalError ||
          latestSimAlert ||
          hasUnansweredSimInbound ||
          (lastInspection && lastInspection.attemptsLog.some((a) => !a.ok))) && (
          <div className="bg-white border border-rose-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-rose-800">
                <Terminal className="w-4 h-4 shrink-0" />
                <h3 className="text-xs font-semibold">
                  Diagnóstico técnico (solo visible para ti)
                </h3>
              </div>
              {(latestSimAlert?.recoveryStatus === 'retrying' ||
                latestSimAlert?.recoveryStatus === 'pending' ||
                latestSimAlert?.recoveryStatus === 'failed' ||
                hasUnansweredSimInbound) && (
                <button
                  type="button"
                  disabled={retryingAdmin || sending}
                  onClick={() => void handleAdminRetryResponse(latestSimAlert?.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  {retryingAdmin ? 'Reintentando...' : 'Reintentar (admin)'}
                </button>
              )}
            </div>
            {latestSimAlert && (() => {
              const totalAtt =
                latestSimAlert.totalAttempts ?? Math.max(1, latestSimAlert.retryCount);
              const primaryAtt =
                typeof latestSimAlert.primaryAttempts === 'number'
                  ? latestSimAlert.primaryAttempts
                  : totalAtt;
              const fallbackAtt =
                typeof latestSimAlert.fallbackAttempts === 'number'
                  ? latestSimAlert.fallbackAttempts
                  : 0;
              const cyclesUsed = latestSimAlert.recoveryCycles ?? 0;
              const cyclesMax =
                latestSimAlert.maxRecoveryCycles ?? latestSimAlert.maxBackgroundRetries ?? 4;
              const hasPending =
                typeof latestSimAlert.hasPendingMessage === 'boolean'
                  ? latestSimAlert.hasPendingMessage
                  : latestSimAlert.recoveryStatus === 'pending' ||
                    latestSimAlert.recoveryStatus === 'retrying' ||
                    latestSimAlert.recoveryStatus === 'failed' ||
                    hasUnansweredSimInbound;
              const msgStateLabel =
                latestSimAlert.messageState === 'entregado' ||
                latestSimAlert.recoveryStatus === 'recovered'
                  ? 'Entregado'
                  : latestSimAlert.messageState === 'resuelto' ||
                      latestSimAlert.recoveryStatus === 'resolved'
                    ? 'Resuelto'
                    : latestSimAlert.messageState === 'fallido_en_espera' ||
                        latestSimAlert.recoveryStatus === 'failed'
                      ? 'Fallido en espera'
                      : latestSimAlert.messageState === 'en_recuperacion' ||
                          latestSimAlert.recoveryStatus === 'retrying'
                        ? 'En recuperación'
                        : 'Pendiente';
              const nextRetrySec = latestSimAlert.nextRetryAt
                ? Math.max(0, Math.ceil((Date.parse(latestSimAlert.nextRetryAt) - Date.now()) / 1000))
                : null;
              return (
                <div
                  className={`p-2.5 rounded-lg border text-xs space-y-1 ${
                    latestSimAlert.recoveryStatus === 'recovered' ||
                    latestSimAlert.recoveryStatus === 'resolved'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : latestSimAlert.recoveryStatus === 'failed'
                        ? 'bg-rose-50 border-rose-200 text-rose-900'
                        : 'bg-amber-50 border-amber-200 text-amber-950'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 font-semibold">
                    <span>Estado del mensaje: {msgStateLabel}</span>
                    <div className="flex items-center gap-1.5">
                      {latestSimAlert.isStalled && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px]">
                          Bloqueado &gt;10m
                        </span>
                      )}
                      {latestSimAlert.errorCode && (
                        <span className="font-mono">HTTP {latestSimAlert.errorCode}</span>
                      )}
                    </div>
                  </div>
                  <p className="text-[11px] font-mono">
                    Total intentos: {totalAtt} · Principal ({latestSimAlert.primaryModel || settings?.primaryGeminiModel || 'principal'}): {primaryAtt} · Alternativo ({latestSimAlert.fallbackModel || settings?.fallbackGeminiModel || 'alternativo'}): {fallbackAtt}
                  </p>
                  <p className="text-[11px]">
                    Ciclos de recuperación:{' '}
                    <span className="font-mono font-medium">
                      {cyclesUsed} / {cyclesMax}
                    </span>
                    {nextRetrySec !== null &&
                    (latestSimAlert.recoveryStatus === 'pending' ||
                      latestSimAlert.recoveryStatus === 'retrying' ||
                      latestSimAlert.recoveryStatus === 'failed')
                      ? ` · Próximo intento: ${nextRetrySec > 0 ? `en ${nextRetrySec}s` : 'listo'}`
                      : ''}{' '}
                    · Mensaje pendiente: {hasPending ? 'Sí (en cola)' : 'No'} · Vista cliente limpia (0 mensajes de error).
                  </p>
                </div>
              );
            })()}
            {technicalError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs font-mono text-rose-900 break-words">
                <div className="flex items-center gap-1.5 font-sans font-semibold mb-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Error detectado (oculto al cliente)
                </div>
                {technicalError}
              </div>
            )}
            {lastInspection && lastInspection.attemptsLog.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[11px] font-medium text-slate-600">
                  Intentos de Gemini ejecutados:
                </p>
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  {lastInspection.attemptsLog.map((att, idx) => (
                    <div
                      key={`${att.model}-${att.attempt}-${idx}`}
                      className="text-[11px] font-mono p-2 rounded bg-slate-50 border border-slate-200 text-slate-700"
                    >
                      {att.model} · intento #{att.attempt} ·{' '}
                      {att.ok ? 'OK' : `ERR ${att.statusCode || ''}`}
                      {att.error ? ` — ${att.error.slice(0, 120)}` : ''}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
};
