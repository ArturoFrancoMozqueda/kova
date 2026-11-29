import type { FloorTable, OpenTab, TabItem } from "./api";

/** Minutes since the tab was opened. */
export function minutesOpen(tab: Pick<OpenTab, "opened_at">, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(tab.opened_at)) / 60_000));
}

export type ItemSection = { key: string; title: string; round: number | null; items: TabItem[] };

/** Not-yet-sent items first, then each round in the order it went to preparation. */
export function itemSections(items: TabItem[]): ItemSection[] {
  const unsent = items.filter((item) => item.round_number === null);
  const rounds = [...new Set(items.flatMap((item) => (item.round_number === null ? [] : [item.round_number])))].sort((a, b) => a - b);
  return [
    ...(unsent.length ? [{ key: "unsent", title: "Por enviar a preparación", round: null, items: unsent }] : []),
    ...rounds.map((round) => ({
      key: `round-${round}`,
      title: `Ronda ${round}`,
      round,
      items: items.filter((item) => item.round_number === round),
    })),
  ];
}

/** Short status for a table card: free, or how long it has been open and what is pending. */
export function tableSummary(table: FloorTable, now: number): string {
  const tab = table.tab;
  if (!tab) return "Libre";
  const parts = [`${minutesOpen(tab, now)} min`];
  if (tab.ready_count) parts.push(tab.ready_count === 1 ? "1 listo para llevar" : `${tab.ready_count} listos para llevar`);
  if (tab.unsent_count) parts.push(tab.unsent_count === 1 ? "1 por enviar" : `${tab.unsent_count} por enviar`);
  return parts.join(" · ");
}

export function itemDetail(item: Pick<TabItem, "modifiers" | "note">): string | undefined {
  const parts = [...item.modifiers.map((modifier) => modifier.modifier_option_name), ...(item.note ? [`Nota: ${item.note}`] : [])];
  return parts.length ? parts.join(" · ") : undefined;
}
