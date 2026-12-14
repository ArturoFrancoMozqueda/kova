import { useId, useState, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Receipt, ShoppingBag, TrendingUp, createLucideIcon } from "lucide-react";
import { formatMoney, reasonLabel } from "@/orders/format";
import { calculateSafeGrowth, MIN_COUNT_BASE, MIN_MONEY_BASE, type GrowthResult } from "@/lib/growth";
import type { BusinessStoryReport, SalesByHourRow, SalesSummary } from "@/reports/types";
import { formatHourRange, topHoursByNetSales } from "@/reports/hours";
import { cn } from "@/lib/utils";
import { chartPalette, RankBars } from "@/components/visual";
import { TrendArea } from "@/components/charts/TrendArea";
import { DeltaChip } from "@/components/ui/stat-tile";
import { DashboardAttention, DashboardViewLink } from "./DashboardSupervision";
import { salesTrendPoints } from "./visualData";
import type { DashboardControl } from "./controlTypes";

// Lucide has no cash register; this one follows its 24px, 2px-stroke grid.
const CashRegister = createLucideIcon("CashRegister", [
  ["rect", { x: "7", y: "3", width: "10", height: "5", rx: "1", key: "display" }],
  ["path", { d: "M12 8v3", key: "neck" }],
  ["path", { d: "M5 11h14l2 10H3z", key: "body" }],
  ["path", { d: "M8 15h.01M12 15h.01M16 15h.01", key: "keys" }],
  ["path", { d: "M7 18h10", key: "drawer" }],
]);

const compactMoney = new Intl.NumberFormat("es-MX", { notation: "compact", maximumFractionDigits: 1 });
const formatCompactMoney = (value: number) => compactMoney.format(value);

function SalesTrend({ story, hourly, byHour, previousHourly, throughHour, previousLabel }: {
  story: BusinessStoryReport; hourly: SalesByHourRow[]; byHour: boolean;
  previousHourly: SalesByHourRow[]; throughHour: number | null; previousLabel: string;
}) {
  const gradient = useId().replace(/:/g, "");
  // Hours that have not happened yet stay out of the line instead of reading
  // as $0; yesterday is the dashed reference for the whole day.
  const points = salesTrendPoints(story, hourly, byHour, { throughHour, previousHourly });
  const elapsed = points.flatMap((point, index) => point.value === null ? [] : [{ ...point, value: point.value, index }]);
  const comparing = byHour && points.some(point => point.previous !== null);
  const [selection, setSelection] = useState<string | null>(null);
  const selected = elapsed.find(point => point.id === selection);
  const previousNote = (value: number | null) => comparing && value !== null ? ` · ${previousLabel.toLowerCase()} ${formatMoney(value)}` : "";
  return <div className="rounded-kova-xl border border-kova-border bg-white p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div><h2 className="font-semibold">Ritmo de ventas</h2><p className="mt-1 text-xs text-kova-muted">{byHour ? "Ventas netas por hora" : "Ventas netas por día"}</p></div>
      <div className="text-right"><p className="text-sm font-semibold tabular-nums" aria-live="polite">{formatMoney(selected?.value ?? story.summary.net_sales)}</p><p className="mt-1 text-xs text-kova-muted">{selected ? `${selected.label}${previousNote(selected.previous)}` : "Total del periodo"}</p></div>
    </div>
    {points.length ? <>
      {comparing && <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-kova-muted" aria-label="Leyenda de la gráfica">
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="h-0.5 w-4 rounded-full bg-kova-blue" />Hoy, hasta ahora</li>
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t-2 border-dashed border-kova-tertiary" />{previousLabel}</li>
      </ul>}
      <div className="mt-4">
        <TrendArea
          label={`Gráfica de ventas netas ${byHour ? "por hora" : "por día"}${comparing ? `, hoy hasta ahora contra ${previousLabel.toLowerCase()}` : ""}`}
          points={points.map(point => ({ ...point, label: byHour ? point.label : `${point.id.slice(8)}/${point.id.slice(5, 7)}` }))}
          selectedIndex={selected?.index}
          formatAxis={formatCompactMoney}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kova-border pt-2">
        <label className="text-xs text-kova-muted" htmlFor={`${gradient}-point`}>Consultar {byHour ? "hora" : "día"}</label>
        <select id={`${gradient}-point`} className="min-h-11 max-w-full rounded-kova-md border border-kova-border bg-white px-2 text-xs" value={selected?.id ?? ""} onChange={event => setSelection(event.target.value || null)}>
          <option value="">Total del periodo</option>{elapsed.map(point => <option key={point.id} value={point.id}>{point.label} · {formatMoney(point.value)}{previousNote(point.previous)}</option>)}
        </select>
      </div>
    </> : <div className="flex h-64 items-center justify-center text-sm text-kova-muted">Sin desglose horario disponible.</div>}
  </div>;
}

type OverviewCard = { label: string; value: string; icon: typeof TrendingUp; note: string; main?: boolean;
  delta?: { growth: GrowthResult; current: number; previous: number; format: "money" | "count" } };

export function DashboardVisualOverview({ story, hourly, previous, compareLabel, byHour, control, destinations, previousHourly = [], throughHour = null, previousLabel = "Ayer" }: {
  story: BusinessStoryReport; hourly: SalesByHourRow[]; previous: SalesSummary | null; compareLabel: string;
  byHour: boolean; control: DashboardControl; destinations: readonly { to: string }[];
  /** Comparison period by hour (yesterday on "Hoy") and the last elapsed hour. */
  previousHourly?: SalesByHourRow[]; throughHour?: number | null; previousLabel?: string;
}) {
  const growth = previous && previous.order_count > 0 ? calculateSafeGrowth(Number(story.summary.net_sales), Number(previous.net_sales), { minBase: MIN_MONEY_BASE }) : null;
  const rising = growth?.kind === "pct" && growth.value >= 0;
  const salesArea = control.areas.find(area => area.key === "sales");
  const shifts = salesArea?.status === "ready" ? salesArea.metrics.find(metric => metric.key === "open_shifts")?.value : null;
  // Secondary deltas use the same backend summary as "Ventas netas" (completed
  // orders and net sales of the comparable period); the ticket is that net over
  // those orders, the definition the story uses. No base, no delta.
  const previousTicket = previous && previous.order_count >= MIN_COUNT_BASE ? Number(previous.net_sales) / previous.order_count : null;
  const cards: OverviewCard[] = [
    { label: "Ventas netas", value: formatMoney(story.summary.net_sales), icon: TrendingUp, main: true, note: previous?.order_count ? `${formatMoney(previous.net_sales)} ${compareLabel}` : "Sin base anterior" },
    { label: "Ventas", value: story.summary.completed_orders.toLocaleString("es-MX"), icon: ShoppingBag, note: "Completadas en el periodo",
      delta: previous ? { growth: calculateSafeGrowth(story.summary.completed_orders, previous.order_count, { minBase: MIN_COUNT_BASE }), current: story.summary.completed_orders, previous: previous.order_count, format: "count" } : undefined },
    { label: "Ticket promedio", value: formatMoney(story.summary.average_ticket), icon: Receipt, note: "Por venta completada",
      delta: previousTicket !== null ? { growth: calculateSafeGrowth(Number(story.summary.average_ticket), previousTicket, { minBase: 1 }), current: Number(story.summary.average_ticket), previous: previousTicket, format: "money" } : undefined },
    // A failed or missing source is "No disponible", never "Sin datos": the
    // owner must not read an outage as an empty drawer.
    { label: "Turnos abiertos", value: shifts ?? "No disponible", icon: CashRegister, note: shifts == null ? "No pudimos consultar la caja" : "Estado actual de caja" },
  ];
  return <section aria-label="Tu día" className="mb-5 space-y-4">
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">{cards.map(({ label, value, icon: Icon, note, main, delta }) => <div key={label} className={cn("min-w-0 rounded-kova-xl border p-3 sm:p-5", main ? "border-kova-ink bg-kova-ink text-white" : "border-kova-border bg-white")}>
      <div className="flex items-center justify-between gap-2"><p className={cn("text-xs font-medium", main ? "text-white/80" : "text-kova-muted")}>{label}</p><Icon className="h-4 w-4 shrink-0" aria-hidden="true" /></div>
      <p aria-label={main ? "Ventas netas del periodo" : undefined} className="mt-3 break-words font-display text-xl font-semibold tracking-tight tabular-nums sm:text-3xl">{value}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {main && growth?.kind === "pct" && <span className={cn("inline-flex items-center rounded px-1 py-0.5 text-xs font-semibold", rising ? "bg-emerald-200 text-emerald-950" : "bg-rose-200 text-rose-950")}>{rising ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}{Math.abs(growth.value).toLocaleString("es-MX", { maximumFractionDigits: 1 })}%</span>}
        {/* One line per card at 390 px: a real delta replaces the generic note;
            its anchor is the same one the "Ventas netas" note spells out. */}
        {delta ? <span className="min-w-0"><DeltaChip {...delta} /><span className="sr-only"> {compareLabel}</span></span>
          : <p className={cn("text-[11px]", main ? "text-white/80" : "text-kova-muted")}>{note}</p>}
      </div>
    </div>)}</div>
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.8fr)_minmax(300px,1fr)]">
      <SalesTrend key={`${story.summary.start_date}:${story.summary.end_date}:${control.scope.branch_id}`} story={story} hourly={hourly} byHour={byHour}
        previousHourly={previousHourly} throughHour={throughHour} previousLabel={previousLabel} />
      <DashboardAttention control={control} allowedDestinations={destinations} />
    </div>
  </section>;
}

function VisualCard({ title, children, control }: { title: string; children: ReactNode; control: DashboardControl }) {
  return <section aria-label={title} className="min-w-0 rounded-kova-xl border border-kova-border bg-white p-4 sm:p-5">
    <div className="mb-4 flex items-center justify-between gap-2"><h2 className="font-semibold">{title}</h2><DashboardViewLink control={control} to="/reports" className="flex min-h-11 items-center gap-1 text-xs font-medium text-kova-blue">Detalle<ArrowUpRight className="h-3 w-3" aria-hidden="true" /></DashboardViewLink></div>{children}
  </section>;
}

export function DashboardSalesMix({ story, hourly, control }: { story: BusinessStoryReport; hourly: SalesByHourRow[]; control: DashboardControl }) {
  const products = story.product_drivers.slice(0, 3);
  const hours = topHoursByNetSales(hourly, 3);
  const payments = story.payment_mix.filter(payment => Number(payment.amount) > 0);
  const colors = chartPalette;
  const paymentTotal = payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
  let offset = 0;
  const slices = payments.map((payment, index) => {
    const start = offset; offset += Number(payment.amount) / paymentTotal * 100;
    return `${colors[index % colors.length]} ${start}% ${offset}%`;
  });
  const ranks = (label: string, rows: { id: string; label: string; value: number }[]) => <RankBars label={label}
    emptyLabel="Sin ventas registradas en este desglose." className="space-y-4"
    rows={rows.map(row => ({ ...row, valueLabel: formatMoney(row.value) }))} />;
  return <div className="mb-5 grid gap-4 lg:grid-cols-3">
    <VisualCard title="Productos más vendidos" control={control}>{ranks("Productos más vendidos por importe bruto", products.map(product => ({ id: product.product_id, label: product.product_name, value: Number(product.gross_sales) })))}<p className="mt-4 text-[11px] text-kova-muted">Por importe bruto del periodo.</p></VisualCard>
    <VisualCard title="Horas con más venta" control={control}>{ranks("Horas con más venta por ventas netas", hours.map(hour => ({ id: String(hour.hour), label: formatHourRange(hour.hour), value: Number(hour.net_sales) })))}</VisualCard>
    <VisualCard title="Cómo te pagaron" control={control}>{paymentTotal > 0 ? <div className="flex flex-wrap items-center gap-5">
      <div className="relative h-28 w-28 shrink-0 rounded-full" style={{ background: `conic-gradient(${slices.join(",")})` }} role="img" aria-label="Distribución de cobros brutos por método de pago"><div className="absolute inset-5 flex flex-col items-center justify-center rounded-full bg-white"><span className="text-[10px] text-kova-muted">Cobros</span><strong className="text-xs tabular-nums">{formatMoney(paymentTotal)}</strong></div></div>
      <ul className="min-w-0 flex-1 space-y-2">{payments.map((payment, index) => <li key={payment.method} className="flex items-center gap-2 text-xs"><span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: colors[index % colors.length] }} aria-hidden="true" /><span className="flex-1">{reasonLabel(payment.method)}</span><strong className="tabular-nums">{Math.round(Number(payment.amount) / paymentTotal * 100)}%</strong><span className="sr-only">{formatMoney(payment.amount)}</span></li>)}</ul>
    </div> : <p className="py-5 text-sm text-kova-muted">Sin cobros registrados.</p>}<p className="mt-4 text-[11px] text-kova-muted">Cobros antes de devoluciones · {formatMoney(story.summary.refund_total)} devuelto.</p></VisualCard>
  </div>;
}
