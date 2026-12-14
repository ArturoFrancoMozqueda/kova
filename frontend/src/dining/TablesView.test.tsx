import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { Floor, OpenTab, TabItem } from "./api";

const api = vi.hoisted(() => ({
  floor: vi.fn(), open: vi.fn(), add: vi.fn(), send: vi.fn(), remove: vi.fn(), products: vi.fn(),
  permissions: new Set<string>(["orders.create"]), online: true,
}));
vi.mock("@/auth/permissions", async () => {
  const actual = await vi.importActual<typeof import("@/auth/permissions")>("@/auth/permissions");
  return { ...actual, usePermission: (permission: string) => api.permissions.has(permission) };
});
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/offline/useSyncQueue", () => ({ useIsOnline: () => api.online }));
vi.mock("@/catalog/api", () => ({ listProducts: () => api.products() }));
vi.mock("./api", () => ({
  getFloor: () => api.floor(),
  openTab: (...args: unknown[]) => api.open(...args),
  addTabItems: (...args: unknown[]) => api.add(...args),
  sendTabRound: (...args: unknown[]) => api.send(...args),
  removeTabItem: (...args: unknown[]) => api.remove(...args),
  moveTab: vi.fn(), cancelTab: vi.fn(), listTables: () => Promise.resolve([]), createTable: vi.fn(), updateTable: vi.fn(),
}));
import TablesView from "./TablesView";

const item = (overrides: Partial<TabItem>): TabItem => ({
  id: "i1", product_id: "latte", product_name: "Latte", quantity: 1, unit_price_amount: "55.00", line_total_amount: "55.00",
  modifiers: [], note: null, round_number: null, added_at: new Date().toISOString(), ...overrides,
});
const tab = (overrides: Partial<OpenTab> = {}): OpenTab => ({
  id: "tab-1", table_id: "t1", table_name: "Mesa 1", status: "open", version: 3, opened_at: new Date(Date.now() - 12 * 60_000).toISOString(),
  closed_at: null, sale_order_id: null, items: [], total_amount: "0.00", unsent_count: 0, preparing_count: 0, ready_count: 0,
  ...overrides,
});
const floor = (tabs: Record<string, OpenTab | null>): Floor => ({
  tables: [
    { id: "t1", name: "Mesa 1", position: 0, tab: tabs.t1 ?? null },
    { id: "t2", name: "Terraza 2", position: 1, tab: tabs.t2 ?? null },
  ],
  generated_at: new Date().toISOString(),
});
const product = { id: "latte", name: "Latte", price_amount: "55.00", is_active: true, is_sellable: true, modifier_groups: [], sku: null };

const renderView = (path = "/mesas") => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}><TablesView /></MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  api.permissions = new Set(["orders.create"]);
  api.online = true;
  for (const fn of [api.floor, api.open, api.add, api.send, api.remove]) fn.mockReset();
  api.products.mockReset().mockResolvedValue([product]);
});

it("shows free and occupied tables and opens a tab on a free one", async () => {
  const occupied = tab({ table_id: "t2", table_name: "Terraza 2", total_amount: "130.00", unsent_count: 1, items: [item({ quantity: 2, line_total_amount: "110.00" })] });
  api.floor.mockResolvedValue(floor({ t2: occupied }));
  api.open.mockImplementation(async () => {
    api.floor.mockResolvedValue(floor({ t1: tab(), t2: occupied })); // the server now has the tab
    return tab();
  });
  renderView();
  const tables = await screen.findByRole("region", { name: "Mesas del local" });
  expect(within(tables).getByRole("button", { name: /Mesa 1.*Libre/ })).toBeInTheDocument();
  expect(within(tables).getByRole("button", { name: /Terraza 2.*130\.00.*1 por enviar/ })).toBeInTheDocument();
  expect(screen.getByText("1 de 2 ocupadas.", { exact: false })).toBeInTheDocument();

  fireEvent.click(within(tables).getByRole("button", { name: /Mesa 1/ }));
  await waitFor(() => expect(api.open).toHaveBeenCalledWith("t1"));
  expect(await screen.findByRole("region", { name: "Cuenta de Mesa 1" })).toBeInTheDocument();
});

it("adds what the table orders with one retry identity, then sends it to preparation", async () => {
  api.floor.mockResolvedValue(floor({ t1: tab() }));
  const added = tab({ version: 4, items: [item({ quantity: 2, line_total_amount: "110.00" })], total_amount: "110.00", unsent_count: 1 });
  api.add.mockRejectedValueOnce(new Error("")).mockImplementationOnce(async () => {
    api.floor.mockResolvedValue(floor({ t1: added }));
    return added;
  });
  api.send.mockResolvedValue({ ...added, version: 5, unsent_count: 0, items: [item({ quantity: 2, round_number: 1 })] });
  renderView("/mesas?mesa=t1");
  const panel = await screen.findByRole("region", { name: "Cuenta de Mesa 1" });
  fireEvent.click(await within(panel).findByRole("button", { name: /Latte/ }));
  fireEvent.click(within(panel).getByRole("button", { name: "Una Latte más" }));
  fireEvent.click(within(panel).getByRole("button", { name: /Agregar a Mesa 1 · .*110\.00/ }));
  expect(await within(panel).findByRole("alert")).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole("button", { name: /Agregar a Mesa 1/ }));
  await waitFor(() => expect(api.add).toHaveBeenCalledTimes(2));
  const [firstKey, secondKey] = api.add.mock.calls.map((call) => call[2]);
  expect(secondKey).toBe(firstKey); // the retry cannot add the lattes twice
  expect(api.add.mock.calls[0][1]).toEqual([{ product_id: "latte", quantity: 2, modifier_option_ids: [] }]);

  fireEvent.click(await within(panel).findByRole("button", { name: /Enviar a preparación \(1\)/ }));
  await waitFor(() => expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ id: "tab-1", version: 4 })));
});

it("lets only a manager remove what was already sent", async () => {
  const sent = tab({ items: [item({ round_number: 1 }), item({ id: "i2", product_name: "Galleta", product_id: "cookie" })], total_amount: "75.00" });
  api.floor.mockResolvedValue(floor({ t1: sent }));
  const view = renderView("/mesas?mesa=t1");
  const panel = await screen.findByRole("region", { name: "Cuenta de Mesa 1" });
  expect(within(panel).getByText("Ronda 1")).toBeInTheDocument();
  expect(within(panel).queryByRole("button", { name: "Quitar Latte" })).toBeNull();
  expect(within(panel).getByRole("button", { name: "Quitar Galleta" })).toBeInTheDocument();
  expect(within(panel).queryByRole("button", { name: /Cancelar cuenta/ })).toBeNull();
  expect(within(panel).getByRole("link", { name: /Cobrar/ })).toHaveAttribute("href", "/register?tabId=tab-1");
  view.unmount();

  api.permissions = new Set(["orders.create", "orders.void"]);
  api.remove.mockResolvedValue({ ...sent, items: [sent.items[1]] });
  renderView("/mesas?mesa=t1");
  const managerPanel = await screen.findByRole("region", { name: "Cuenta de Mesa 1" });
  fireEvent.click(within(managerPanel).getByRole("button", { name: "Quitar Latte" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("button", { name: "Quitar de la cuenta" })).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText("Motivo"), { target: { value: "Se equivocó de bebida" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Quitar de la cuenta" }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith(expect.objectContaining({ id: "tab-1" }), "i1", "Se equivocó de bebida"));
});

it("keeps tables read-only without connection and explains an empty floor", async () => {
  api.online = false;
  api.floor.mockResolvedValue(floor({}));
  const view = renderView();
  expect(await screen.findByText(/Sin conexión: las mesas se comparten/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Mesa 1/ })).toBeDisabled();
  view.unmount();

  api.online = true;
  api.floor.mockResolvedValue({ tables: [], generated_at: new Date().toISOString() });
  renderView();
  expect(await screen.findByText("Aún no tienes mesas")).toBeInTheDocument();
  expect(screen.getByText("Pide a gerencia que agregue las mesas del local.")).toBeInTheDocument();
});

it("shows product photos like Caja, and a category monogram without one", async () => {
  api.floor.mockResolvedValue(floor({ t1: tab() }));
  api.products.mockResolvedValue([
    { ...product, image_url: "/api/v1/catalog/products/latte/image?v=1", category_id: "drinks" },
    { ...product, id: "cookie", name: "Galleta", image_url: null, category_id: null },
  ]);
  renderView("/mesas?mesa=t1");
  const panel = await screen.findByRole("region", { name: "Cuenta de Mesa 1" });
  const latte = await within(panel).findByRole("button", { name: "Agregar Latte" });
  expect(latte.querySelector("img")).not.toBeNull();
  expect(within(latte).queryByTestId("product-monogram")).toBeNull();
  const cookie = within(panel).getByRole("button", { name: "Agregar Galleta" });
  expect(within(cookie).getByTestId("product-monogram")).toHaveTextContent("GA");
});
