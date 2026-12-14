import { describe, expect, it } from "vitest";
import { makeStory } from "@/reports/__fixtures__/story";
import { businessHourOf, salesTrendPoints } from "./visualData";

describe("dashboard visual data", () => {
  it("keeps calendar gaps at zero without shifting the original dates or amounts", () => {
    const points = salesTrendPoints(makeStory(), [], false);
    expect(points).toHaveLength(7);
    expect(points[0]).toMatchObject({ id: "2026-07-01", value: 1200 });
    expect(points[1]).toMatchObject({ id: "2026-07-02", value: 0 });
    expect(points[4]).toMatchObject({ id: "2026-07-05", value: 4210 });
  });
  it("preserves negative sales and exact hour attribution", () => {
    const points = salesTrendPoints(makeStory(), [{ hour: 15, net_sales: "-12.50", order_count: 1 }, { hour: 9, net_sales: "75.25", order_count: 2 }], true);
    expect(points).toHaveLength(24);
    expect(points[9]).toMatchObject({ id: "9", label: "09:00", value: 75.25 });
    expect(points[15].value).toBe(-12.5);
    expect(points[0].value).toBe(0);
  });
  it("does not manufacture an hourly series when the source has no breakdown", () => {
    expect(salesTrendPoints(makeStory(), [], true)).toEqual([]);
  });
  it("stops today's series at the current hour instead of filling the future with $0", () => {
    const points = salesTrendPoints(makeStory(), [{ hour: 9, net_sales: "75.25", order_count: 2 }], true, { throughHour: 9 });
    expect(points).toHaveLength(24);
    expect(points[9]).toMatchObject({ value: 75.25, previous: null });
    expect(points[8].value).toBe(0);
    expect(points.slice(10).every(point => point.value === null)).toBe(true);
  });
  it("carries the whole comparison day by hour, including hours today has not reached", () => {
    const points = salesTrendPoints(makeStory(), [{ hour: 9, net_sales: "10.00", order_count: 1 }], true, {
      throughHour: 9, previousHourly: [{ hour: 14, net_sales: "300.00", order_count: 3 }],
    });
    expect(points[14]).toMatchObject({ value: null, previous: 300 });
    expect(points[9]).toMatchObject({ value: 10, previous: 0 });
  });
  it("never cuts or compares the daily series", () => {
    const points = salesTrendPoints(makeStory(), [], false, { throughHour: 3, previousHourly: [{ hour: 1, net_sales: "5.00", order_count: 1 }] });
    expect(points).toHaveLength(7);
    expect(points.every(point => point.value !== null && point.previous === null)).toBe(true);
  });
  it("reads the business hour written by the server, not the device clock", () => {
    expect(businessHourOf("2026-12-12T23:30:00-08:00")).toBe(23);
    expect(businessHourOf("2026-12-13T00:05:12.123456-06:00")).toBe(0);
    expect(businessHourOf(undefined)).toBeNull();
    expect(businessHourOf("ayer")).toBeNull();
  });
});
