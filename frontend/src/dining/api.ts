import { csrfHeaders } from "@/lib/csrf";
import type { Order } from "@/orders/types";

export type DiningTable = { id: string; name: string; position: number; is_active: boolean };

export type TabModifier = { modifier_group_name: string; modifier_option_name: string; price_delta_amount: string };

export type TabItem = {
  id: string;
  product_id: string;
  product_name: string;
  quantity: number;
  unit_price_amount: string;
  line_total_amount: string;
  modifiers: TabModifier[];
  note: string | null;
  /** null: not sent to preparation yet. */
  round_number: number | null;
  added_at: string;
};

export type OpenTab = {
  id: string;
  table_id: string;
  table_name: string;
  status: "open" | "paid" | "cancelled";
  version: number;
  opened_at: string;
  closed_at: string | null;
  sale_order_id: string | null;
  items: TabItem[];
  total_amount: string;
  unsent_count: number;
  preparing_count: number;
  ready_count: number;
};

export type FloorTable = { id: string; name: string; position: number; tab: OpenTab | null };
export type Floor = { tables: FloorTable[]; generated_at: string };

export type TabPayment = {
  method: "cash" | "bank_transfer" | "manual_card";
  amount: string;
  amount_tendered?: string;
  reference?: string;
  split_group?: number;
};
export type TabItemGroup = { item_id: string; split_group: number; quantity: number };
export type NewTabItem = { product_id: string; quantity: number; modifier_option_ids: string[]; note?: string };

export class DiningApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) { super(message); }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...csrfHeaders(init?.method), ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    const detail = body?.detail;
    if (detail && typeof detail === "object") {
      const { message, code } = detail as { message?: string; code?: string };
      throw new DiningApiError(message ?? "", response.status, code);
    }
    throw new DiningApiError(typeof detail === "string" ? detail : "", response.status);
  }
  return response.json() as Promise<T>;
}

const post = <T>(path: string, body: unknown, key?: string) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body), headers: key ? { "Idempotency-Key": key } : undefined });

export const getFloor = () => request<Floor>("/api/v1/dining-floor");

export const listTables = (includeInactive = false) =>
  request<DiningTable[]>(`/api/v1/dining-tables${includeInactive ? "?include_inactive=true" : ""}`);

export const createTable = (name: string) => post<DiningTable>("/api/v1/dining-tables", { name });

export const updateTable = (id: string, body: Partial<Pick<DiningTable, "name" | "position" | "is_active">>) =>
  request<DiningTable>(`/api/v1/dining-tables/${id}`, { method: "PATCH", body: JSON.stringify(body) });

export const openTab = (tableId: string) => post<OpenTab>("/api/v1/open-tabs", { table_id: tableId });

export const getTab = (id: string) => request<OpenTab>(`/api/v1/open-tabs/${id}`);

/** The key is kept by the caller until the add succeeds, so a retry never adds twice. */
export const addTabItems = (tab: Pick<OpenTab, "id" | "version">, items: NewTabItem[], key: string) =>
  post<OpenTab>(`/api/v1/open-tabs/${tab.id}/items`, { version: tab.version, items }, key);

export const removeTabItem = (tab: Pick<OpenTab, "id" | "version">, itemId: string, reason?: string) =>
  post<OpenTab>(`/api/v1/open-tabs/${tab.id}/items/${itemId}/remove`, { version: tab.version, ...(reason ? { reason } : {}) });

export const sendTabRound = (tab: Pick<OpenTab, "id" | "version">) =>
  post<OpenTab>(`/api/v1/open-tabs/${tab.id}/send`, { version: tab.version });

export const moveTab = (tab: Pick<OpenTab, "id" | "version">, tableId: string) =>
  post<OpenTab>(`/api/v1/open-tabs/${tab.id}/move`, { version: tab.version, table_id: tableId });

export const cancelTab = (tab: Pick<OpenTab, "id" | "version">, reason?: string) =>
  post<OpenTab>(`/api/v1/open-tabs/${tab.id}/cancel`, { version: tab.version, ...(reason ? { reason } : {}) });

export const checkoutTab = (
  tab: Pick<OpenTab, "id" | "version">,
  payments: TabPayment[],
  key: string,
  itemGroups?: TabItemGroup[],
) => post<{ tab: OpenTab; sale_order: Order }>(
  `/api/v1/open-tabs/${tab.id}/checkout`,
  { version: tab.version, payments, ...(itemGroups ? { item_groups: itemGroups } : {}) },
  key,
);
