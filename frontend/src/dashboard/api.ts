import type { BillingSubscription } from "@/billing/types";
import type { StockItem } from "@/inventory/types";
import type { OnboardingState } from "@/onboarding/api";
import type { BusinessStoryReport, SalesByHourRow, SalesSummary } from "@/reports/types";
import type { DashboardControl, DashboardScope } from "./controlTypes";

export type DashboardPeriod = "day" | "week" | "month";
export type DashboardOverview = {
  story: BusinessStoryReport | null;
  summary?: SalesSummary;
  advanced_reports_available?: boolean;
  hourly: SalesByHourRow[];
  previous_summary: SalesSummary;
  /** Moment of the read in the business time zone (ISO with offset). Optional:
   * an older backend may briefly serve an installed PWA during recovery. */
  as_of?: string;
  /** Previous period up to the same elapsed time as the current one. */
  previous_comparable_summary?: SalesSummary;
  previous_hourly?: SalesByHourRow[];
  timezone: string;
  active_catalog_count: number;
  tracked_inventory_count: number;
  low_stock_items: StockItem[];
  active_employee_count: number | null;
  closed_shift_count: number;
  billing: BillingSubscription | null;
  onboarding: OnboardingState;
  control_center?: DashboardControl | null;
};

export async function getDashboardOverview(period: DashboardPeriod, branch: DashboardScope = "all"): Promise<DashboardOverview | null> {
  const response = await fetch(`/api/v1/reports/dashboard?${new URLSearchParams({ period, branch_id: branch })}`, {
    cache: "no-store",
  });
  // An older backend may briefly serve an installed PWA during recovery. Only
  // an absent endpoint enables the existing read path; auth/server errors stop.
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`No se pudo cargar el panel (${response.status}).`);
  return response.json() as Promise<DashboardOverview>;
}
