import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { OpenTab } from "./api";

const api = vi.hoisted(() => ({ getTab: vi.fn(), checkout: vi.fn(), receipt: vi.fn(), shift: vi.fn(), drawer: vi.fn() }));
vi.mock("@/hardware/useCashDrawer", () => ({ useCashDrawer: () => ({ device: null, busy: false, message: "", open: api.drawer }) }));
vi.mock("@/offline/useSyncQueue", () => ({ useIsOnline: () => true }));
vi.mock("./api", async () => {
  const actual = await vi.importActual<typeof import("./api")>("./api");
  return { ...actual, getTab: (...args: unknown[]) => api.getTab(...args), checkoutTab: (...args: unknown[]) => api.checkout(...args) };
});
vi.mock("@/orders/api", () => ({ getReceipt: (...args: unknown[]) => api.receipt(...args) }));
vi.mock("@/shifts/api", () => ({ getOpenShift: () => api.shift() }));
vi.mock("@/auth/useAuth", () => ({ useAuth: () => ({ state: { status: "authenticated", tenantName: "Café Luna", tenantLogoUrl: null, user: { role: "cashier" } } }) }));
import { DiningApiError } from "./api";
import { TabCheckoutRegister } from "./TabCheckoutRegister";

const tab = (overrides: Partial<OpenTab> = {}): OpenTab => ({
  id: "tab-1", table_id: "t1", table_name: "Terraza 2", status: "open", version: 6, opened_at: new Date().toISOString(),
  closed_at: null, sale_order_id: null, total_amount: "130.00", unsent_count: 0, preparing_count: 0, ready_count: 0,
  items: [
    { id: "i1", product_id: "latte", product_name: "Latte", quantity: 2, unit_price_amount: "55.00", line_total_amount: "110.00", modifiers: [], note: null, round_number: 1, added_at: new Date().toISOString() },
    { id: "i2", product_id: "water", product_name: "Agua", quantity: 1, unit_price_amount: "20.00", line_total_amount: "20.00", modifiers: [], note: null, round_number: 1, added_at: new Date().toISOString() },
  ],
  ...overrides,
});
const renderCheckout = () => render(<MemoryRouter><TabCheckoutRegister tabId="tab-1" /></MemoryRouter>);

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.shift.mockResolvedValue(null);
  api.receipt.mockRejectedValue(new Error("offline"));
});

it("charges the whole tab by transfer when no shift is open", async () => {
  api.getTab.mockResolvedValue(tab());
  api.checkout.mockResolvedValue({ tab: tab({ status: "paid", sale_order_id: "sale-1" }), sale_order: { id: "sale-1" } });
  renderCheckout();
  expect(await screen.findByText("Caja · Terraza 2")).toBeInTheDocument();
  expect(await screen.findByText("Abre un turno antes de cobrar en efectivo.")).toBeInTheDocument();
  const charge = screen.getByRole("button", { name: /Cobrar .*130\.00/ });
  await waitFor(() => expect(charge).toBeEnabled());
  fireEvent.click(charge);
  await waitFor(() => expect(api.checkout).toHaveBeenCalledTimes(1));
  const [sentTab, payments, , groups] = api.checkout.mock.calls[0];
  expect(sentTab).toEqual(expect.objectContaining({ id: "tab-1", version: 6 }));
  expect(payments).toEqual([{ method: "bank_transfer", amount: "130.00", reference: undefined }]);
  expect(groups).toBeUndefined();
  expect(await screen.findByText("Terraza 2 cobrada")).toBeInTheDocument();
  expect(api.drawer).not.toHaveBeenCalled();
});

it("reloads the tab when someone changed it while charging", async () => {
  api.getTab.mockResolvedValueOnce(tab()).mockResolvedValueOnce(tab({ version: 7, total_amount: "150.00" }));
  api.checkout.mockRejectedValue(new DiningApiError("Esta cuenta cambió en otro dispositivo; revisa antes de continuar", 409));
  renderCheckout();
  const charge = await screen.findByRole("button", { name: /Cobrar .*130\.00/ });
  await waitFor(() => expect(charge).toBeEnabled());
  fireEvent.click(charge);
  expect(await screen.findByText("Esta cuenta cambió en otro dispositivo; revisa antes de continuar")).toBeInTheDocument();
  await waitFor(() => expect(api.getTab).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("button", { name: /Cobrar .*150\.00/ })).toBeInTheDocument();
});
