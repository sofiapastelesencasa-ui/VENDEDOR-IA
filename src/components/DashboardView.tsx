import React, { useMemo, useState } from 'react';
import { BarChart3, CheckCircle2, Link2, MessageSquare } from 'lucide-react';
import type { ConversationRecord, PlatformSettings, ResolvedPriceFlow } from '../../shared/types.ts';

interface DashboardViewProps {
  conversations: ConversationRecord[];
  settings: PlatformSettings | null;
}

interface FlowMetrics {
  mode: ResolvedPriceFlow;
  label: string;
  description: string;
  conversationsCount: number;
  linksSentCount: number;
  confirmedSalesCount: number;
  linkRatePct: number;
  saleRateFromConvPct: number;
  saleRateFromLinkPct: number;
}

function computeFlowMetrics(
  conversations: ConversationRecord[],
  mode: ResolvedPriceFlow,
  label: string,
  description: string,
): FlowMetrics {
  const subset = conversations.filter((c) => (c.priceFlow || 'ask_first') === mode);
  const conversationsCount = subset.length;
  const linksSentCount = subset.filter((c) => c.linkSent).length;
  const confirmedSalesCount = subset.filter(
    (c) => c.commercialStatus === 'compra_confirmada',
  ).length;

  return {
    mode,
    label,
    description,
    conversationsCount,
    linksSentCount,
    confirmedSalesCount,
    linkRatePct:
      conversationsCount > 0 ? Math.round((linksSentCount / conversationsCount) * 100) : 0,
    saleRateFromConvPct:
      conversationsCount > 0 ? Math.round((confirmedSalesCount / conversationsCount) * 100) : 0,
    saleRateFromLinkPct:
      linksSentCount > 0 ? Math.round((confirmedSalesCount / linksSentCount) * 100) : 0,
  };
}

export const DashboardView: React.FC<DashboardViewProps> = ({ conversations, settings }) => {
  const [includeSimulator, setIncludeSimulator] = useState(false);

  const filteredConversations = useMemo(
    () => (includeSimulator ? conversations : conversations.filter((c) => !c.isSimulator)),
    [conversations, includeSimulator],
  );

  const askFirstMetrics = useMemo(
    () =>
      computeFlowMetrics(
        filteredConversations,
        'ask_first',
        'Preguntar primero (ask_first)',
        'Presentación termina preguntando si quiere saber precio y promoción antes de dar cifras.',
      ),
    [filteredConversations],
  );

  const directMetrics = useMemo(
    () =>
      computeFlowMetrics(
        filteredConversations,
        'direct',
        'Precio directo (direct)',
        'El tercer mensaje de la presentación incluye directamente promoción, precio y garantía.',
      ),
    [filteredConversations],
  );

  const totalConversations = filteredConversations.length;
  const totalLinks = askFirstMetrics.linksSentCount + directMetrics.linksSentCount;
  const totalSales = askFirstMetrics.confirmedSalesCount + directMetrics.confirmedSalesCount;

  const activeSettingLabel =
    settings?.priceFlow === 'direct'
      ? 'direct (Precio directo)'
      : settings?.priceFlow === 'alternar'
        ? 'alternar (50/50 al azar)'
        : 'ask_first (Preguntar primero)';

  return (
    <div className="space-y-6 max-w-5xl">
      <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-slate-900">
            <BarChart3 className="w-5 h-5 text-emerald-700 shrink-0" />
            <h2 className="text-base font-semibold">
              Comparativa de flujo de precio (ask_first vs direct)
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Configuración actual en settings:{' '}
            <span className="font-mono font-semibold text-slate-800">{activeSettingLabel}</span>.
            Cada conversación conserva el modo asignado al iniciar.
          </p>
        </div>

        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none shrink-0">
          <input
            type="checkbox"
            checked={includeSimulator}
            onChange={(e) => setIncludeSimulator(e.target.checked)}
            className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
          />
          Incluir conversaciones del Simulador
        </label>
      </section>

      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
            <MessageSquare className="w-3.5 h-3.5 text-slate-400" />
            <span>Total conversaciones</span>
          </div>
          <p className="text-2xl font-bold text-slate-900 tabular-nums">{totalConversations}</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
            <Link2 className="w-3.5 h-3.5 text-slate-400" />
            <span>Enlaces enviados</span>
          </div>
          <p className="text-2xl font-bold text-slate-900 tabular-nums">
            {totalLinks}
            <span className="ml-2 text-xs font-normal text-slate-500">
              ({totalConversations > 0 ? Math.round((totalLinks / totalConversations) * 100) : 0}%)
            </span>
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
            <span>Ventas confirmadas</span>
          </div>
          <p className="text-2xl font-bold text-emerald-700 tabular-nums">
            {totalSales}
            <span className="ml-2 text-xs font-normal text-slate-500">
              ({totalConversations > 0 ? Math.round((totalSales / totalConversations) * 100) : 0}%)
            </span>
          </p>
        </div>
      </section>

      <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {[askFirstMetrics, directMetrics].map((m) => (
          <div
            key={m.mode}
            className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">{m.label}</h3>
                <span className="font-mono text-xs text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                  {m.mode}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">{m.description}</p>
            </div>

            <dl className="grid grid-cols-3 gap-3 pt-2 border-t border-slate-100">
              <div>
                <dt className="text-[11px] text-slate-500">Conversaciones</dt>
                <dd className="text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {m.conversationsCount}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500">Enlaces enviados</dt>
                <dd className="text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {m.linksSentCount}
                  <span className="block text-[11px] font-normal text-slate-500">
                    {m.linkRatePct}% de conv.
                  </span>
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500">Ventas confirmadas</dt>
                <dd className="text-xl font-bold text-emerald-700 tabular-nums mt-0.5">
                  {m.confirmedSalesCount}
                  <span className="block text-[11px] font-normal text-slate-500">
                    {m.saleRateFromConvPct}% conv. · {m.saleRateFromLinkPct}% enlaces
                  </span>
                </dd>
              </div>
            </dl>
          </div>
        ))}
      </section>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Tabla comparativa por modo</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-5 py-3 font-semibold">Modo</th>
                <th className="px-5 py-3 font-semibold text-right">Conversaciones</th>
                <th className="px-5 py-3 font-semibold text-right">Enlaces enviados</th>
                <th className="px-5 py-3 font-semibold text-right">Tasa de enlace</th>
                <th className="px-5 py-3 font-semibold text-right">Ventas confirmadas</th>
                <th className="px-5 py-3 font-semibold text-right">Conversión a venta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-800">
              {[askFirstMetrics, directMetrics].map((m) => (
                <tr key={`row-${m.mode}`} className="hover:bg-slate-50/70">
                  <td className="px-5 py-3 font-medium">
                    <span className="font-mono text-slate-900">{m.mode}</span>
                    <span className="block text-[11px] font-normal text-slate-500">{m.label}</span>
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums font-semibold">
                    {m.conversationsCount}
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums font-semibold">
                    {m.linksSentCount}
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums text-slate-600">
                    {m.linkRatePct}%
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums font-semibold text-emerald-700">
                    {m.confirmedSalesCount}
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums text-slate-600">
                    {m.saleRateFromConvPct}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
