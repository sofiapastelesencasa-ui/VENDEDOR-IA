import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  FlaskConical,
  LogOut,
  Menu,
  MessageSquare,
  Plug,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  ConversationRecord,
  CustomerRecord,
  GeminiErrorAlertRecord,
  MessageRecord,
  PlatformSettings,
  ProductMediaRecord,
  ProductPriceRecord,
  ProductSheet,
  ResponseTimingRecord,
  ScheduledTaskRecord,
} from '../shared/types.ts';
import { ConversationsView } from './components/ConversationsView.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { IntegrationsView } from './components/IntegrationsView.tsx';
import { ProductsView } from './components/ProductsView.tsx';
import { SimulatorView } from './components/SimulatorView.tsx';
import {
  ApiRequestError,
  fetchBootstrapData,
  verifyAdminSession,
} from './lib/apiClient.ts';
import { auth, googleProvider } from './lib/firebase.ts';

type NavTab = 'productos' | 'conversaciones' | 'dashboard' | 'integraciones' | 'simulador';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'productos', label: 'Productos', icon: BookOpen },
  { id: 'conversaciones', label: 'Conversaciones', icon: MessageSquare },
  { id: 'dashboard', label: 'Dashboard', icon: BarChart3 },
  { id: 'integraciones', label: 'Integraciones', icon: Plug },
  { id: 'simulador', label: 'Simulador', icon: FlaskConical },
];

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionAuthorized, setSessionAuthorized] = useState(false);
  const [sessionCheckError, setSessionCheckError] = useState<{
    message: string;
    pendingConfig?: boolean;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<NavTab>('productos');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isEditingProduct, setIsEditingProduct] = useState(false);
  const sessionAuthorizedRef = React.useRef(false);

  const [products, setProducts] = useState<ProductSheet[]>([]);
  const [productPrices, setProductPrices] = useState<ProductPriceRecord[]>([]);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledTaskRecord[]>([]);
  const [productMedia, setProductMedia] = useState<ProductMediaRecord[]>([]);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [responseTimings, setResponseTimings] = useState<ResponseTimingRecord[]>([]);
  const [geminiErrorAlerts, setGeminiErrorAlerts] = useState<GeminiErrorAlertRecord[]>([]);
  const [dismissedSlowAlertId, setDismissedSlowAlertId] = useState<string | null>(null);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [dbError, setDbError] = useState<{ message: string; pendingConfig: boolean } | null>(
    null,
  );

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (!nextUser) {
        sessionAuthorizedRef.current = false;
        setSessionAuthorized(false);
        setSessionCheckError(null);
        setDataLoaded(false);
      }
    });
    return () => unsub();
  }, []);

  const loadWorkspace = useCallback(async () => {
    if (!auth.currentUser) return;
    if (!sessionAuthorizedRef.current) {
      try {
        await verifyAdminSession();
        sessionAuthorizedRef.current = true;
        setSessionAuthorized(true);
        setSessionCheckError(null);
      } catch (err) {
        sessionAuthorizedRef.current = false;
        setSessionAuthorized(false);
        if (err instanceof ApiRequestError) {
          setSessionCheckError({
            message: err.message,
            pendingConfig: err.pendingConfig,
          });
        } else {
          setSessionCheckError({
            message: err instanceof Error ? err.message : 'Error validando sesión.',
          });
        }
        return;
      }
    }

    try {
      const data = await fetchBootstrapData();
      setProducts(Array.isArray(data.products) ? data.products : []);
      setProductPrices(Array.isArray(data.productPrices) ? data.productPrices : []);
      setCustomers(Array.isArray(data.customers) ? data.customers : []);
      setConversations(Array.isArray(data.conversations) ? data.conversations : []);
      setMessages(Array.isArray(data.messages) ? data.messages : []);
      setScheduledTasks(Array.isArray(data.scheduledTasks) ? data.scheduledTasks : []);
      setProductMedia(Array.isArray(data.productMedia) ? data.productMedia : []);
      setSettings(data.settings || null);
      setResponseTimings(Array.isArray(data.responseTimings) ? data.responseTimings : []);
      setGeminiErrorAlerts(
        Array.isArray(data.geminiErrorAlerts) ? data.geminiErrorAlerts : [],
      );
      setDbError(null);
      setDataLoaded(true);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.status === 401 || err.status === 403) {
          sessionAuthorizedRef.current = false;
          setSessionAuthorized(false);
        }
        setDbError({
          message: err.message,
          pendingConfig: err.pendingConfig,
        });
      } else {
        setDbError({
          message:
            err instanceof Error
              ? err.message
              : 'No se pudo cargar la base de datos en Supabase.',
          pendingConfig: false,
        });
      }
      setDataLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    void loadWorkspace();
  }, [user, loadWorkspace]);

  const activeGeminiFailureAlerts = useMemo(
    () => geminiErrorAlerts.filter((a) => a.recoveryStatus === 'failed'),
    [geminiErrorAlerts],
  );

  const retryingGeminiAlerts = useMemo(
    () =>
      geminiErrorAlerts.filter(
        (a) => a.recoveryStatus === 'pending' || a.recoveryStatus === 'retrying',
      ),
    [geminiErrorAlerts],
  );

  useEffect(() => {
    if (!user || activeTab === 'productos' || isEditingProduct) {
      return;
    }
    const fastPoll =
      retryingGeminiAlerts.length > 0 &&
      (activeTab === 'simulador' || activeTab === 'conversaciones' || activeTab === 'integraciones');
    const interval = setInterval(
      () => {
        void loadWorkspace();
      },
      fastPoll ? 2000 : 5000,
    );
    return () => clearInterval(interval);
  }, [user, activeTab, isEditingProduct, retryingGeminiAlerts.length, loadWorkspace]);

  const activeProduct = useMemo(() => {
    const list = Array.isArray(products) ? products : [];
    const mainId = settings?.activeProductId;
    return (
      (mainId ? list.find((p) => p.id === mainId && p.isActive) : null) ||
      list.find((p) => p.isActive) ||
      list[0] ||
      null
    );
  }, [products, settings?.activeProductId]);

  const activeProductsCount = useMemo(
    () => (Array.isArray(products) ? products.filter((p) => p.isActive).length : 0),
    [products],
  );

  const humanAttentionCount = useMemo(() => {
    const list = Array.isArray(conversations) ? conversations : [];
    return list.filter((c) => !c.isSimulator && c.needsHuman).length;
  }, [conversations]);

  const slowResponseAlerts = useMemo(() => {
    const list = Array.isArray(responseTimings) ? responseTimings : [];
    return list.filter((r) => r.exceeded20s);
  }, [responseTimings]);

  const latestSlowResponse = slowResponseAlerts[0] || null;

  const handleLogin = async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'No se pudo iniciar sesión.');
    }
  };

  const handleLogout = async () => {
    await signOut(auth);
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <p className="text-sm text-slate-500">Cargando plataforma...</p>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="space-y-2">
            <p className="text-xs font-semibold text-emerald-700">AfiliadoWA · Etapa 1.1</p>
            <h1 className="text-xl font-bold text-slate-900">
              Ventas por WhatsApp con IA para Hotmart
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Inicia sesión con el correo autorizado en <span className="font-mono text-xs">ADMIN_EMAIL</span> para administrar fichas de producto, conversaciones de WhatsApp y el simulador.
            </p>
          </div>

          {authError && (
            <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
              {authError}
            </p>
          )}

          <button
            type="button"
            onClick={() => void handleLogin()}
            className="w-full py-2.5 px-4 text-sm font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors"
          >
            Continuar con Google
          </button>
        </div>
      </div>
    );
  }

  if (sessionCheckError && !sessionAuthorized) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-5">
          <div className="flex items-center gap-2.5 text-amber-800">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <h1 className="text-base font-semibold text-slate-900">
              {sessionCheckError.pendingConfig
                ? 'Configuración pendiente'
                : 'Acceso no autorizado'}
            </h1>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            {sessionCheckError.message}
          </p>
          <p className="text-xs text-slate-500">
            Sesión actual: <span className="font-mono">{user.email}</span>
          </p>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void loadWorkspace()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reintentar
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50"
            >
              <LogOut className="w-3.5 h-3.5" />
              Cambiar cuenta
            </button>
          </div>
        </div>
      </div>
    );
  }

  const currentNavLabel = NAV_ITEMS.find((i) => i.id === activeTab)?.label || 'Productos';
  const supabaseReady = !dbError;

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <aside className="hidden lg:flex lg:w-64 lg:flex-col bg-white border-r border-slate-200 shrink-0">
        <div className="h-16 px-5 border-b border-slate-200 flex items-center">
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            AfiliadoWA
          </span>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Navegación principal">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-emerald-50 text-emerald-800'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {item.id === 'conversaciones' && humanAttentionCount > 0 && (
                  <span className="text-xs font-mono tabular-nums text-amber-800 font-semibold">
                    {humanAttentionCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-slate-900 truncate">
              {user.displayName || 'Administrador'}
            </p>
            <p className="text-xs text-slate-500 truncate">{user.email}</p>
          </div>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            Cerrar sesión
          </button>
        </div>
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/30"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-white border-r border-slate-200 flex flex-col z-10">
            <div className="h-14 px-4 border-b border-slate-200 flex items-center justify-between">
              <span className="text-base font-bold text-slate-900">AfiliadoWA</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Cerrar menú"
                className="p-1.5 text-slate-500 hover:text-slate-900"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-sm font-medium ${
                      isActive
                        ? 'bg-emerald-50 text-emerald-800'
                        : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                    }`}
                  >
                    <span className="flex items-center gap-3">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </span>
                    {item.id === 'conversaciones' && humanAttentionCount > 0 && (
                      <span className="text-xs font-mono tabular-nums text-amber-800 font-semibold">
                        {humanAttentionCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <p className="text-xs text-slate-500 truncate mb-2">{user.email}</p>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg text-slate-700"
              >
                <LogOut className="w-3.5 h-3.5" />
                Cerrar sesión
              </button>
            </div>
          </aside>
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 px-4 sm:px-6 bg-white border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Abrir menú"
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-base font-semibold text-slate-900 truncate">
              {currentNavLabel}
            </h1>
          </div>

          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500 truncate">
            <span>Producto principal:</span>
            <span className="font-medium text-slate-900 truncate max-w-[240px]">
              {activeProduct?.name || (dbError ? 'Configuración pendiente' : 'Cargando...')}
            </span>
            {activeProductsCount > 1 && (
              <span className="text-emerald-700 font-medium tabular-nums whitespace-nowrap">
                · {activeProductsCount} activos
              </span>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-[1400px] w-full mx-auto space-y-6">
          {!dataLoaded ? (
            <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
              Conectando con el servidor y Supabase...
            </div>
          ) : (
            <>
              {dbError && activeTab !== 'integraciones' && (
                <div className="bg-white border border-amber-200 rounded-xl p-6 space-y-3">
                  <div className="flex items-center gap-2 text-amber-900">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <h2 className="text-sm font-semibold">
                      {dbError.pendingConfig
                        ? 'Configuración o permisos pendientes en Supabase'
                        : 'Error conectando con Supabase'}
                    </h2>
                  </div>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    {dbError.message}
                  </p>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setActiveTab('integraciones')}
                      className="px-3.5 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800"
                    >
                      Ir a Integraciones
                    </button>
                    <button
                      type="button"
                      onClick={() => void loadWorkspace()}
                      className="px-3.5 py-2 text-xs font-medium border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50"
                    >
                      Reintentar conexión
                    </button>
                  </div>
                </div>
              )}

              {latestSlowResponse &&
                latestSlowResponse.id !== dismissedSlowAlertId &&
                activeTab !== 'integraciones' && (
                  <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex items-start sm:items-center gap-2.5 text-rose-900">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5 sm:mt-0" />
                      <div className="text-xs leading-relaxed">
                        <span className="font-semibold">
                          Alerta de latencia (&gt; 20 s):
                        </span>{' '}
                        {slowResponseAlerts.length === 1
                          ? `1 respuesta reciente tardó ${(latestSlowResponse.totalMs / 1000).toFixed(1)} s`
                          : `${slowResponseAlerts.length} respuestas recientes superaron 20 s (última: ${(latestSlowResponse.totalMs / 1000).toFixed(1)} s)`}
                        {' '}— paso más lento: <span className="font-mono font-semibold">{latestSlowResponse.slowestStep}</span>.
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setActiveTab('integraciones')}
                        className="px-3 py-1.5 text-xs font-medium bg-rose-700 text-white rounded-lg hover:bg-rose-800 whitespace-nowrap"
                      >
                        Ver tiempos
                      </button>
                      <button
                        type="button"
                        onClick={() => setDismissedSlowAlertId(latestSlowResponse.id)}
                        className="p-1 text-rose-700 hover:text-rose-900"
                        aria-label="Ocultar alerta"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )}

              {activeGeminiFailureAlerts.length > 0 && (
                <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="flex items-start sm:items-center gap-2.5 text-amber-950">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0" />
                    <div className="text-xs leading-relaxed">
                      <span className="font-semibold">
                        Alerta de Gemini (solo administrador):
                      </span>{' '}
                      {activeGeminiFailureAlerts.length === 1
                        ? `1 conversación agotó los reintentos automáticos (${activeGeminiFailureAlerts[0].customerLabel}${activeGeminiFailureAlerts[0].errorCode ? ` · HTTP ${activeGeminiFailureAlerts[0].errorCode}` : ''}).`
                        : `${activeGeminiFailureAlerts.length} conversaciones agotaron los reintentos automáticos de Gemini (última: ${activeGeminiFailureAlerts[0].customerLabel}${activeGeminiFailureAlerts[0].errorCode ? ` · HTTP ${activeGeminiFailureAlerts[0].errorCode}` : ''}).`}{' '}
                      El cliente no vio ningún mensaje de error; puedes responder manualmente o reintentar desde el panel.
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setActiveTab('conversaciones')}
                      className="px-3 py-1.5 text-xs font-medium bg-white border border-amber-300 text-amber-950 rounded-lg hover:bg-amber-100 whitespace-nowrap"
                    >
                      Ir a Conversaciones
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('integraciones')}
                      className="px-3 py-1.5 text-xs font-medium bg-amber-800 text-white rounded-lg hover:bg-amber-900 whitespace-nowrap"
                    >
                      Ver alertas
                    </button>
                  </div>
                </div>
              )}

              {activeTab === 'productos' && (!dbError || products.length > 0) && (
                <ProductsView
                  products={products}
                  productPrices={productPrices}
                  productMedia={productMedia}
                  settings={settings}
                  onRefresh={loadWorkspace}
                  onEditingChange={setIsEditingProduct}
                />
              )}
              {activeTab === 'conversaciones' && !dbError && (
                <ConversationsView
                  customers={customers}
                  conversations={conversations}
                  messages={messages}
                  scheduledTasks={scheduledTasks}
                  productMedia={productMedia}
                  products={products}
                  settings={settings}
                  geminiErrorAlerts={geminiErrorAlerts}
                  onRefresh={loadWorkspace}
                />
              )}
              {activeTab === 'dashboard' && !dbError && (
                <DashboardView conversations={conversations} settings={settings} />
              )}
              {activeTab === 'integraciones' && (
                <IntegrationsView
                  settings={settings}
                  supabaseReady={supabaseReady}
                  responseTimings={responseTimings}
                  geminiErrorAlerts={geminiErrorAlerts}
                  onRefresh={loadWorkspace}
                />
              )}
              {activeTab === 'simulador' && !dbError && (
                <SimulatorView
                  activeProduct={activeProduct}
                  products={products}
                  productPrices={productPrices}
                  conversations={conversations}
                  messages={messages}
                  scheduledTasks={scheduledTasks}
                  productMedia={productMedia}
                  settings={settings}
                  geminiErrorAlerts={geminiErrorAlerts}
                  onRefresh={loadWorkspace}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
