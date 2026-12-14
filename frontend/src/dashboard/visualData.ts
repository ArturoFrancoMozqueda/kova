import { formatDayWithWeekday } from "@/i18n/date";
import { addDays, daysBetweenInclusive } from "@/reports/utils/dateRange";
import type { BusinessStoryReport, SalesByHourRow } from "@/reports/types";

/**
 * One point of the sales trend. `value` is null for hours that have not
 * happened yet: they are not drawn, never as $0. `previous` is the same hour
 * of the comparison period when the source returns it.
 */
export type SalesTrendPoint = { id: string; label: string; value: number | null; previous: number | null };

export type SalesTrendOptions = {
  /** Last elapsed hour of the current day in the business time zone. */
  throughHour?: number | null;
  /** Hourly buckets of the comparison period (yesterday on "Hoy"). */
  previousHourly?: SalesByHourRow[];
};

export function salesTrendPoints(
  story: BusinessStoryReport,
  hourly: SalesByHourRow[],
  byHour: boolean,
  { throughHour = null, previousHourly = [] }: SalesTrendOptions = {},
): SalesTrendPoint[] {
  if (byHour) {
    if (!hourly.length) return [];
    const values = new Map(hourly.map(row => [row.hour, Number(row.net_sales)]));
    const previous = previousHourly.length ? new Map(previousHourly.map(row => [row.hour, Number(row.net_sales)])) : null;
    return Array.from({ length: 24 }, (_, hour) => ({
      id: String(hour),
      label: `${String(hour).padStart(2, "0")}:00`,
      value: throughHour !== null && hour > throughHour ? null : values.get(hour) ?? 0,
      previous: previous ? previous.get(hour) ?? 0 : null,
    }));
  }
  const values = new Map(story.sales_by_day.map(row => [row.date, Number(row.net_sales)]));
  return Array.from({ length: daysBetweenInclusive(story.summary.start_date, story.summary.end_date) }, (_, index) => {
    const date = addDays(story.summary.start_date, index);
    return { id: date, label: formatDayWithWeekday(date), value: values.get(date) ?? 0, previous: null };
  });
}

/**
 * Hour of a backend timestamp serialized in the business time zone
 * (`2026-12-13T09:41:00-06:00` → 9). Reads the local wall clock written by the
 * server instead of converting with the device's own zone.
 */
export function businessHourOf(asOf: string | null | undefined): number | null {
  const match = /^\d{4}-\d{2}-\d{2}T(\d{2}):/.exec(asOf ?? "");
  if (!match) return null;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23 ? hour : null;
}
