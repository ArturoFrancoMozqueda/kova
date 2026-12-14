import { hasPlanFeature } from "@/billing/entitlements";
import { BasicSalesReportView } from "@/reports/BasicSalesReportView";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { useAuth } from "@/auth/useAuth";
import { BILLING_VIEW_PERMISSION, REPORTS_VIEW_ALL_PERMISSION, permissionsForSession } from "@/auth/permissions";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import {
  DEFAULT_TIMEZONE,
  daysAgoInTimezone,
  formatDayLong,
  formatDayWithWeekday,
  todayInTimezone,
  yesterdayInTimezone,
} from "@/i18n/date";
import { formatMoney, reasonLabel } from "@/orders/format";
import { getBusinessStory, getSalesByHour, getSalesSummary } from "@/reports/api";
import { listProducts } from "@/catalog/api";
import { listLowStock, listStock } from "@/inventory/api";
import { getBillingSubscription } from "@/billing/api";
import { getOnboardingState, type OnboardingState } from "@/onboarding/api";
import { getBusinessProfile, listEmployees } from "@/settings/api";
import { listClosedShifts } from "@/shifts/api";
import type { BillingSubscription } from "@/billing/types";
import type { BusinessStoryReport, SalesByHourRow, SalesSummary, PaymentBreakdown, TopProducts } from "@/reports/types";
import { formatHourRange, topHoursByNetSales, totalNetSales } from "@/reports/hours";
import type { StockItem } from "@/inventory/types";
import { InsightStrip } from "./InsightStrip";
import { BusinessHealthCard } from "./BusinessHealthCard";
import { BusinessActivityRecap } from "./BusinessActivityRecap";
import { BusinessControlCenter } from "./BusinessControlCenter";
import { DashboardVisualOverview, DashboardSalesMix } from "./DashboardVisualOverview";
import { businessHourOf } from "./visualData";
import { DashboardSkeleton } from "./DashboardSkeleton";
import { DashboardBranches, DashboardDeviceStatus, DashboardScopeToolbar, DashboardViewLink } from "./DashboardSupervision";
import type { DashboardControl, DashboardScope, ControlBranch } from "./controlTypes";
import type { WorkspaceNavigationContext } from "@/layout/workspaceNavigation";
import { paymentsFromStory, summaryFromStory, topProductsFromStory } from "./storyAdapters";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { DeltaChip } from "@/components/ui/stat-tile";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ArcKicker } from "@/components/ui/arc-kicker";
import { calculateSafeGrowth, MIN_MONEY_BASE } from "@/lib/growth";
import { copy } from "@/i18n/messages";
import { cn } from "@/lib/utils";
import { formatTenantName } from "@/lib/formatTenantName";
import { CountUp } from "@/components/brand/RealTime";
import { getDashboardOverview } from "./api";
import {
  ArrowRight,
  Package,
  BarChart3,
  Clock,
  CreditCard,
  Share2,
  ClipboardList,
  AlertCircle,
  CheckCircle2,
  Circle,
  Sparkles,
  Receipt,
  ShoppingBag,
  Undo2,
  X,
  type LucideIcon,
} from "lucide-react";

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready";
      identity: string | null;
      scope: DashboardScope;
      control: DashboardControl | null;
      summary: SalesSummary;
      yesterday: SalesSummary | null;
      payments: PaymentBreakdown;
      hourly: SalesByHourRow[];
      /** Comparison period by hour and the last elapsed business hour; only
       * the overview endpoint returns them. */
      previousHourly: SalesByHourRow[];
      throughHour: number | null;
      topProducts: TopProducts;
      hasProducts: boolean;
      trackedInventoryCount: number;
      lowStockCount: number;
      lowStockItems: StockItem[];
      activeCatalogCount: number;
      activeEmployeeCount: number;
      closedShiftCount: number;
      activitySnapshotAvailable: boolean;
      hasActiveSubscription: boolean;
      billing: BillingSubscription | null;
      onboarding: OnboardingState | null;
      story: BusinessStoryReport | null;
      timezone: string;
      compareLabel: string;
    };

type Period = "day" | "week" | "month";

type PeriodRange = {
  current: { start: string; end: string };
  previous: { start: string; end: string };
  compareLabel: string;
  /** Label when the previous period is cut at the same elapsed time. */
  compareSoFarLabel: string;
};

function periodRanges(period: Period, timezone: string = DEFAULT_TIMEZONE): PeriodRange {
  const today = todayInTimezone(timezone);
  if (period === "day") {
    return {
      current: { start: today, end: today },
      previous: { start: yesterdayInTimezone(timezone), end: yesterdayInTimezone(timezone) },
      compareLabel: copy.dashboard.vsYesterday,
      compareSoFarLabel: copy.dashboard.vsYesterdaySoFar,
    };
  }
  if (period === "week") {
    return {
      current: { start: daysAgoInTimezone(timezone, 6), end: today },
      previous: { start: daysAgoInTimezone(timezone, 13), end: daysAgoInTimezone(timezone, 7) },
      compareLabel: copy.dashboard.vsLastWeek,
      compareSoFarLabel: copy.dashboard.vsLastWeekSoFar,
    };
  }
  return {
    current: { start: daysAgoInTimezone(timezone, 29), end: today },
    previous: { start: daysAgoInTimezone(timezone, 59), end: daysAgoInTimezone(timezone, 30) },
    compareLabel: copy.dashboard.vsLastMonth,
    compareSoFarLabel: copy.dashboard.vsLastMonthSoFar,
  };
}

function hourInTimezone(timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone: timezone,
    }).formatToParts(new Date());
    const hourPart = parts.find((part) => part.type === "hour")?.value;
    if (!hourPart) return new Date().getHours();
    const parsed = Number.parseInt(hourPart, 10);
    return Number.isFinite(parsed) ? parsed : new Date().getHours();
  } catch {
    return new Date().getHours();
  }
}

function getGreeting(timezone: string = DEFAULT_TIMEZONE): string {
  const hour = hourInTimezone(timezone);
  if (hour < 12) return copy.dashboard.greetingMorning;
  if (hour < 17) return copy.dashboard.greetingAfternoon;
  return copy.dashboard.greetingEvening;
}

function periodSubtitle(period: Period, timezone: string = DEFAULT_TIMEZONE): string {
  if (period === "week") return copy.dashboard.subtitleWeek;
  if (period === "month") return copy.dashboard.subtitleMonth;
  const formatted = formatDayLong(todayInTimezone(timezone));
  return copy.dashboard.subtitleToday(formatted);
}

function isBillingStep(actionTo: string): boolean {
  return actionTo.split(/[?#]/)[0] === "/settings/billing";
}

function OnboardingStepRow({ step, canViewBilling, primary = false }: {
  step: { label: string; desc: string; done: boolean; action: string; actionTo: string };
  primary?: boolean;
  canViewBilling: boolean;
}) {
  const billingRestricted = !canViewBilling && isBillingStep(step.actionTo);
  return (
    <div
      role={primary ? "group" : undefined}
      aria-label={primary ? "Siguiente paso" : undefined}
      className={cn(
        "flex flex-wrap items-start gap-3 rounded-lg p-3 transition-colors sm:flex-nowrap",
        step.done ? "opacity-60" : "bg-background border",
      )}
    >
      {step.done ? (
        <CheckCircle2 className="h-5 w-5 text-primary shrink-0 mt-0.5" />
      ) : (
        <Circle className="h-5 w-5 text-muted-foreground/40 shrink-0 mt-0.5" />
      )}
      <div className="flex-1 min-w-0">
        {primary && <p className="mb-1 text-xs font-semibold text-primary">Siguiente paso</p>}
        <p className={cn("text-sm font-medium", step.done && "line-through text-muted-foreground")}>
          {step.label}
        </p>
        <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">{step.desc}</p>
      </div>
      {!step.done && billingRestricted && (
        <p className="text-xs text-muted-foreground">Este paso lo completa el dueño del negocio.</p>
      )}
      {!step.done && step.actionTo && !billingRestricted && (
        <Link to={step.actionTo} className={primary
          ? buttonVariants({ size: "sm" })
          : "inline-flex min-h-11 shrink-0 items-center rounded-kova-md px-2 text-sm font-medium text-primary hover:underline"}>
          {step.action} →
        </Link>
      )}
    </div>
  );
}

function OnboardingChecklist({
  hasProducts,
  orderCount,
  trackedInventoryCount,
  hasActiveSubscription,
  canViewBilling,
  onboarding,
  tenantName,
  tieredPlan,
}: {
  hasProducts: boolean;
  orderCount: number;
  trackedInventoryCount: number;
  hasActiveSubscription: boolean;
  canViewBilling: boolean;
  onboarding: OnboardingState | null;
  tenantName: string;
  tieredPlan: boolean;
}) {
  const billingLabel = tieredPlan ? "Elige el plan para tu negocio" : copy.dashboard.onboardingStep1Label;
  const billingDescription = tieredPlan ? "Consulta los planes disponibles en Suscripción para continuar cuando termine tu prueba." : copy.dashboard.onboardingStep1Desc;
  const fallbackSteps = [
    {
      label: billingLabel,
      desc: billingDescription,
      done: hasActiveSubscription,
      action: copy.dashboard.onboardingStep1Action,
      actionTo: "/settings/billing",
    },
    {
      label: copy.dashboard.onboardingStep2Label,
      desc: copy.dashboard.onboardingStep2Desc,
      done: hasProducts,
      action: copy.dashboard.onboardingStep2Action,
      actionTo: "/catalog",
    },
    {
      label: copy.dashboard.onboardingStep3Label,
      desc: copy.dashboard.onboardingStep3Desc,
      done: trackedInventoryCount > 0,
      action: copy.dashboard.onboardingStep3Action,
      actionTo: "/inventory",
    },
    {
      label: copy.dashboard.onboardingStep4Label,
      desc: copy.dashboard.onboardingStep4Desc,
      done: orderCount > 0,
      action: copy.dashboard.onboardingStep4Action,
      actionTo: "/register",
    },
  ];
  const steps = onboarding
    ? onboarding.steps.map((step) => {
        // Frontend overrides: the backend snapshot can lag behind the
        // billing event, so trust the live subscription state for the
        // plan/billing step and the local signals for the rest.
        let done = step.completed;
        const key = step.key.toLowerCase();
        if (key.includes("plan") || key.includes("subscription") || key.includes("billing")) {
          done = done || hasActiveSubscription;
        } else if (key.includes("product")) {
          done = done || hasProducts;
        } else if (key.includes("sale") || key.includes("order")) {
          done = done || orderCount > 0;
        } else if (key.includes("inventory") || key.includes("stock")) {
          done = done || trackedInventoryCount > 0;
        }
        return {
          label: tieredPlan && isBillingStep(step.action_path) ? billingLabel : copy.dashboard.onboardingStepLabel(step.key) ?? step.label,
          desc: tieredPlan && isBillingStep(step.action_path) ? billingDescription : copy.dashboard.onboardingStepDesc(step.key),
          done,
          action: copy.dashboard.onboardingStepAction(step.key),
          actionTo: step.action_path,
        };
      })
    : fallbackSteps;

  // Activating the plan is tracked by the billing banner and trial chip; it
  // shouldn't keep the setup checklist open once the business can sell.
  const setupSteps = steps.filter((step) => !isBillingStep(step.actionTo));
  const allDone = (setupSteps.length > 0 ? setupSteps : steps).every((s) => s.done);
  const doneCount = steps.filter((s) => s.done).length;
  const nextStepIndex = steps.findIndex((step) => !step.done);

  // Owners can hide the checklist; it's a UI preference only (no auth data),
  // namespaced per business like the celebration flag.
  const hiddenKey = `kova-onboarding-hidden:${tenantName || "default"}`;
  const [hidden, setHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem(hiddenKey) === "1";
    } catch {
      return false;
    }
  });
  const hideChecklist = () => {
    setHidden(true);
    try {
      localStorage.setItem(hiddenKey, "1");
    } catch {
      // ignore — it stays hidden until reload
    }
  };

  // One-time celebration when the checklist is first completed. The flag is
  // namespaced per business so a shared browser doesn't suppress it for a
  // second account. A returning, already-celebrated owner sees nothing.
  const celebratedKey = `kova-onboarding-celebrated:${tenantName || "default"}`;
  const [celebrationDismissed, setCelebrationDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(celebratedKey) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (allDone && !celebrationDismissed) {
      try {
        localStorage.setItem(celebratedKey, "1");
      } catch {
        // ignore — celebration just shows until reload
      }
    }
  }, [allDone, celebrationDismissed, celebratedKey]);

  if (allDone) {
    if (celebrationDismissed) return null;
    return (
      <Card className="border-kova-growth/30 bg-kova-growth/5 animate-fade-in">
        <CardContent className="flex flex-wrap items-center gap-3 px-5 py-3 sm:flex-nowrap">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-kova-growth/15 text-kova-growth">
            <Sparkles className="h-5 w-5" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-base font-semibold text-kova-ink">
              {copy.dashboard.onboardingDoneTitle}
            </p>
            <p className="mt-1 text-sm text-muted-foreground lg:hidden">
              {copy.dashboard.onboardingDoneBody}
            </p>
            <Link
              to="/reports"
              className="mt-1 inline-flex min-h-9 items-center text-sm font-medium text-kova-blue hover:underline"
            >
              {copy.dashboard.onboardingDoneCta}
            </Link>
          </div>
          <button
            type="button"
            onClick={() => setCelebrationDismissed(true)}
            aria-label={copy.dashboard.onboardingDoneDismiss}
            className="shrink-0 rounded-md p-1 text-muted-foreground/60 transition-colors hover:bg-kova-growth/10 hover:text-kova-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </CardContent>
      </Card>
    );
  }

  if (hidden) return null;

  return (
    <Card className="border-kova-blue/20 bg-kova-blue/[0.04] animate-fade-in">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold leading-none tracking-tight">{copy.dashboard.onboardingTitle}</h2>
          <div className="flex items-center gap-1">
            <span className="text-xs text-muted-foreground tabular-nums">
              {doneCount}/{steps.length}
            </span>
            <button
              type="button"
              onClick={hideChecklist}
              className="inline-flex min-h-11 items-center rounded-kova-md px-2 text-sm font-medium text-kova-muted transition-colors hover:text-kova-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copy.dashboard.onboardingHide}
            </button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">{copy.dashboard.onboardingSubtitle}</p>
        {/* Progress bar */}
        <div className="h-1.5 rounded-full bg-muted mt-2 overflow-hidden">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-500 ease-standard"
            style={{ width: `${(doneCount / steps.length) * 100}%` }}
          />
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pt-0">
        {nextStepIndex >= 0 && <OnboardingStepRow step={steps[nextStepIndex]} canViewBilling={canViewBilling} primary />}
        {steps.length > 1 && (
          <details>
            <summary className="cursor-pointer rounded-md py-2 text-sm font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              Ver los demás pasos
            </summary>
            <div className="mt-2 space-y-3">
              {steps.map((step, index) => index === nextStepIndex ? null : (
                <OnboardingStepRow key={index} step={step} canViewBilling={canViewBilling} />
              ))}
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * This period against the previous one on the same scale. Replaces the plain
 * "Periodo anterior" row when both amounts exist. Static, no entry animation.
 */
function PeriodComparisonBars({ current, previous }: { current: number; previous: number }) {
  const max = Math.max(current, previous);
  const rows = [
    { id: "current", label: "Actual", value: current, fill: "bg-white", amount: null },
    { id: "previous", label: copy.dashboard.previousPeriod, value: previous, fill: "bg-white/40", amount: formatMoney(previous) },
  ];
  return (
    <div role="img" aria-label={`Este periodo ${formatMoney(current)} contra el periodo anterior ${formatMoney(previous)}`}
      className="mt-3 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-white/20 pt-3 text-sm">
      {rows.map(row => (
        <Fragment key={row.id}>
          <span aria-hidden="true" className="text-kova-on-ink/80">{row.label}</span>
          <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-white/10">
            <span className={cn("block h-full rounded-full", row.fill)} style={{ width: `${Math.max(0, row.value) / max * 100}%` }} />
          </span>
          <span aria-hidden="true" className="font-medium tabular-nums">{row.amount}</span>
        </Fragment>
      ))}
    </div>
  );
}

function DashboardExecutiveSummary({
  summary,
  previous,
  compareLabel,
}: {
  summary: SalesSummary;
  previous: SalesSummary | null;
  compareLabel: string;
}) {
  const currentNet = Number(summary.net_sales);
  const previousNet = previous ? Number(previous.net_sales) : null;
  const avgTicket = summary.order_count > 0 ? currentNet / summary.order_count : 0;
  const growth = calculateSafeGrowth(currentNet, previousNet, { minBase: MIN_MONEY_BASE });
  const secondaryMetrics: { label: string; value: string; detail: string; icon: LucideIcon; tone: string }[] = [
    {
      icon: ShoppingBag,
      tone: "bg-primary/10 text-kova-blue",
      label: copy.dashboard.orders,
      value: String(summary.order_count),
      detail: summary.void_count > 0
        ? copy.dashboard.voidedCount(summary.void_count)
        : copy.dashboard.noVoidsToday,
    },
    {
      icon: Receipt,
      tone: "bg-success/10 text-kova-growth",
      label: copy.dashboard.avgTicket,
      value: formatMoney(avgTicket),
      detail: copy.dashboard.perCompletedOrder,
    },
    {
      icon: Undo2,
      tone: summary.refund_count > 0 ? "bg-warning/15 text-warning-strong" : "bg-kova-mist text-kova-muted",
      label: copy.dashboard.refunds,
      value: String(summary.refund_count),
      detail: formatMoney(summary.refund_total),
    },
  ];

  return (
    <Card className="overflow-hidden border-0 ring-1 ring-kova-border">
      <div className="grid lg:grid-cols-[minmax(0,1.4fr)_minmax(180px,0.8fr)]">
        <div className="min-w-0 bg-kova-ink p-5 text-kova-on-ink">
          <p className="text-xs font-medium uppercase tracking-[0.14em] text-kova-on-ink/80">
            {copy.dashboard.netSales}
          </p>
          <div className="mt-3 flex flex-wrap items-baseline gap-3">
            <p aria-label="Ventas netas del periodo" className="break-words text-4xl font-semibold tracking-[-0.04em] tabular-nums sm:text-5xl">
              <CountUp value={currentNet} format={(value) => formatMoney(value)} />
            </p>
            <div className="rounded-kova-sm bg-white px-2.5 py-1.5">
              <DeltaChip growth={growth} current={currentNet} previous={previousNet ?? 0} format="money" compareLabel={compareLabel} />
            </div>
          </div>
          <p className="mt-2 text-sm text-kova-on-ink/80 tabular-nums">
            {copy.dashboard.grossSuffix(formatMoney(summary.gross_sales))}
          </p>
          {previousNet !== null && Math.max(currentNet, previousNet) > 0 ? (
            <PeriodComparisonBars current={currentNet} previous={previousNet} />
          ) : (
            <div className="mt-4 flex flex-wrap items-baseline justify-between gap-2 border-t border-white/20 pt-4 text-sm">
              <span className="text-kova-on-ink/80">{copy.dashboard.previousPeriod}</span>
              <span className="font-medium tabular-nums">{previousNet !== null ? formatMoney(previousNet) : copy.dashboard.noComparison}</span>
            </div>
          )}
        </div>
        <dl className="divide-y divide-kova-border">
          {secondaryMetrics.map((metric) => (
            <div key={metric.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-5 py-3">
              <dt className="flex min-w-0 items-center gap-2.5 text-sm text-kova-muted">
                <span aria-hidden="true" className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-kova-md", metric.tone)}>
                  <metric.icon className="h-4 w-4" />
                </span>
                <span className="min-w-0">{metric.label}</span>
              </dt>
              <dd className="text-xl font-semibold tracking-tight text-kova-ink tabular-nums">{metric.value}</dd>
              <dd className="col-span-2 mt-1 text-xs text-kova-tertiary">{metric.detail}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Card>
  );
}

export default function DashboardView() {
  const { state } = useAuth();
  return hasPlanFeature(state.status === "authenticated" ? state.commercialAccess : undefined, "advanced_reports")
    ? <AdvancedDashboardView /> : <BasicSalesReportView dashboard />;
}

function AdvancedDashboardView() {
  useDocumentTitle(copy.documentTitles.dashboard);
  const { state } = useAuth();
  const navigation = useOutletContext<WorkspaceNavigationContext | undefined>();
  const canManageBusiness = state.status === "authenticated"
    && (state.user.role === "owner" || state.user.role === "manager");
  const canViewBilling = state.status === "authenticated"
    && permissionsForSession(state.user.role, state.authMethod).has(BILLING_VIEW_PERMISSION);
  const canViewReports = state.status === "authenticated"
    && permissionsForSession(state.user.role, state.authMethod).has(REPORTS_VIEW_ALL_PERMISSION);
  const canUseTaskActions = state.status === "authenticated" && state.sessionMode !== "offline";
  const tenantName = formatTenantName(state.status === "authenticated" ? state.tenantName : "");
  const identity = state.status === "authenticated" ? `${state.tenantId}:${state.user.id}:${state.user.role}:${state.sessionMode}` : null;
  const [scopeSelection, setScopeSelection] = useState({ identity, value: "all" as DashboardScope });
  const selectedScope = scopeSelection.identity === identity ? scopeSelection.value : "all";
  const [scopeChoices, setScopeChoices] = useState<{ identity: string | null; branches: ControlBranch[]; canViewAll: boolean; effective: string }>({ identity: null, branches: [], canViewAll: true, effective: "all" });
  const setSelectedScope = (value: DashboardScope) => setScopeSelection({ identity, value });
  const [storedLoadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const loadState: LoadState = storedLoadState.status === "ready" && (storedLoadState.identity !== identity || storedLoadState.scope !== selectedScope)
    ? { status: "loading" }
    : storedLoadState;
  const [period, setPeriod] = useState<Period>("day");
  const requestIdRef = useRef(0);

  const load = useCallback(async (selected: Period) => {
    const requestId = ++requestIdRef.current;
    setLoadState({ status: "loading" });
    try {
      const overview = await getDashboardOverview(selected, selectedScope);
      if (requestId !== requestIdRef.current) return;
      if (overview !== null) {
        const control = overview.control_center ?? null;
        if (control) setScopeChoices({ identity, branches: control.branches, canViewAll: control.scope.can_view_all, effective: control.scope.branch_id ?? "all" });
        const story = overview.story;
        if (!story) throw new Error("El análisis no está disponible para este plan.");
        const subscriptionStatus = overview.billing?.subscription?.status;
        // The current period runs until now: compare it with the previous one
        // up to the same elapsed time. Only an older backend lacks that cut.
        const comparable = overview.previous_comparable_summary ?? null;
        const ranges = periodRanges(selected, overview.timezone);
        setLoadState({
          status: "ready", identity, story, scope: selectedScope, control,
          summary: summaryFromStory(story), yesterday: comparable ?? overview.previous_summary,
          payments: paymentsFromStory(story), hourly: overview.hourly,
          previousHourly: overview.previous_hourly ?? [],
          throughHour: selected === "day" ? businessHourOf(overview.as_of) ?? hourInTimezone(overview.timezone) : null,
          topProducts: topProductsFromStory(story),
          hasProducts: overview.active_catalog_count > 0,
          trackedInventoryCount: overview.tracked_inventory_count,
          lowStockCount: overview.low_stock_items.length,
          lowStockItems: overview.low_stock_items,
          activeCatalogCount: overview.active_catalog_count,
          activeEmployeeCount: overview.active_employee_count ?? 0,
          closedShiftCount: overview.closed_shift_count,
          activitySnapshotAvailable: true,
          hasActiveSubscription: subscriptionStatus === "active" || subscriptionStatus === "trialing",
          billing: overview.billing, onboarding: overview.onboarding,
          timezone: overview.timezone,
          compareLabel: comparable ? ranges.compareSoFarLabel : ranges.compareLabel,
        });
        return;
      }
      // These reads do not depend on the tenant's timezone. Start them alongside
      // the profile so a cold coordinator does not add another serial round trip.
      const context = Promise.all([
        listProducts().catch(() => [] as Awaited<ReturnType<typeof listProducts>>),
        listStock().catch(() => [] as Awaited<ReturnType<typeof listStock>>),
        listLowStock().catch(() => [] as Awaited<ReturnType<typeof listLowStock>>),
        getBillingSubscription().catch(() => null),
        getOnboardingState().catch(() => null),
        listEmployees().catch(() => [] as Awaited<ReturnType<typeof listEmployees>>),
        listClosedShifts().catch(() => [] as Awaited<ReturnType<typeof listClosedShifts>>),
      ]);
      // Fetch the tenant timezone first so date ranges are computed against the
      // operator's local day, not UTC. Falls back to America/Mexico_City.
      const profileEarly = await getBusinessProfile().catch(() => null);
      const tz = profileEarly?.timezone || DEFAULT_TIMEZONE;
      const { current, previous, compareLabel } = periodRanges(selected, tz);

      // The current-period story already contains the sales summary, payment
      // mix and product drivers, so those three endpoints are no longer
      // fetched; adapters below reshape the story into their exact shapes.
      // The story becomes the one hard-required fetch (it shares the same
      // billing/permission gate as the endpoints it replaces).
      const [details, hourly, previousSummary, story] = await Promise.all([
        context,
        getSalesByHour(current.start, current.end).catch(() => [] as SalesByHourRow[]),
        getSalesSummary(previous.start, previous.end).catch(() => null),
        getBusinessStory(current.start, current.end),
      ]);
      const [productsResult, stock, lowStock, billing, onboarding, employees, closedShifts] = details;
      const profile = profileEarly;
      const summary = summaryFromStory(story);
      const payments = paymentsFromStory(story);
      const topProducts = topProductsFromStory(story);

      const subscriptionStatus = billing?.subscription?.status;

      if (requestId !== requestIdRef.current) return;
      setLoadState({
        status: "ready",
        identity,
        scope: selectedScope,
        control: null,
        summary,
        yesterday: previousSummary,
        payments,
        hourly,
        previousHourly: [],
        // The legacy read compares against the full previous period, but the
        // line still stops at the current business hour.
        throughHour: selected === "day" ? hourInTimezone(tz) : null,
        topProducts,
        hasProducts: productsResult.some((p) => p.is_active),
        trackedInventoryCount: stock.length,
        lowStockCount: lowStock.length,
        lowStockItems: lowStock,
        activeCatalogCount: productsResult.filter((p) => p.is_active).length,
        activeEmployeeCount: employees.filter((employee) => employee.is_active).length,
        closedShiftCount: closedShifts.length,
        // Legacy optional reads can fail independently. Do not advertise their
        // fallback empty arrays as a verified operational snapshot.
        activitySnapshotAvailable: false,
        hasActiveSubscription: subscriptionStatus === "active" || subscriptionStatus === "trialing",
        billing,
        onboarding,
        story,
        timezone: profile?.timezone || DEFAULT_TIMEZONE,
        compareLabel,
      });
    } catch {
      if (requestId !== requestIdRef.current) return;
      setLoadState({ status: "error" });
    }
  }, [identity, selectedScope]);

  useEffect(() => {
    void load(period);
    return () => { requestIdRef.current += 1; };
  }, [load, period, identity]);

  const tenantTimezone = loadState.status === "ready" ? loadState.timezone : DEFAULT_TIMEZONE;
  const greeting = getGreeting(tenantTimezone);
  const liveControl = loadState.status === "ready" ? loadState.control : null;
  const choices = scopeChoices.identity === identity ? scopeChoices : null;

  return (
    <ViewLayout width="wide" className="animate-fade-in">
      {/* Keep business identity and the selected sales period visible together. */}
      <div className="mb-2">
        <ViewHeader
          eyebrow={`${tenantName ? `${greeting}, ${tenantName}` : greeting}${loadState.status === "ready" && !liveControl ? " · Sucursal operativa" : ""}`}
          title="Centro de control"
          meta={periodSubtitle(period, tenantTimezone)}
          actions={
            <SegmentedControl
              ariaLabel={copy.dashboard.periodLabel}
              options={[
                { value: "day", label: copy.dashboard.periodDay },
                { value: "week", label: copy.dashboard.periodWeek },
                { value: "month", label: copy.dashboard.periodMonth },
              ] as const}
              value={period}
              onValueChange={setPeriod}
            />
          }
        />
      </div>

      {canManageBusiness && canUseTaskActions && choices && (
        <DashboardScopeToolbar
          scope={liveControl?.scope.branch_id ?? (liveControl?.scope.kind === "all" ? "all" : selectedScope === "all" ? choices.effective : selectedScope)}
          branches={choices.branches} canViewAll={choices.canViewAll}
          loading={loadState.status === "loading"} generatedAt={liveControl?.generated_at ?? null}
          timezone={tenantTimezone} onScope={setSelectedScope} onRefresh={() => void load(period)}
        />
      )}
      {loadState.status === "loading" && <DashboardSkeleton
        scopePending={canManageBusiness && canUseTaskActions && !choices}
        branchCount={selectedScope === "all" ? choices?.branches.length || 2 : 1}
      />}
      {loadState.status === "ready" && liveControl && loadState.story && <>
        <DashboardVisualOverview story={loadState.story} hourly={loadState.hourly} previous={loadState.yesterday}
          compareLabel={loadState.compareLabel} byHour={period === "day"} control={liveControl} destinations={navigation?.destinations ?? []}
          previousHourly={loadState.previousHourly} throughHour={loadState.throughHour} previousLabel={copy.dashboard.yesterdayLabel} />
        <DashboardBranches control={liveControl} onScope={setSelectedScope} />
        <DashboardSalesMix story={loadState.story} hourly={loadState.hourly} control={liveControl} />
      </>}
      {loadState.status === "ready" && !liveControl && (
        <section aria-label={copy.dashboard.arcNow} className="mb-6 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <ArcKicker label={copy.dashboard.arcNow} />
            {canManageBusiness && canUseTaskActions && navigation?.destinations.length ? (
              <a href="#business-control" className="inline-flex min-h-11 items-center gap-1 rounded-kova-md px-2 text-sm font-medium text-kova-blue hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kova-blue">
                Explorar mi negocio <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </a>
            ) : null}
          </div>
          <div className="grid items-stretch gap-5 xl:grid-cols-[minmax(0,1.8fr)_minmax(300px,1fr)]">
            <div className="min-w-0 space-y-4">
              <DashboardExecutiveSummary
                summary={loadState.summary}
                previous={loadState.yesterday}
                compareLabel={loadState.compareLabel}
              />

              <InsightStrip
                show="banner"
                suppressLowStock={Boolean(liveControl)}
                summary={loadState.summary}
                yesterday={loadState.yesterday}
                hourly={loadState.hourly}
                topProducts={loadState.topProducts}
                lowStock={loadState.lowStockItems}
                compareLabel={loadState.compareLabel}
              />

              {/* Priorities follow the evidence; no empty heading when all is clear. */}
              {!liveControl && <InsightStrip
                show="actions"
                summary={loadState.summary}
                yesterday={loadState.yesterday}
                hourly={loadState.hourly}
                topProducts={loadState.topProducts}
                lowStock={loadState.lowStockItems}
                compareLabel={loadState.compareLabel}
              />}
            </div>
            <BusinessHealthCard
              summary={loadState.summary}
              yesterday={loadState.yesterday}
              payments={loadState.payments}
              lowStockCount={loadState.lowStockCount}
              compareLabel={loadState.compareLabel}
            />
          </div>
        </section>
      )}

      {loadState.status === "ready" && (
        <div className="mb-6 empty:hidden">
          <OnboardingChecklist
            tieredPlan={state.status === "authenticated" && Boolean(state.commercialAccess?.plan_code && state.commercialAccess.plan_code !== "standard")}
            hasProducts={loadState.hasProducts}
            orderCount={loadState.summary.order_count}
            trackedInventoryCount={loadState.trackedInventoryCount}
            hasActiveSubscription={loadState.hasActiveSubscription}
            canViewBilling={canViewBilling}
            onboarding={loadState.onboarding}
            tenantName={tenantName}
          />
        </div>
      )}

      {canUseTaskActions && loadState.status !== "loading" && !liveControl && (
        <section className="mb-6 border-y border-kova-border py-3">
          <h2 className="sr-only">{copy.dashboard.quickActions}</h2>
          <div>
            {/* Two across on phones (descriptions hidden) so the shortcuts cost
                two short rows instead of four tall ones. */}
            <nav aria-label={copy.dashboard.quickActions} className="grid grid-cols-2 gap-2 lg:grid-cols-4">
              {[
                ...(canManageBusiness ? [
                  { to: "/operations-queue", icon: ClipboardList, iconClass: "bg-kova-mist text-kova-ink", label: "Ver pendientes", desc: "Seguimientos, citas y atención al cliente." },
                  { to: "/settings/public-catalog", icon: Share2, iconClass: "bg-kova-growth/10 text-kova-growth", label: "Compartir catálogo", desc: "Elige productos y publica tu enlace." },
                ] : []),
                { to: "/shifts", icon: Clock, iconClass: "bg-kova-mist text-kova-ink", label: "Revisar turnos", desc: "Consulta tus turnos y cortes de caja." },
                ...(canViewReports ? [
                  { to: "/reports", icon: BarChart3, iconClass: "bg-kova-blue/10 text-kova-blue", label: "Ver análisis", desc: copy.dashboard.viewReportsDesc },
                ] : []),
              ].map(({ to, icon: Icon, iconClass, label, desc }) => (
                <DashboardViewLink key={to} control={liveControl} to={to} className="group rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kova-blue focus-visible:ring-offset-2">
                  <div className="flex h-full items-center gap-3 rounded-kova-md px-2 py-2 transition-colors duration-hover ease-standard hover:bg-white active:bg-kova-blue/5">
                    <div className={`flex h-9 w-9 items-center justify-center rounded-lg ${iconClass} shrink-0 transition-transform duration-hover ease-standard group-hover:scale-105`}>
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium leading-tight">{label}</p>
                      <p className="hidden text-xs text-muted-foreground">{desc}</p>
                    </div>
                    <ArrowRight className="hidden h-4 w-4 shrink-0 -translate-x-1 text-muted-foreground opacity-0 transition-[opacity,transform] duration-hover ease-standard group-hover:translate-x-0 group-hover:opacity-100 sm:block" />
                  </div>
                </DashboardViewLink>
              ))}
            </nav>
          </div>
        </section>
      )}

      {loadState.status === "ready" && !liveControl && (
        <p className="mb-3 text-xs text-kova-muted">Vista de la sucursal operativa. El resumen consolidado y los pendientes no están disponibles en esta consulta.</p>
      )}
      {canManageBusiness && canUseTaskActions && (
        <BusinessControlCenter
          control={liveControl}
          loading={loadState.status === "loading"}
          destinations={navigation?.destinations ?? []}
          snapshot={loadState.status === "ready" && loadState.activitySnapshotAvailable ? {
            orderCount: loadState.summary.order_count,
            activeCatalogCount: loadState.activeCatalogCount,
            lowStockCount: loadState.lowStockCount,
          } : null}
        />
      )}

      {liveControl && <DashboardDeviceStatus />}
      {loadState.status === "error" && (
        <Card className="border-destructive/50">
          <CardContent className="flex items-center gap-4 p-6">
            <AlertCircle className="h-8 w-8 text-destructive shrink-0" />
            <div>
              <p className="font-medium">{copy.dashboard.loadError}</p>
              <p className="text-sm text-muted-foreground">{copy.dashboard.connectionHint}</p>
            </div>
            <Button variant="outline" onClick={() => void load(period)} className="ml-auto">
              {copy.dashboard.retry}
            </Button>
          </CardContent>
        </Card>
      )}

      {loadState.status === "ready" && !liveControl && (
        // Sections settle in reading order once per resolved period (same
        // capped CSS sequence as Análisis; numbers never tween).
        <div className="kv-stagger space-y-6">
          <ArcKicker label="Detrás de tus resultados" />
          {canManageBusiness && loadState.activitySnapshotAvailable && !liveControl && (
            <BusinessActivityRecap
              activeCatalogCount={loadState.activeCatalogCount}
              trackedInventoryCount={loadState.trackedInventoryCount}
              closedShiftCount={loadState.closedShiftCount}
            />
          )}

          <TrialValueRecap
            billing={loadState.billing}
            orderCount={loadState.summary.order_count}
            netSales={loadState.summary.net_sales}
            activeCatalogCount={loadState.activeCatalogCount}
            activeEmployeeCount={loadState.activeEmployeeCount}
            closedShiftCount={loadState.closedShiftCount}
            story={loadState.story}
          />

          {/* Charts — collapse to a single explainer when there's no activity at all */}
          {loadState.payments.payments.length === 0 &&
          loadState.topProducts.products.length === 0 &&
          topHoursByNetSales(loadState.hourly, 3).length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 px-6 py-10 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[color:var(--kova-mist)] text-[color:var(--kova-blue)]">
                  <BarChart3 className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-semibold">{copy.dashboard.noActivityTitle}</p>
                  <p className="max-w-md text-sm text-muted-foreground">{copy.dashboard.noActivityBody}</p>
                </div>
                <DashboardViewLink control={liveControl}
                  to="/register"
                  className="mt-1 inline-flex items-center gap-1 text-sm font-semibold text-[color:var(--kova-blue)] hover:underline"
                >
                  {copy.dashboard.noActivityCta}
                  <ArrowRight className="h-4 w-4" />
                </DashboardViewLink>
              </CardContent>
            </Card>
          ) : (
            <>
              <div className="grid gap-4 md:grid-cols-2">
                {/* Top hours: proportional bar plus period share; deep hourly analysis lives in Reportes */}
                <Card>
                  <CardHeader>
                    <h2 className="flex items-center justify-between gap-2 text-lg font-semibold leading-none tracking-tight">
                      <span className="flex items-center gap-2">
                        <Clock className="h-4 w-4" />
                        {copy.dashboard.topHoursTitle}
                      </span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                        {copy.dashboard.topHoursBadge}
                      </span>
                    </h2>
                    <p className="text-sm text-muted-foreground">{copy.dashboard.topHoursSubtitle}</p>
                  </CardHeader>
                  <CardContent>
                    {(() => {
                      const topHours = topHoursByNetSales(loadState.hourly, 3);
                      if (topHours.length === 0) {
                        return (
                          <p className="text-sm text-muted-foreground py-6 text-center">
                            {copy.dashboard.topHoursEmpty}
                          </p>
                        );
                      }
                      const dayTotal = totalNetSales(loadState.hourly);
                      const peak = Number(topHours[0].net_sales);
                      return (
                        <>
                          <div className="space-y-4">
                            {topHours.map((h, i) => {
                              const net = Number(h.net_sales);
                              const width = peak > 0 ? Math.max(6, (net / peak) * 100) : 0;
                              const share = dayTotal > 0 ? Math.round((net / dayTotal) * 100) : 0;
                              return (
                                <div key={h.hour} className="flex items-center gap-3">
                                  <span
                                    className={cn(
                                      "flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold shrink-0",
                                      i === 0 ? "bg-kova-blue text-white" : "bg-kova-mist text-kova-ink",
                                    )}
                                  >
                                    {i + 1}
                                  </span>
                                  <div className="flex-1 min-w-0">
                                    <div className="flex items-center justify-between gap-3">
                                      <p className="text-sm font-medium tabular-nums">{formatHourRange(h.hour)}</p>
                                      <span className="text-sm font-semibold shrink-0 tabular-nums">
                                        {formatMoney(h.net_sales)}
                                      </span>
                                    </div>
                                    <div className="mt-1.5 h-2 rounded-full bg-kova-mist overflow-hidden">
                                      <div
                                        className="h-full rounded-full bg-kova-blue transition-[width] duration-500 ease-standard"
                                        style={{ width: `${width}%` }}
                                      />
                                    </div>
                                    <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                                      <span>{copy.dashboard.topHoursOrders(h.order_count)}</span>
                                      <span className="tabular-nums">{copy.dashboard.topHoursShareOfDay(share)}</span>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          <DashboardViewLink control={liveControl}
                            to="/reports"
                            className="mt-2 inline-flex min-h-11 items-center gap-1 rounded-kova-md text-sm font-semibold text-[color:var(--kova-blue)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kova-blue focus-visible:ring-offset-2"
                          >
                            {copy.dashboard.topHoursViewMore}
                            <ArrowRight className="h-4 w-4" />
                          </DashboardViewLink>
                        </>
                      );
                    })()}
                  </CardContent>
                </Card>

                {/* Payment Breakdown */}
                <Card>
                  <CardHeader>
                    <h2 className="flex items-center gap-2 text-lg font-semibold leading-none tracking-tight">
                      <CreditCard className="h-4 w-4" />
                      {copy.dashboard.paymentBreakdown}
                    </h2>
                  </CardHeader>
                  <CardContent>
                    <p className="mb-3 text-xs text-muted-foreground">{copy.dashboard.paymentBreakdownBasis}</p>
                    {loadState.payments.payments.length === 0 ? (
                      <p className="text-sm text-muted-foreground py-6 text-center">
                        {copy.dashboard.noPaymentsToday}
                      </p>
                    ) : (
                      (() => {
                        const segColors = [
                          "bg-kova-ink",
                          "bg-kova-blue",
                          "bg-kova-growth",
                          "bg-warning",
                          "bg-kova-tertiary",
                        ];
                        const total = loadState.payments.payments.reduce(
                          (sum, x) => sum + Number(x.amount), 0,
                        );
                        return (
                          <div className="space-y-4">
                            {/* Single stacked bar */}
                            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-kova-mist">
                              {loadState.payments.payments.map((p, i) => {
                                const pct = total > 0 ? (Number(p.amount) / total) * 100 : 0;
                                return (
                                  <div
                                    key={p.method}
                                    className={`h-full ${segColors[i % segColors.length]} transition-[width] duration-500 ease-standard`}
                                    style={{ width: `${pct}%` }}
                                  />
                                );
                              })}
                            </div>
                            {/* Legend */}
                            <div className="space-y-2">
                              {loadState.payments.payments.map((p, i) => {
                                const pct = total > 0 ? Math.round((Number(p.amount) / total) * 100) : 0;
                                return (
                                  <div key={p.method} className="flex items-center justify-between gap-3 text-sm">
                                    <span className="flex items-center gap-2">
                                      <span className={`h-2.5 w-2.5 rounded-sm ${segColors[i % segColors.length]}`} />
                                      {reasonLabel(p.method)}
                                    </span>
                                    <span className="flex items-baseline gap-2 tabular-nums">
                                      <span className="font-semibold text-kova-ink">{pct}%</span>
                                      <span className="text-xs text-muted-foreground">{formatMoney(p.amount)}</span>
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()
                    )}
                  </CardContent>
                </Card>
              </div>

              {/* Top Products — full width below the two-column row */}
              <Card>
                <CardHeader>
                  <h2 className="flex items-center gap-2 text-lg font-semibold leading-none tracking-tight">
                    <Package className="h-4 w-4" />
                    {copy.dashboard.topProducts}
                  </h2>
                </CardHeader>
                <CardContent>
                  {loadState.topProducts.products.length === 0 ? (
                    <p className="text-sm text-muted-foreground py-6 text-center">
                      {copy.dashboard.noSalesToday}
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {loadState.topProducts.products.slice(0, 5).map((p, i) => (
                        <div key={p.product_id} className="flex items-center gap-3">
                          <span
                            className={cn(
                              "flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold shrink-0",
                              i === 0 ? "bg-kova-blue text-white" : "bg-kova-mist text-kova-ink",
                            )}
                          >
                            {i + 1}
                          </span>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">{p.product_name}</p>
                            <p className="text-xs text-muted-foreground">
                              {copy.reportsView.soldCount(p.quantity_sold)}
                            </p>
                          </div>
                          <span className="text-sm font-semibold shrink-0 tabular-nums">
                            {formatMoney(p.gross_sales)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          )}
        </div>
      )}
    </ViewLayout>
  );
}

function TrialValueRecap({
  billing,
  orderCount,
  netSales,
  activeCatalogCount,
  activeEmployeeCount,
  closedShiftCount,
  story,
}: {
  billing: BillingSubscription | null;
  orderCount: number;
  netSales: string;
  activeCatalogCount: number;
  activeEmployeeCount: number;
  closedShiftCount: number;
  story: BusinessStoryReport | null;
}) {
  const access = billing?.access;
  const subscriptionStatus = billing?.subscription?.status;
  const isTrial =
    access?.allowed &&
    (access.reason === "signup_trial" || access.reason === "trialing" || access.trialing) &&
    subscriptionStatus !== "active";
  if (!isTrial) return null;

  const bestDay = bestTrialDay(story);
  const metrics = [
    { label: copy.dashboard.trialRecapSales, value: String(orderCount) },
    { label: copy.dashboard.trialRecapCollected, value: formatMoney(netSales) },
    { label: copy.dashboard.trialRecapCatalog, value: String(activeCatalogCount) },
    { label: copy.dashboard.trialRecapEmployees, value: String(activeEmployeeCount) },
    { label: copy.dashboard.trialRecapClosedShifts, value: String(closedShiftCount) },
    { label: copy.dashboard.trialRecapBestDay, value: bestDay },
  ];

  return (
    <Card className="border-kova-blue/20 bg-kova-blue/[0.04]">
      <CardContent className="space-y-4 p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-kova-blue/10 text-kova-blue">
            <CreditCard className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{copy.dashboard.trialRecapTitle}</p>
            <p className="mt-1 text-sm leading-6 text-muted-foreground tabular-nums">
              {copy.dashboard.trialRecapBody(formatMoney(netSales))}
            </p>
          </div>
          <Link to="/settings/billing" className="shrink-0">
            <Button size="sm">
              {copy.dashboard.upgradeNudgeCta}
              <ArrowRight className="h-4 w-4" />
            </Button>
          </Link>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {metrics.map((metric) => (
            <div key={metric.label} className="rounded-lg border bg-white/70 p-3">
              <p className="text-xs text-muted-foreground">{metric.label}</p>
              <p className="mt-1 truncate text-sm font-semibold tabular-nums">{metric.value}</p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function bestTrialDay(story: BusinessStoryReport | null): string {
  const best = [...(story?.sales_by_day ?? [])].sort((a, b) => Number(b.net_sales) - Number(a.net_sales))[0];
  if (!best || best.order_count === 0) return copy.dashboard.trialRecapNoBestDay;
  return copy.dashboard.trialRecapBestDayValue(
    formatDayWithWeekday(best.date),
    formatMoney(best.net_sales),
  );
}
