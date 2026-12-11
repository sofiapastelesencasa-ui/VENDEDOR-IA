import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  RefreshCw,
} from 'lucide-react';
import {
  DEFAULT_STYLE_GUIDE,
  type GeminiErrorAlertRecord,
  type GeminiMessageDeliveryState,
  type GeminiRecoveryStatus,
  type IntegrationsStatusResponse,
  type PlatformSettings,
  type PriceFlowSetting,
  type ResponseTimingRecord,
  type ResponseTimingStep,
} from '../../shared/types.ts';
import {
  fetchIntegrationsStatus,
  resolveRecoveryAlert,
  retryRecoveryAlert,
  updateSettings,
} from '../lib/apiClient.ts';

interface IntegrationsViewProps {
  settings: PlatformSettings | null;
  supabaseReady: boolean;
  responseTimings: ResponseTimingRecord[];
  geminiErrorAlerts?: GeminiErrorAlertRecord[];
  onRefresh: () => Promise<void>;
}

const PRIMARY_MODEL_OPTIONS = [
  {
    value: 'gemini-3.1-flash-lite',
    label: 'gemini-3.1-flash-lite (Modelo exclusivo activo)',
  },
];

const STEP_LABELS: Record<ResponseTimingStep, string> = {
  debounce: 'Agrupación',
  dbRead: 'Base de datos',
  gemini: 'Gemini',
  validator: 'Validador',
  retries: 'Reintentos',
  whatsappSend: 'WhatsApp',
};

function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.00 s';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatCountdownUntil(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '—';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '—';
  const diffSec = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'Listo ahora';
  if (diffSec < 60) return `en ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `en ${mins}m ${secs.toString().padStart(2, '0')}s`;
}

function resolveAlertMessageState(alert: GeminiErrorAlertRecord): {
  key: GeminiMessageDeliveryState;
  label: string;
  badgeClass: string;
} {
  const key: GeminiMessageDeliveryState =
    alert.messageState ||
    (alert.recoveryStatus === 'recovered'
      ? 'entregado'
      : alert.recoveryStatus === 'resolved'
        ? 'resuelto'
        : alert.recoveryStatus === 'failed'
          ? alert.hasPendingMessage === false
            ? 'resuelto'
            : 'fallido_en_espera'
          : alert.recoveryStatus === 'retrying'
            ? 'en_recuperacion'
            : 'pendiente');

  if (key === 'entregado') {
    return {
      key,
      label: 'Entregado',
      badgeClass: 'bg-emerald-100 text-emerald-800',
    };
  }
  if (key === 'resuelto') {
    return {
      key,
      label: 'Resuelto',
      badgeClass: 'bg-slate-100 text-slate-700',
    };
  }
  if (key === 'fallido_en_espera') {
    return {
      key,
      label: 'Fallido en espera',
      badgeClass: 'bg-rose-100 text-rose-800',
    };
  }
  if (key === 'en_recuperacion') {
    return {
      key,
      label: 'En recuperación',
      badgeClass: 'bg-amber-100 text-amber-900',
    };
  }
  return {
    key,
    label: 'Pendiente',
    badgeClass: 'bg-amber-100 text-amber-900',
  };
}

const DEFAULT_WELCOME_TEMPLATE = `HOLA 👋🏻, GRACIAS POR COMUNICARTE. 💕

Soy el asistente virtual de María Gutierrez 🤝

Antes de continuar, cuéntame:

▪️ ¿Cuál es tu nombre?
▪️ ¿Desde qué ciudad nos escribes?

Con gusto te brindaré toda la información. 😊`;

const GRANT_SQL_SNIPPET = `GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.products, public.customers, public.conversations, public.messages, public.processed_messages, public.settings, public.scheduled_tasks, public.product_media, public.media_sends TO service_role;`;

export const IntegrationsView: React.FC<IntegrationsViewProps> = ({
  settings,
  supabaseReady,
  responseTimings,
  geminiErrorAlerts = [],
  onRefresh,
}) => {
  const [status, setStatus] = useState<IntegrationsStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedSql, setCopiedSql] = useState(false);

  const [copiedPriceFlowSql, setCopiedPriceFlowSql] = useState(false);
  const [alertActionBusyId, setAlertActionBusyId] = useState<string | null>(null);
  const [alertActionFeedback, setAlertActionFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);

  const [sellerName, setSellerName] = useState<string>(settings?.sellerName || 'María');
  const [priceFlow, setPriceFlow] = useState<PriceFlowSetting>(settings?.priceFlow || 'ask_first');
  const [welcomeMessage, setWelcomeMessage] = useState<string>(
    settings?.welcomeMessage || DEFAULT_WELCOME_TEMPLATE,
  );
  const [styleGuide, setStyleGuide] = useState<string>(
    settings?.styleGuide || DEFAULT_STYLE_GUIDE,
  );
  const [debounceVal, setDebounceVal] = useState<number>(settings?.debounceSeconds || 6);
  const [introDelayMinutes, setIntroDelayMinutes] = useState<number>(
    settings?.introDelayMinutes || 5,
  );
  const [followup1Hours, setFollowup1Hours] = useState<number>(settings?.followup1Hours ?? 6);
  const [followup2Hours, setFollowup2Hours] = useState<number>(settings?.followup2Hours ?? 12);
  const [followup3Hours, setFollowup3Hours] = useState<number>(settings?.followup3Hours ?? 24);
  const [followup4Hours, setFollowup4Hours] = useState<number>(settings?.followup4Hours ?? 48);
  const [maxFollowups, setMaxFollowups] = useState<number>(settings?.maxFollowups ?? 4);
  const [quietHoursStart, setQuietHoursStart] = useState<string>(
    settings?.quietHoursStart || '21:00',
  );
  const [quietHoursEnd, setQuietHoursEnd] = useState<string>(settings?.quietHoursEnd || '08:00');
  const [quietHoursTimezone, setQuietHoursTimezone] = useState<string>(
    settings?.quietHoursTimezone || 'America/Lima',
  );
  const [primaryModel, setPrimaryModel] = useState<string>('gemini-3.1-flash-lite');
  const [fallbackModel, setFallbackModel] = useState<string>('');
  const [maxAttemptsPerModel, setMaxAttemptsPerModel] = useState<number>(
    settings?.maxAttemptsPerModel ?? 2,
  );
  const [maxRecoveryCycles, setMaxRecoveryCycles] = useState<number>(
    settings?.maxRecoveryCycles ?? 4,
  );
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [isEditingSettings, setIsEditingSettings] = useState(false);

  const hasActiveCountdown = geminiErrorAlerts.some(
    (a) =>
      Boolean(a.nextRetryAt) &&
      (a.recoveryStatus === 'pending' ||
        a.recoveryStatus === 'retrying' ||
        a.recoveryStatus === 'failed'),
  );

  useEffect(() => {
    if (!hasActiveCountdown) return;
    setNowTickMs(Date.now());
    const id = setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActiveCountdown]);

  useEffect(() => {
    if (!settings || isEditingSettings) return;
    setSellerName(settings.sellerName || 'María');
    setPriceFlow(settings.priceFlow || 'ask_first');
    setWelcomeMessage(settings.welcomeMessage || DEFAULT_WELCOME_TEMPLATE);
    setStyleGuide(settings.styleGuide || DEFAULT_STYLE_GUIDE);
    setDebounceVal(settings.debounceSeconds);
    setIntroDelayMinutes(settings.introDelayMinutes || 5);
    setFollowup1Hours(settings.followup1Hours ?? 6);
    setFollowup2Hours(settings.followup2Hours ?? 12);
    setFollowup3Hours(settings.followup3Hours ?? 24);
    setFollowup4Hours(settings.followup4Hours ?? 48);
    setMaxFollowups(settings.maxFollowups ?? 4);
    setQuietHoursStart(settings.quietHoursStart || '21:00');
    setQuietHoursEnd(settings.quietHoursEnd || '08:00');
    setQuietHoursTimezone(settings.quietHoursTimezone || 'America/Lima');
    setPrimaryModel('gemini-3.1-flash-lite');
    setFallbackModel('');
    setMaxAttemptsPerModel(settings.maxAttemptsPerModel ?? 2);
    setMaxRecoveryCycles(settings.maxRecoveryCycles ?? 4);
  }, [settings, isEditingSettings]);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchIntegrationsStatus();
      setStatus(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No se pudo consultar el estado de integraciones.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleCopyWebhook = async () => {
    if (!status?.webhookUrl) return;
    await navigator.clipboard.writeText(status.webhookUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCopyGrantSql = async () => {
    await navigator.clipboard.writeText(GRANT_SQL_SNIPPET);
    setCopiedSql(true);
    setTimeout(() => setCopiedSql(false), 2000);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setSettingsFeedback(null);
    try {
      await updateSettings({
        sellerName: sellerName.trim() || 'María',
        priceFlow,
        welcomeMessage,
        styleGuide,
        debounceSeconds: debounceVal,
        introDelayMinutes,
        followup1Hours,
        followup2Hours,
        followup3Hours,
        followup4Hours,
        maxFollowups,
        quietHoursStart,
        quietHoursEnd,
        quietHoursTimezone,
        primaryGeminiModel: 'gemini-3.1-flash-lite',
        fallbackGeminiModel: '',
        maxAttemptsPerModel,
        maxRecoveryCycles,
        sendFallbackWaitMessage: false,
      });
      setIsEditingSettings(false);
      await onRefresh();
      setSettingsFeedback({
        type: 'ok',
        text: 'Configuración de bienvenida, flujo de precio, seguimientos y Gemini guardada en Supabase PostgreSQL.',
      });
    } catch (err) {
      setSettingsFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo guardar la configuración.',
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRetryAlert = async (alertId: string) => {
    setAlertActionBusyId(alertId);
    setAlertActionFeedback(null);
    try {
      const res = await retryRecoveryAlert(alertId);
      await onRefresh();
      setAlertActionFeedback({
        type: res.ok ? 'ok' : 'err',
        text: res.reason,
      });
    } catch (err) {
      setAlertActionFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error ejecutando reintento manual.',
      });
    } finally {
      setAlertActionBusyId(null);
    }
  };

  const handleResolveAlert = async (alertId: string) => {
    setAlertActionBusyId(alertId);
    setAlertActionFeedback(null);
    try {
      await resolveRecoveryAlert(alertId);
      await onRefresh();
      setAlertActionFeedback({
        type: 'ok',
        text: 'Alerta marcada como resuelta.',
      });
    } catch (err) {
      setAlertActionFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error resolviendo alerta.',
      });
    } finally {
      setAlertActionBusyId(null);
    }
  };

  const canEditSettings = Boolean(status?.supabaseConnected) && supabaseReady;

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Live Supabase Connection Verification Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3">
            <Database className="w-5 h-5 text-slate-700 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Conexión del servidor con Supabase (PostgreSQL)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                El servidor lee <span className="font-mono text-slate-700">SUPABASE_URL</span> y{' '}
                <span className="font-mono text-slate-700">SUPABASE_SERVICE_ROLE_KEY</span> y verifica acceso directo a tus tablas en PostgreSQL.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadStatus()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Probar conexión
          </button>
        </div>

        {status && (
          <div
            className={`p-3.5 rounded-lg border text-xs flex flex-col gap-2 ${
              status.supabaseConnected
                ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-950'
            }`}
          >
            <div className="flex items-center gap-2 font-semibold">
              {status.supabaseConnected ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Conexión correcta: el servidor consulta y escribe en Supabase PostgreSQL.</span>
                </>
              ) : (
                <>
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                  <span>
                    {status.supabaseNeedsGrantSql
                      ? 'Permisos pendientes en Supabase para service_role'
                      : 'Conexión pendiente o fallida con Supabase'}
                  </span>
                </>
              )}
            </div>

            {!status.supabaseConnected && status.supabaseConnectionError && (
              <p className="text-amber-900 leading-relaxed">
                {status.supabaseConnectionError}
              </p>
            )}

            {!status.supabaseConnected && status.supabaseNeedsGrantSql && (
              <div className="mt-1 space-y-2">
                <p className="text-amber-900">
                  Ejecuta este SQL en el SQL Editor de Supabase para permitir que el servidor use{' '}
                  <span className="font-mono">service_role</span> con RLS activo:
                </p>
                <div className="relative">
                  <pre className="p-3 bg-white border border-amber-200 rounded-lg font-mono text-[11px] text-slate-800 overflow-x-auto">
                    {GRANT_SQL_SNIPPET}
                  </pre>
                  <button
                    type="button"
                    onClick={() => void handleCopyGrantSql()}
                    className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800"
                  >
                    {copiedSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedSql ? 'SQL copiado' : 'Copiar SQL de permisos'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {status?.supabaseConnected && status.supabaseNeedsPriceFlowSql && (
          <div className="p-3.5 rounded-lg border bg-amber-50 border-amber-200 text-xs text-amber-950 space-y-2">
            <div className="flex items-center gap-2 font-semibold">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>Columna opcional conversations.price_flow pendiente en Supabase</span>
            </div>
            <p className="text-amber-900 leading-relaxed">
              Actualmente el modo de precio por conversación se guarda con respaldo automático en <span className="font-mono">settings</span>. Para guardarlo también directamente en <span className="font-mono">conversations.price_flow</span>, ejecuta en el SQL Editor:
            </p>
            <pre className="p-2.5 bg-white border border-amber-200 rounded-lg font-mono text-[11px] text-slate-800 overflow-x-auto">
              ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS price_flow text;
            </pre>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(
                  'ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS price_flow text;',
                );
                setCopiedPriceFlowSql(true);
                setTimeout(() => setCopiedPriceFlowSql(false), 2000);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800"
            >
              {copiedPriceFlowSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedPriceFlowSql ? 'SQL copiado' : 'Copiar SQL de price_flow'}
            </button>
          </div>
        )}
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-5">
        <h2 className="text-base font-semibold text-slate-900 mb-1">
          Identidad, mensaje de bienvenida y motor Gemini
        </h2>
        <p className="text-xs text-slate-500 mb-5">
          El mensaje de bienvenida se envía automáticamente sin llamar a Gemini cuando un cliente escribe por primera vez. El motor principal usa{' '}
          <span className="font-mono text-slate-700">{primaryModel}</span> con máximo{' '}
          <span className="font-mono text-slate-700">{maxAttemptsPerModel}</span> intentos por modelo en cada ejecución antes de cambiar al respaldo o pasar a recuperación progresiva en segundo plano.
        </p>

        {!canEditSettings ? (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
            Configuración pendiente: verifica arriba que la conexión con Supabase esté activa para editar estos ajustes en la tabla <span className="font-mono">settings</span>.
          </div>
        ) : (
          <form
            onSubmit={handleSaveSettings}
            onFocusCapture={() => setIsEditingSettings(true)}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="seller-name"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Nombre del vendedor virtual (<span className="font-mono">seller_name</span>)
                </label>
                <input
                  id="seller-name"
                  type="text"
                  value={sellerName}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setSellerName(e.target.value);
                  }}
                  placeholder="María"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                />
                <p className="mt-1 text-xs text-slate-500">
                  La IA se presenta como asistente virtual de este vendedor y es honesta si preguntan si es un bot.
                </p>
              </div>

              <div>
                <label
                  htmlFor="intro-delay-minutes"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Espera antes de info automática (<span className="font-mono">intro_delay_minutes</span>)
                </label>
                <input
                  id="intro-delay-minutes"
                  type="number"
                  min={1}
                  max={1440}
                  value={introDelayMinutes}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setIntroDelayMinutes(Number(e.target.value));
                  }}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Minutos tras la bienvenida sin respuesta para enviar el resumen automático (<span className="font-mono">intro_info</span>). Por defecto: 5.
                </p>
              </div>

              <div>
                <label
                  htmlFor="debounce-seconds"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Agrupación de mensajes seguidos (segundos)
                </label>
                <input
                  id="debounce-seconds"
                  type="number"
                  min={1}
                  max={30}
                  value={debounceVal}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setDebounceVal(Number(e.target.value));
                  }}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Máximo de espera (por defecto 6 s). Si el mensaje llega completo, responde en ~1.5 s sin agotar toda la ventana.
                </p>
              </div>

              <div>
                <label
                  htmlFor="price-flow"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Flujo del precio (<span className="font-mono">price_flow</span>)
                </label>
                <select
                  id="price-flow"
                  value={priceFlow}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setPriceFlow(e.target.value as PriceFlowSetting);
                  }}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white text-slate-900"
                >
                  <option value="ask_first">Preguntar primero (ask_first — por defecto)</option>
                  <option value="direct">Mostrar directo en presentación (direct)</option>
                  <option value="alternar">Alternar al azar 50/50 para comparar A/B (alternar)</option>
                </select>
                <p className="mt-1 text-xs text-slate-500">
                  Cada nueva conversación guarda el modo asignado (<span className="font-mono">ask_first</span> o <span className="font-mono">direct</span>) para compararlos en el Dashboard.
                </p>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-100 space-y-3">
              <div>
                <h3 className="text-xs font-semibold text-slate-900">
                  Seguimientos automáticos progresivos y horario tranquilo
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Si un cliente deja de responder, la IA envía seguimientos progresivos según los tiempos configurados. Si caen dentro del horario tranquilo, se programan en el horario permitido más cercano.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                <div>
                  <label
                    htmlFor="followup-1-hours"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Seguimiento 1 (<span className="font-mono">followup_1</span>)
                  </label>
                  <input
                    id="followup-1-hours"
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={168}
                    value={followup1Hours}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setFollowup1Hours(Number(e.target.value));
                    }}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">Horas de inactividad (def: 6)</p>
                </div>

                <div>
                  <label
                    htmlFor="followup-2-hours"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Seguimiento 2 (<span className="font-mono">followup_2</span>)
                  </label>
                  <input
                    id="followup-2-hours"
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={168}
                    value={followup2Hours}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setFollowup2Hours(Number(e.target.value));
                    }}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">Horas de inactividad (def: 12)</p>
                </div>

                <div>
                  <label
                    htmlFor="followup-3-hours"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Seguimiento 3 (<span className="font-mono">followup_3</span>)
                  </label>
                  <input
                    id="followup-3-hours"
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={168}
                    value={followup3Hours}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setFollowup3Hours(Number(e.target.value));
                    }}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">Horas de inactividad (def: 24)</p>
                </div>

                <div>
                  <label
                    htmlFor="followup-4-hours"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Seguimiento 4 (<span className="font-mono">followup_4</span>)
                  </label>
                  <input
                    id="followup-4-hours"
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={168}
                    value={followup4Hours}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setFollowup4Hours(Number(e.target.value));
                    }}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">Horas de inactividad (def: 48)</p>
                </div>

                <div>
                  <label
                    htmlFor="max-followups"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Máximo (<span className="font-mono">max_followups</span>)
                  </label>
                  <select
                    id="max-followups"
                    value={maxFollowups}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setMaxFollowups(Number(e.target.value));
                    }}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg bg-white text-slate-900"
                  >
                    <option value={0}>0 (Desactivado)</option>
                    <option value={1}>1 seguimiento</option>
                    <option value={2}>2 seguimientos</option>
                    <option value={3}>3 seguimientos</option>
                    <option value={4}>4 seguimientos</option>
                  </select>
                  <p className="mt-1 text-[11px] text-slate-500">Límite por silencio (def: 4)</p>
                </div>
              </div>

                <div>
                  <label
                    htmlFor="quiet-start"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Inicio horario tranquilo
                  </label>
                  <input
                    id="quiet-start"
                    type="time"
                    value={quietHoursStart}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setQuietHoursStart(e.target.value);
                    }}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label
                    htmlFor="quiet-end"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Fin horario tranquilo
                  </label>
                  <input
                    id="quiet-end"
                    type="time"
                    value={quietHoursEnd}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setQuietHoursEnd(e.target.value);
                    }}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label
                    htmlFor="quiet-tz"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Zona horaria IANA
                  </label>
                  <input
                    id="quiet-tz"
                    type="text"
                    value={quietHoursTimezone}
                    onChange={(e) => {
                      setIsEditingSettings(true);
                      setQuietHoursTimezone(e.target.value);
                    }}
                    placeholder="America/Lima"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              </div>
            </div>

            <div>
              <label
                htmlFor="welcome-message"
                className="text-xs font-semibold text-slate-800 block mb-1.5"
              >
                Mensaje de bienvenida automático (<span className="font-mono">welcome_message</span>)
              </label>
              <textarea
                id="welcome-message"
                rows={7}
                value={welcomeMessage}
                onChange={(e) => {
                  setIsEditingSettings(true);
                  setWelcomeMessage(e.target.value);
                }}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
              />
              <p className="mt-1 text-xs text-slate-500">
                Se envía tal cual en el primer mensaje de cada cliente sin consumir Gemini. Al responder con nombre y ciudad, se guardan en <span className="font-mono">customers.name</span> y <span className="font-mono">customers.city</span>.
              </p>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label
                  htmlFor="style-guide"
                  className="text-xs font-semibold text-slate-800"
                >
                  Guía de estilo de respuestas IA (<span className="font-mono">style_guide</span>)
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setIsEditingSettings(true);
                    setStyleGuide(DEFAULT_STYLE_GUIDE);
                  }}
                  className="text-xs font-medium text-emerald-700 hover:text-emerald-800"
                >
                  Restaurar guía base
                </button>
              </div>
              <textarea
                id="style-guide"
                rows={14}
                value={styleGuide}
                onChange={(e) => {
                  setIsEditingSettings(true);
                  setStyleGuide(e.target.value);
                }}
                className="w-full px-3 py-2 text-xs leading-relaxed border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
              />
              <p className="mt-1 text-xs text-slate-500">
                Se inyecta en las instrucciones del sistema de cada respuesta de Gemini (incluyendo <span className="font-mono">intro_info</span>, respuestas puntuales, objeciones y cierre). Puedes ajustarla aquí sin tocar código.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="primary-model"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Modelo principal de Gemini (<span className="font-mono">primary_gemini_model</span>)
                </label>
                <select
                  id="primary-model"
                  value={primaryModel}
                  disabled
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-slate-50 text-slate-900"
                >
                  {PRIMARY_MODEL_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-slate-500">
                  Modelo exclusivo configurado para todas las generaciones (razonamiento mínimo, sin sustituciones automáticas).
                </p>
              </div>

              <div>
                <label
                  htmlFor="fallback-model"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Modelo alternativo (<span className="font-mono">fallback_gemini_model</span>)
                </label>
                <input
                  id="fallback-model"
                  type="text"
                  readOnly
                  value="Desactivado — solo gemini-3.1-flash-lite"
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-slate-50 text-slate-600"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Sin cambios automáticos a otros modelos ante 503/429; los reintentos y recuperación mantienen exclusivamente gemini-3.1-flash-lite.
                </p>
              </div>
              <div>
                <label
                  htmlFor="max-attempts-per-model"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Máx. intentos por modelo (<span className="font-mono">max_attempts_per_model</span>)
                </label>
                <input
                  id="max-attempts-per-model"
                  type="number"
                  min={1}
                  max={5}
                  value={maxAttemptsPerModel}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setMaxAttemptsPerModel(Number(e.target.value));
                  }}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Máximo de intentos consecutivos por modelo en cada ciclo (1 a 5; recomendado: 2).
                </p>
              </div>

              <div>
                <label
                  htmlFor="max-recovery-cycles"
                  className="text-xs font-semibold text-slate-800 block mb-1.5"
                >
                  Ciclos en segundo plano (<span className="font-mono">max_recovery_cycles</span>)
                </label>
                <input
                  id="max-recovery-cycles"
                  type="number"
                  min={1}
                  max={10}
                  value={maxRecoveryCycles}
                  onChange={(e) => {
                    setIsEditingSettings(true);
                    setMaxRecoveryCycles(Number(e.target.value));
                  }}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Ciclos con espera progresiva (15s, 30s, 60s, 120s) antes de pausar en espera (def: 4).
                </p>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100">
              <div className="p-3.5 rounded-lg bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950 space-y-1">
                <p className="font-semibold">
                  Recuperación automática y silenciosa de Gemini (activa)
                </p>
                <p className="text-emerald-900 leading-relaxed">
                  Si Gemini presenta errores temporales (429, 500, 502, 503 o 504), el sistema ejecuta hasta {maxAttemptsPerModel} intentos por modelo (1s, 2s y Retry-After) + respaldo y, si ambos fallan, mantiene el mensaje pendiente con hasta {maxRecoveryCycles} ciclos progresivos (15s, 30s, 60s, 120s). Al alcanzar el límite pausa la generación, verifica disponibilidad y entrega una sola vez cuando Gemini vuelve.
                </p>
              </div>
            </div>

            {settingsFeedback && (
              <p
                className={`text-xs rounded-lg p-2.5 border ${
                  settingsFeedback.type === 'ok'
                    ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                    : 'text-rose-800 bg-rose-50 border-rose-200'
                }`}
              >
                {settingsFeedback.text}
              </p>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingSettings}
                className="px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {savingSettings ? 'Guardando...' : 'Guardar configuración'}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Admin-only Gemini error log & silent background recovery monitor */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Registro de errores y recuperación de Gemini (Solo Admin)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Errores temporales detectados, reintentos silenciosos y alertas para el administrador. Ninguno de estos errores se muestra al cliente.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Actualizar alertas
          </button>
        </div>

        <div className="p-5 space-y-4">
          {(() => {
            const retryingCount = geminiErrorAlerts.filter(
              (a) => a.recoveryStatus === 'pending' || a.recoveryStatus === 'retrying',
            ).length;
            const recoveredCount = geminiErrorAlerts.filter(
              (a) => a.recoveryStatus === 'recovered',
            ).length;
            const failedCount = geminiErrorAlerts.filter(
              (a) => a.recoveryStatus === 'failed',
            ).length;
            const pendingMsgsCount = geminiErrorAlerts.filter((a) =>
              typeof a.hasPendingMessage === 'boolean'
                ? a.hasPendingMessage
                : a.recoveryStatus === 'pending' || a.recoveryStatus === 'retrying',
            ).length;
            const stalledCount = geminiErrorAlerts.filter((a) => Boolean(a.isStalled)).length;

            const STATUS_LABELS: Record<GeminiRecoveryStatus, string> = {
              pending: 'Pendiente',
              retrying: 'Reintentando',
              recovered: 'Recuperado',
              failed: 'Fallido',
              resolved: 'Resuelto',
            };

            return (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[11px] text-slate-500">En recuperación</p>
                    <p className="text-sm font-semibold font-mono text-amber-800 mt-0.5">
                      {retryingCount}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[11px] text-slate-500">Mensajes pendientes</p>
                    <p
                      className={`text-sm font-semibold font-mono mt-0.5 ${
                        stalledCount > 0 ? 'text-rose-700' : 'text-slate-900'
                      }`}
                    >
                      {pendingMsgsCount}
                      {stalledCount > 0 ? ` (${stalledCount} bloqueado)` : ''}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[11px] text-slate-500">Recuperados automáticamente</p>
                    <p className="text-sm font-semibold font-mono text-emerald-700 mt-0.5">
                      {recoveredCount}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[11px] text-slate-500">Fallidos (requieren revisión)</p>
                    <p
                      className={`text-sm font-semibold font-mono mt-0.5 ${
                        failedCount > 0 ? 'text-rose-700' : 'text-slate-900'
                      }`}
                    >
                      {failedCount}
                    </p>
                  </div>
                </div>

                {alertActionFeedback && (
                  <p
                    className={`text-xs rounded-lg p-2.5 border ${
                      alertActionFeedback.type === 'ok'
                        ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                        : 'text-rose-800 bg-rose-50 border-rose-200'
                    }`}
                  >
                    {alertActionFeedback.text}
                  </p>
                )}

                {geminiErrorAlerts.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Sin errores de Gemini registrados. Todas las respuestas se han generado normalmente.
                  </p>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-lg">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-[11px] text-slate-600">
                          <th className="py-2 px-2.5 font-semibold">Fecha/Hora</th>
                          <th className="py-2 px-2.5 font-semibold">Desglose de intentos</th>
                          <th className="py-2 px-2.5 font-semibold">Ciclos / Próximo intento</th>
                          <th className="py-2 px-2.5 font-semibold">Último error</th>
                          <th className="py-2 px-2.5 font-semibold">Conversación / Pendiente</th>
                          <th className="py-2 px-2.5 font-semibold">Estado del mensaje</th>
                          <th className="py-2 px-2.5 font-semibold text-right">Acciones</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {geminiErrorAlerts.slice(0, 30).map((alert) => {
                          const busy = alertActionBusyId === alert.id;
                          const canAct =
                            alert.recoveryStatus === 'pending' ||
                            alert.recoveryStatus === 'retrying' ||
                            alert.recoveryStatus === 'failed';
                          const primaryAtt =
                            typeof alert.primaryAttempts === 'number'
                              ? alert.primaryAttempts
                              : Math.max(0, alert.retryCount);
                          const fallbackAtt =
                            typeof alert.fallbackAttempts === 'number'
                              ? alert.fallbackAttempts
                              : 0;
                          const totalAttempts =
                            typeof alert.totalAttempts === 'number' && alert.totalAttempts > 0
                              ? alert.totalAttempts
                              : Math.max(1, primaryAtt + fallbackAtt, alert.retryCount);
                          const cyclesUsed =
                            typeof alert.recoveryCycles === 'number' ? alert.recoveryCycles : 0;
                          const cyclesMax =
                            alert.maxRecoveryCycles ?? alert.maxBackgroundRetries ?? 4;
                          const hasPending =
                            typeof alert.hasPendingMessage === 'boolean'
                              ? alert.hasPendingMessage
                              : alert.recoveryStatus === 'pending' ||
                                alert.recoveryStatus === 'retrying' ||
                                alert.recoveryStatus === 'failed';
                          const msgState = resolveAlertMessageState(alert);
                          const nextCountdown = formatCountdownUntil(alert.nextRetryAt, nowTickMs);
                          const primaryName = alert.primaryModel || alert.modelUsed || 'principal';
                          const fallbackName =
                            alert.fallbackModel ||
                            alert.attemptedModels?.find((m) => m !== primaryName) ||
                            'alternativo';
                          return (
                            <tr key={alert.id} className="hover:bg-slate-50/70">
                              <td className="py-2 px-2.5 whitespace-nowrap">
                                <div className="font-mono text-[11px] text-slate-900">
                                  {new Date(alert.updatedAt || alert.createdAt).toLocaleString(
                                    'es-PE',
                                    {
                                      day: '2-digit',
                                      month: 'short',
                                      hour: '2-digit',
                                      minute: '2-digit',
                                      second: '2-digit',
                                    },
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {alert.source} · {alert.taskType}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 whitespace-nowrap">
                                <div className="text-[11px] font-semibold text-slate-900 tabular-nums">
                                  Total: {totalAttempts} {totalAttempts === 1 ? 'intento' : 'intentos'}
                                </div>
                                <div className="text-[10px] font-mono text-slate-700 tabular-nums">
                                  Principal ({primaryName}): {primaryAtt}
                                </div>
                                <div className="text-[10px] font-mono text-indigo-700 tabular-nums">
                                  Alternativo ({fallbackName}): {fallbackAtt}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 whitespace-nowrap">
                                <div className="text-[11px] font-mono text-slate-900 tabular-nums">
                                  Ciclos: {cyclesUsed} / {cyclesMax}
                                </div>
                                <div className="text-[10px] text-slate-600 tabular-nums">
                                  {alert.recoveryStatus === 'failed'
                                    ? alert.nextRetryAt
                                      ? `Verif. disp.: ${nextCountdown}`
                                      : 'Pausado (reintento manual)'
                                    : alert.recoveryStatus === 'pending' ||
                                        alert.recoveryStatus === 'retrying'
                                      ? `Próximo: ${nextCountdown}`
                                      : 'Sin espera'}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 font-mono text-[11px] whitespace-nowrap">
                                <span className="font-semibold text-slate-900">
                                  {alert.errorCode ? `HTTP ${alert.errorCode}` : alert.errorType}
                                </span>
                                <div
                                  className="text-[10px] text-slate-500 max-w-[180px] truncate"
                                  title={alert.errorMessage}
                                >
                                  {alert.errorMessage}
                                </div>
                              </td>
                              <td className="py-2 px-2.5">
                                <div className="font-medium text-slate-900">
                                  {alert.customerLabel}
                                  {alert.isSimulator ? ' (Simulador)' : ''}
                                </div>
                                {alert.pendingMessagePreview && (
                                  <div className="text-[11px] text-slate-500 max-w-[200px] truncate">
                                    &quot;{alert.pendingMessagePreview}&quot;
                                  </div>
                                )}
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                                  <span
                                    className={`font-medium ${
                                      hasPending ? 'text-amber-800' : 'text-slate-500'
                                    }`}
                                  >
                                    Pendiente: {hasPending ? 'Sí' : 'No'}
                                  </span>
                                  {alert.isStalled && (
                                    <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-semibold">
                                      Bloqueado &gt;10m
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 whitespace-nowrap space-y-1">
                                <span
                                  className={`inline-block px-2 py-0.5 rounded text-[11px] font-medium ${msgState.badgeClass}`}
                                >
                                  {msgState.label}
                                </span>
                                <div className="text-[10px] text-slate-500">
                                  Cola: {STATUS_LABELS[alert.recoveryStatus]}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 text-right whitespace-nowrap space-x-1.5">
                                {canAct ? (
                                  <>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleRetryAlert(alert.id)}
                                      className="px-2.5 py-1 text-[11px] font-medium bg-white border border-slate-200 text-slate-700 rounded hover:bg-slate-50 disabled:opacity-50"
                                    >
                                      {busy ? '...' : 'Reintentar ahora'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleResolveAlert(alert.id)}
                                      className="px-2.5 py-1 text-[11px] font-medium bg-white border border-slate-200 text-slate-700 rounded hover:bg-slate-50 disabled:opacity-50"
                                    >
                                      Marcar resuelto
                                    </button>
                                  </>
                                ) : (
                                  <span className="text-[11px] text-slate-400">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            );
          })()}
        </div>
      </section>

      {/* Latency and per-step timing telemetry (last 20 responses) */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Tiempos de respuesta por paso (últimas 20 respuestas)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Desglose en tiempo real de agrupación (debounce), lectura de BD, Gemini, validador, reintentos y envío por WhatsApp. Objetivo: &lt; 10 s en el 90% de respuestas.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Actualizar tiempos
          </button>
        </div>

        {responseTimings.length === 0 ? (
          <div className="p-5 text-xs text-slate-500">
            Aún no hay respuestas registradas tras la optimización. Envía un mensaje por WhatsApp o en el Simulador para medir cada paso.
          </div>
        ) : (
          <div className="p-5 space-y-4">
            {(() => {
              const slowEntries = responseTimings.filter((r) => r.exceeded20s);
              const avgMs =
                responseTimings.reduce((acc, r) => acc + r.totalMs, 0) / responseTimings.length;
              const under10sCount = responseTimings.filter((r) => r.totalMs <= 10_000).length;
              const fallbackCount = responseTimings.filter((r) => r.fallbackUsed).length;
              const under10Pct = Math.round((under10sCount / responseTimings.length) * 100);

              return (
                <>
                  {slowEntries.length > 0 && (
                    <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-semibold">
                          Alerta: {slowEntries.length}{' '}
                          {slowEntries.length === 1
                            ? 'respuesta superó'
                            : 'respuestas superaron'}{' '}
                          los 20 segundos.
                        </span>{' '}
                        Revisa los registros marcados en rojo y el paso más lento resaltado en la tabla.
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <p className="text-[11px] text-slate-500">Promedio total</p>
                      <p className="text-sm font-semibold font-mono text-slate-900 mt-0.5">
                        {formatSeconds(avgMs)}
                      </p>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <p className="text-[11px] text-slate-500">Bajo 10 s (meta 90%)</p>
                      <p className="text-sm font-semibold font-mono text-emerald-700 mt-0.5">
                        {under10Pct}% ({under10sCount}/{responseTimings.length})
                      </p>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <p className="text-[11px] text-slate-500">Uso de respaldo</p>
                      <p className="text-sm font-semibold font-mono text-slate-900 mt-0.5">
                        {fallbackCount}/{responseTimings.length}
                      </p>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <p className="text-[11px] text-slate-500">Alertas &gt; 20 s</p>
                      <p
                        className={`text-sm font-semibold font-mono mt-0.5 ${
                          slowEntries.length > 0 ? 'text-rose-700' : 'text-emerald-700'
                        }`}
                      >
                        {slowEntries.length}
                      </p>
                    </div>
                  </div>
                </>
              );
            })()}

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] text-slate-600">
                    <th className="py-2 px-2.5 font-semibold">Fecha / Canal</th>
                    <th className="py-2 px-2.5 font-semibold">Modelo / Intentos</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Agrupación</th>
                    <th className="py-2 px-2.5 font-semibold text-right">BD</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Gemini</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Validador</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Reintentos</th>
                    <th className="py-2 px-2.5 font-semibold text-right">WhatsApp</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Total</th>
                    <th className="py-2 px-2.5 font-semibold">Paso más lento</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {responseTimings.slice(0, 20).map((item) => {
                    const cellClass = (step: ResponseTimingStep) =>
                      `py-2 px-2.5 text-right font-mono tabular-nums ${
                        item.slowestStep === step
                          ? 'bg-amber-50 text-amber-900 font-semibold'
                          : 'text-slate-700'
                      }`;
                    const attemptsList = item.attempts || [];

                    return (
                      <tr
                        key={item.id}
                        className={item.exceeded20s ? 'bg-rose-50/60' : 'hover:bg-slate-50/70'}
                      >
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          <div className="font-medium text-slate-900">
                            {new Date(item.createdAt).toLocaleTimeString('es-PE', {
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {item.source} · {item.taskType}
                          </div>
                        </td>
                        <td className="py-2 px-2.5 font-mono text-[11px] text-slate-700">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span>{item.modelUsed}</span>
                            {item.fallbackUsed && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 text-[10px] font-sans font-semibold">
                                Respaldo
                              </span>
                            )}
                          </div>
                          {item.fallbackUsed && item.primaryModel && (
                            <div className="text-[10px] text-slate-500 font-sans">
                              Principal: {item.primaryModel}
                            </div>
                          )}
                          {item.regenerated && (
                            <div className="text-amber-700">regenerado</div>
                          )}
                          {attemptsList.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-slate-500">
                              {attemptsList.map((att, idx) => (
                                <span
                                  key={`${item.id}-att-${idx}`}
                                  className={`px-1 py-0.5 rounded ${
                                    att.ok
                                      ? 'bg-emerald-50 text-emerald-800'
                                      : 'bg-rose-50 text-rose-800'
                                  }`}
                                >
                                  #{att.attempt} {att.ok ? 'OK' : att.statusCode || 'ERR'}{' '}
                                  {typeof att.durationMs === 'number'
                                    ? formatSeconds(att.durationMs)
                                    : ''}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className={cellClass('debounce')}>{formatSeconds(item.debounceMs)}</td>
                        <td className={cellClass('dbRead')}>{formatSeconds(item.dbReadMs)}</td>
                        <td className={cellClass('gemini')}>{formatSeconds(item.geminiMs)}</td>
                        <td className={cellClass('validator')}>{formatSeconds(item.validatorMs)}</td>
                        <td className={cellClass('retries')}>
                          {formatSeconds(item.retryWaitMs)}
                          {item.retriesCount > 0 ? ` (${item.retriesCount})` : ''}
                        </td>
                        <td className={cellClass('whatsappSend')}>
                          {formatSeconds(item.whatsappSendMs)}
                        </td>
                        <td
                          className={`py-2 px-2.5 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            item.exceeded20s ? 'text-rose-700' : 'text-slate-900'
                          }`}
                        >
                          {formatSeconds(item.totalMs)}
                          {item.exceeded20s ? ' (!)' : ''}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          <span
                            className={`inline-block px-2 py-0.5 rounded text-[11px] font-medium ${
                              item.exceeded20s
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-900'
                            }`}
                          >
                            {STEP_LABELS[item.slowestStep]}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              URL del Webhook de WhatsApp (Meta)
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              Pega esta URL en Meta for Developers → WhatsApp → Configuración → Webhook y suscríbete al campo <span className="font-mono text-slate-700">messages</span>. Funciona 24/7 sin necesidad de abrir el navegador.
            </p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <div className="flex-1 px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-lg font-mono text-xs text-slate-800 overflow-x-auto">
            {status?.webhookUrl || `${window.location.origin}/webhook/whatsapp`}
          </div>
          <button
            type="button"
            onClick={() => void handleCopyWebhook()}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? 'Copiada' : 'Copiar URL'}
          </button>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-200">
          <h2 className="text-base font-semibold text-slate-900">
            Estado de credenciales en Secrets
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Solo se indica si cada variable está configurada en el servidor. Ninguna clave (incluida <span className="font-mono">SUPABASE_SERVICE_ROLE_KEY</span>) se expone al frontend.
          </p>
        </div>

        {error && (
          <div className="m-5 p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="divide-y divide-slate-100">
          {(status?.secrets || []).map((secret) => (
            <div
              key={secret.key}
              className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
            >
              <div>
                <p className="font-mono text-xs font-semibold text-slate-900">{secret.key}</p>
                <p className="text-xs text-slate-500 mt-0.5">{secret.requiredFor}</p>
              </div>
              <div className="flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0">
                {secret.configured ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span className="text-emerald-700">Configurado</span>
                  </>
                ) : (
                  <>
                    <Clock className="w-4 h-4 text-amber-600" />
                    <span className="text-amber-700">Configuración pendiente</span>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
