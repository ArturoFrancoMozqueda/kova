import { describe, expect, it } from "vitest";
import type { FloorTable, OpenTab, TabItem } from "./api";
import { itemDetail, itemSections, minutesOpen, tableSummary } from "./flow";

const item = (overrides: Partial<TabItem>): TabItem => ({
  id: "i1", product_id: "p1", product_name: "Latte", quantity: 1, unit_price_amount: "55.00",
  line_total_amount: "55.00", modifiers: [], note: null, round_number: null, added_at: "2026-11-28T12:00:00Z",
  ...overrides,
});
const tab = (overrides: Partial<OpenTab>): OpenTab => ({
  id: "tab", table_id: "t1", table_name: "Mesa 1", status: "open", version: 1, opened_at: "2026-11-28T12:00:00Z",
  closed_at: null, sale_order_id: null, items: [], total_amount: "0.00", unsent_count: 0, preparing_count: 0,
  ready_count: 0, ...overrides,
});
const at = (minutes: number) => Date.parse("2026-11-28T12:00:00Z") + minutes * 60_000;

describe("dining flow", () => {
  it("lists what is still to send first, then each round in order", () => {
    const sections = itemSections([
      item({ id: "a", round_number: 2 }), item({ id: "b" }), item({ id: "c", round_number: 1 }), item({ id: "d", round_number: 2 }),
    ]);
    expect(sections.map((section) => [section.title, section.items.map((entry) => entry.id)])).toEqual([
      ["Por enviar a preparación", ["b"]], ["Ronda 1", ["c"]], ["Ronda 2", ["a", "d"]],
    ]);
    expect(itemSections([])).toEqual([]);
  });

  it("summarizes a table: free, or minutes open and what is pending", () => {
    const free: FloorTable = { id: "t1", name: "Mesa 1", position: 0, tab: null };
    expect(tableSummary(free, at(5))).toBe("Libre");
    expect(tableSummary({ ...free, tab: tab({ unsent_count: 2, ready_count: 1 }) }, at(25))).toBe("25 min · 1 listo para llevar · 2 por enviar");
    expect(minutesOpen(tab({}), at(-3))).toBe(0);
  });

  it("describes modifiers and notes in one line", () => {
    expect(itemDetail(item({ modifiers: [{ modifier_group_name: "Leche", modifier_option_name: "Almendra", price_delta_amount: "0.00" }], note: "Sin azúcar" })))
      .toBe("Almendra · Nota: Sin azúcar");
    expect(itemDetail(item({}))).toBeUndefined();
  });
});
