import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { copy } from "@/i18n/messages";
import type { Product } from "@/catalog/types";
import type { Shift } from "@/shifts/types";

// Mocks for every side-effecting dependency RegisterView pulls in.
const deniedPermissions = vi.hoisted(() => new Set<string>());
const getOpenShift = vi.fn();
const openShiftRequest = vi.fn();
const queueOfflineSale = vi.fn();
const claimOfflineSale = vi.fn();
const syncOfflineSales = vi.fn();
const getReceipt = vi.fn();
const catalogApi = vi.hoisted(() => ({
  listProducts: vi.fn(),
  listCategories: vi.fn(),
}));
const catalogCache = vi.hoisted(() => ({
  readCatalogCache: vi.fn(),
  saveCatalogCache: vi.fn(),
}));
const telemetry = vi.hoisted(() => ({
  trackFunnelEvent: vi.fn(),
  trackFunnelEventOnce: vi.fn(),
  trackSaleValidationBlocked: vi.fn(),
}));
const inventoryApi = vi.hoisted(() => ({ listStock: vi.fn() }));
const cashDrawer = vi.hoisted(() => ({ open: vi.fn() }));
const customerApi = vi.hoisted(() => ({ resolveActiveCustomer: vi.fn() }));
vi.mock("@/customers/api", () => customerApi);
let registerTenantId = "tenant-1";
vi.mock("@/hardware/useCashDrawer", () => ({
  useCashDrawer: () => ({ device: null, busy: false, message: "", open: cashDrawer.open }),
}));
const scheduleOfflineSyncRetry = vi.hoisted(() => vi.fn());

vi.mock("@/shifts/api", () => ({
  getOpenShift: () => getOpenShift(),
  openShift: (...args: unknown[]) => openShiftRequest(...args),
}));
vi.mock("../offline/queue", () => ({
  queueOfflineSale: (...args: unknown[]) => queueOfflineSale(...args),
  claimOfflineSale: (...args: unknown[]) => claimOfflineSale(...args),
}));
vi.mock("../offline/sync", () => ({
  syncOfflineSales: (...args: unknown[]) => syncOfflineSales(...args),
}));
vi.mock("../offline/syncWorker", () => ({ triggerSync: vi.fn(), stopOfflineSync: vi.fn(), scheduleOfflineSyncRetry }));
vi.mock("../orders/api", () => ({ getReceipt: (...args: unknown[]) => getReceipt(...args) }));
vi.mock("@/telemetry/funnel", () => telemetry);
const couponApi = vi.hoisted(() => ({ previewCoupon: vi.fn(), checkoutCoupon: vi.fn() }));
vi.mock("@/coupons/api", async (original) => ({ ...(await original<object>()), ...couponApi }));
vi.mock("../inventory/api", () => ({ listStock: (...args: unknown[]) => inventoryApi.listStock(...args) }));
vi.mock("../offline/catalogCache", () => ({
  readCatalogCache: (...args: unknown[]) => catalogCache.readCatalogCache(...args),
  saveCatalogCache: (...args: unknown[]) => catalogCache.saveCatalogCache(...args),
}));

const product: Product = {
  id: "product-1",
  tenant_id: "tenant-1",
  category_id: null,
  name: "Concha",
  description: null,
  sku: "PAN-001",
  price_amount: "50.00",
  track_inventory: false,
  low_stock_threshold: 0,
  image_url: null,
  image_position_x: 50,
  image_position_y: 50,
  image_zoom: 1.0,
  is_active: true,
  modifier_groups: [],
};

vi.mock("../catalog/api", () => ({
  listProducts: (...args: unknown[]) => catalogApi.listProducts(...args),
  listCategories: (...args: unknown[]) => catalogApi.listCategories(...args),
}));

vi.mock("../auth/useAuth", () => ({
  useAuth: () => ({
    state: {
      status: "authenticated",
      tenantId: registerTenantId,
      tenantName: "Sweet Home",
      user: { role: "owner" },
    },
  }),
}));
vi.mock("../auth/permissions", async () => {
  const actual = await vi.importActual<typeof import("../auth/permissions")>(
    "../auth/permissions",
  );
  return { ...actual, usePermission: (permission: string) => !deniedPermissions.has(permission) };
});

import RegisterView from "./RegisterView";

const openShift: Shift = {
  id: "shift-123",
  status: "open",
} as Shift;

function renderRegister(entry = "/register") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <RegisterView />
      </ToastProvider>
    </MemoryRouter>,
  );
}

const cashLabel = copy.register.cash;

describe("RegisterView cash-without-shift guard", () => {
  beforeEach(() => {
    deniedPermissions.clear();
    registerTenantId = "tenant-1";
    customerApi.resolveActiveCustomer.mockReset();
    cashDrawer.open.mockReset().mockResolvedValue(undefined);
    getOpenShift.mockReset();
    queueOfflineSale.mockReset();
    claimOfflineSale.mockReset();
    claimOfflineSale.mockImplementation(async (_tenantId, clientUuid) => ({ client_uuid: clientUuid }));
    syncOfflineSales.mockReset();
    getReceipt.mockReset();
    getReceipt.mockRejectedValue(new Error("no receipt"));
    catalogApi.listProducts.mockResolvedValue([product]);
    catalogApi.listCategories.mockResolvedValue([]);
    catalogCache.readCatalogCache.mockResolvedValue(undefined);
    catalogCache.saveCatalogCache.mockResolvedValue(undefined);
    inventoryApi.listStock.mockResolvedValue([]);
  });

  it("shows fetched products before categories finish without caching a partial catalog", async () => {
    let finish!: (value: []) => void;
    catalogApi.listCategories.mockReturnValue(new Promise<[]>(resolve => { finish = resolve; }));
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    expect(await screen.findByText(product.name)).toBeVisible();
    expect(screen.getByRole("status", { name: "Cargando categorías" })).toBeVisible();
    expect(catalogCache.saveCatalogCache).not.toHaveBeenCalled();
    await act(async () => finish([]));
    await waitFor(() => expect(catalogCache.saveCatalogCache).toHaveBeenCalled());
    expect(screen.queryByRole("status", { name: "Cargando categorías" })).not.toBeInTheDocument();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function addProductToCart() {
    const addButton = await screen.findByRole("button", {
      name: `${copy.register.add} ${product.name}`,
    });
    fireEvent.click(addButton);
  }

  const linkedCustomer = { id: "11111111-1111-4111-8111-111111111111", name: "Ana", email: null, phone: null, is_active: true, created_at: "2026-10-22T00:00:00Z" };
  const appointmentId = "22222222-2222-4222-8222-222222222222";

  it("mantiene al cliente visible en caja móvil y permite cambiarlo o quitarlo sin perder el carrito", async () => {
    customerApi.resolveActiveCustomer.mockResolvedValue(linkedCustomer);
    getOpenShift.mockResolvedValue(openShift);
    renderRegister(`/register?customerId=${linkedCustomer.id}`);
    expect(await screen.findByText("Venta para Ana")).toBeInTheDocument();
    await addProductToCart();
    const summary = screen.getByRole("region", { name: "Cliente de esta venta" });
    expect(summary).toHaveTextContent("Ana");
    fireEvent.click(screen.getByRole("button", { name: copy.register.collapseCart }));
    expect(screen.getByRole("button", { name: copy.register.expandCart })).toHaveTextContent("Ana");
    fireEvent.click(screen.getByRole("button", { name: copy.register.expandCart }));
    const options = screen.getByText(copy.register.saleOptions).closest("details");
    expect(options).not.toHaveAttribute("open");
    fireEvent.click(within(summary).getByRole("button", { name: "Cambiar cliente de la venta" }));
    expect(options).toHaveAttribute("open");
    expect(screen.getByLabelText(copy.register.customerSearch)).toHaveFocus();
    fireEvent.click(within(summary).getByRole("button", { name: "Quitar cliente de la venta" }));
    expect(screen.queryByRole("region", { name: "Cliente de esta venta" })).not.toBeInTheDocument();
    expect(screen.getByLabelText(copy.register.saleCustomer)).toHaveValue("");
    expect(screen.getByRole("button", { name: copy.register.removeItem(product.name) })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.register.collapseCart })).not.toHaveTextContent("Ana");
  });

  it("recibe al cliente exacto, lo conserva en la venta y ofrece volver a la cita", async () => {
    customerApi.resolveActiveCustomer.mockResolvedValue(linkedCustomer);
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "customer-sale" });
    syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "customer-order", total_amount: "50.00" } }]);
    renderRegister(`/register?customerId=${linkedCustomer.id}&appointmentId=${appointmentId}`);
    expect(await screen.findByText("Venta para Ana")).toBeInTheDocument();
    expect(customerApi.resolveActiveCustomer).toHaveBeenCalledWith(linkedCustomer.id, expect.objectContaining({ headers: expect.objectContaining({ "X-Kova-Expected-Tenant": "tenant-1" }) }));
    await addProductToCart();
    expect(screen.getByLabelText(copy.register.saleCustomer)).toHaveValue(linkedCustomer.id);
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await waitFor(() => expect(queueOfflineSale).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ customer_id: linkedCustomer.id }), expect.anything(), expect.anything(), expect.anything()));
    const returnLinks = await screen.findAllByRole("link", { name: "Volver a la cita y vincular venta" });
    expect(returnLinks[0]).toHaveAttribute("href", `/appointments?appointmentId=${appointmentId}`);
    fireEvent.click(screen.getAllByRole("button", { name: copy.register.newSale })[0]);
    expect(screen.getByLabelText(copy.register.saleCustomer)).toHaveValue("");
    expect(screen.queryByText("Venta para Ana")).not.toBeInTheDocument();
    expect(customerApi.resolveActiveCustomer).toHaveBeenCalledTimes(1);
  });

  it("no permite cobrar como anónimo por accidente si falla el cliente del enlace", async () => {
    customerApi.resolveActiveCustomer.mockRejectedValue(new Error("Cliente no encontrado"));
    getOpenShift.mockResolvedValue(openShift);
    renderRegister(`/register?customerId=${linkedCustomer.id}`);
    expect(await screen.findByText("Cliente no encontrado")).toBeInTheDocument();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toBeDisabled();
    expect(queueOfflineSale).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continuar sin cliente" }));
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toBeEnabled();
    expect(screen.getByLabelText(copy.register.saleCustomer)).toHaveValue("");
  });

  it("descarta el cliente pendiente y la respuesta anterior al cambiar de negocio", async () => {
    let resolvePrevious: ((value: typeof linkedCustomer) => void) | undefined;
    customerApi.resolveActiveCustomer.mockImplementationOnce(() => new Promise((resolve) => { resolvePrevious = resolve; }));
    getOpenShift.mockResolvedValue(openShift);
    const view = renderRegister(`/register?customerId=${linkedCustomer.id}`);
    await waitFor(() => expect(customerApi.resolveActiveCustomer).toHaveBeenCalledTimes(1));
    registerTenantId = "tenant-2";
    customerApi.resolveActiveCustomer.mockRejectedValue(new Error("Cliente no encontrado"));
    view.rerender(<MemoryRouter><ToastProvider><RegisterView /></ToastProvider></MemoryRouter>);
    expect(await screen.findByText("Cliente no encontrado")).toBeInTheDocument();
    await act(async () => { resolvePrevious?.(linkedCustomer); });
    expect(screen.queryByText("Venta para Ana")).not.toBeInTheDocument();
    expect(screen.getByLabelText(copy.register.saleCustomer)).toHaveValue("");
    expect(customerApi.resolveActiveCustomer).toHaveBeenLastCalledWith(linkedCustomer.id, expect.objectContaining({ headers: expect.objectContaining({ "X-Kova-Expected-Tenant": "tenant-2" }) }));
  });

  it("keeps photographed products sellable while choosing lazy sources from their actual card size", async () => {
    const imageUrl = "/api/v1/catalog/products/10000000-0000-4000-8000-000000000001/image?v=123";
    catalogApi.listProducts.mockResolvedValue([{ ...product, image_url: imageUrl }]);
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    const card = await screen.findByRole("button", { name: `${copy.register.add} ${product.name}` });
    const image = await within(card).findByAltText("");
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).toHaveAttribute("sizes", "(max-width: 639px) 42vw, (max-width: 1279px) 22vw, 200px");
    expect(image).toHaveAttribute("width", "400");
    expect(image).toHaveAttribute("height", "400");
    expect(image.getAttribute("srcset")).toContain(`${imageUrl}&w=160 160w`);
    fireEvent.click(card);
    expect(await screen.findByRole("button", { name: copy.register.removeItem(product.name) })).toBeVisible();
    const cartThumb = screen.getByTestId("cart-line-thumbnail");
    expect(within(cartThumb).getByAltText(copy.catalog.productImageAlt(product.name))).toHaveAttribute("width", "48");
  });

  it("shows a placeholder thumbnail for cart lines without a photo", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();
    expect(within(screen.getByTestId("cart-line-thumbnail")).getByText("Sin fotografía")).toBeInTheDocument();
  });

  it("opens the drawer only after the current cash sale is acknowledged by the server", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "drawer-sale" });
    syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "cash-order", total_amount: "50.00" } }]);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await waitFor(() => expect(cashDrawer.open).toHaveBeenCalledWith("sale", "", "cash-order"));
    expect(cashDrawer.open).toHaveBeenCalledTimes(1);
  });

  it("does not open the drawer for a queued offline sale", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "pending-drawer-sale" });
    syncOfflineSales.mockResolvedValue([]);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await waitFor(() => expect(syncOfflineSales).toHaveBeenCalled());
    expect(cashDrawer.open).not.toHaveBeenCalled();
  });

  it("does not open the drawer when confirmation arrives more than ten seconds after checkout", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "slow-drawer-sale" });
    let completeSync: (value: unknown) => void = () => undefined;
    syncOfflineSales.mockImplementation(() => new Promise(resolve => { completeSync = resolve; }));
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await waitFor(() => expect(syncOfflineSales).toHaveBeenCalled());
    const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11000);
    try {
      completeSync([{ status: "synced", order: { id: "late-order", total_amount: "50.00" } }]);
      await waitFor(() => expect(getReceipt).toHaveBeenCalledWith("late-order"));
      expect(cashDrawer.open).not.toHaveBeenCalled();
    } finally { time.mockRestore(); }
  });

  it("does not open the drawer for a card-only sale", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "card-drawer-sale" });
    syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "card-order", total_amount: "50.00" } }]);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("radio", { name: copy.register.manualCard }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await waitFor(() => expect(syncOfflineSales).toHaveBeenCalled());
    expect(cashDrawer.open).not.toHaveBeenCalled();
  });

  it("splits the bill so each friend pays their own units in one sale", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "split-sale" });
    syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "split-order", total_amount: "100.00" } }]);
    renderRegister();
    await addProductToCart();
    await addProductToCart();

    fireEvent.click(screen.getByRole("checkbox", { name: /Dividir cuenta/ }));
    fireEvent.change(screen.getByLabelText(new RegExp(`${product.name} \\(2 de 2\\)`)), { target: { value: "1" } });
    const first = screen.getByRole("region", { name: "Persona 1" });
    const second = screen.getByRole("region", { name: "Persona 2" });
    expect(within(first).getByText("$50.00")).toBeVisible();
    fireEvent.change(within(first).getByLabelText("Efectivo recibido"), { target: { value: "100" } });
    fireEvent.change(within(second).getByLabelText("Paga con"), { target: { value: "manual_card" } });
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(queueOfflineSale).toHaveBeenCalledTimes(1));
    const [, sale, , receipt] = queueOfflineSale.mock.calls[0];
    expect(sale.items).toEqual([
      expect.objectContaining({ product_id: product.id, quantity: 1, split_group: 1 }),
      expect.objectContaining({ product_id: product.id, quantity: 1, split_group: 2 }),
    ]);
    expect(sale.payments).toEqual([
      { method: "cash", amount: "50.00", amount_tendered: "100.00", split_group: 1 },
      { method: "manual_card", amount: "50.00", reference: undefined, split_group: 2 },
    ]);
    expect(receipt.payments.map((payment: { split_group?: number }) => payment.split_group)).toEqual([1, 2]);
  });

  it("applies a coupon the server prices and charges it online", async () => {
    getOpenShift.mockResolvedValue(openShift);
    couponApi.previewCoupon.mockResolvedValue({
      coupon: { code: "VERANO10" }, subtotal_amount: "100.00", discount_amount: "10.00" });
    couponApi.checkoutCoupon.mockResolvedValue({
      id: "coupon-order", tenant_id: "tenant-1", status: "completed", customer_id: null,
      total_amount: "90.00", items: [], payments: [{ method: "manual_card", amount_amount: "90.00" }] });
    getReceipt.mockRejectedValue(new Error("receipt unavailable"));
    renderRegister();
    await addProductToCart();
    await addProductToCart();

    fireEvent.change(screen.getByLabelText("Cupón"), { target: { value: "verano10" } });
    // Enter in the coupon field validates the code; it never charges the sale.
    fireEvent.keyDown(screen.getByLabelText("Cupón"), { key: "Enter" });
    expect(await screen.findByText("Cupón VERANO10")).toBeVisible();
    expect(couponApi.checkoutCoupon).not.toHaveBeenCalled();
    expect(queueOfflineSale).not.toHaveBeenCalled();
    expect(couponApi.previewCoupon).toHaveBeenCalledWith("verano10", {
      items: [expect.objectContaining({ product_id: product.id, quantity: 2 })] });
    fireEvent.click(screen.getByRole("radio", { name: copy.register.manualCard }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(couponApi.checkoutCoupon).toHaveBeenCalledTimes(1));
    const [, body, key] = couponApi.checkoutCoupon.mock.calls[0];
    expect(body).toMatchObject({ code: "VERANO10", expected_discount: "10.00",
      order: { discount_amount: "0.00", payments: [expect.objectContaining({ method: "manual_card", amount: "90.00" })] } });
    expect(typeof key).toBe("string");
    expect(queueOfflineSale).not.toHaveBeenCalled();
    // A coupon sale without a customer is confirmed (null customer on both sides).
    await waitFor(() => {
      expect(screen.queryByText(/Hay una venta con cupón por confirmar/)).not.toBeInTheDocument();
      expect(screen.queryByText("Cupón VERANO10")).not.toBeInTheDocument();
    });
  });

  it("uses one Caja h1 with Catálogo and Carrito as section headings", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    expect(await screen.findByRole("heading", { level: 2, name: copy.register.catalog })).toBeVisible();
    expect(screen.getByRole("heading", { level: 1, name: copy.register.title })).toBeVisible();
    expect(screen.getByRole("heading", { level: 2, name: copy.register.cart })).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("disables cash and shows the blocking copy when no shift is open", async () => {
    getOpenShift.mockResolvedValue(null);
    renderRegister();

    // Wait for the no-shift banner to confirm shift state resolved to "none".
    expect(await screen.findByText(copy.register.noShiftWarning)).toBeInTheDocument();
    await addProductToCart();

    const cashRadio = screen.getByRole("radio", { name: cashLabel });
    await waitFor(() => expect(cashRadio).toHaveAttribute("aria-disabled", "true"));

    // Clicking the disabled cash method surfaces the reason instead of selecting it.
    fireEvent.click(cashRadio);
    expect(await screen.findByText(copy.register.cashRequiresShift)).toBeInTheDocument();
  });

  it("enables cash and forwards the shift id to the queue when a shift is open", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "c-1" });
    syncOfflineSales.mockResolvedValue([
      { status: "synced", order: { id: "o-1", total_amount: "50.00" } },
    ]);
    renderRegister();

    await addProductToCart();
    const cashRadio = screen.getByRole("radio", { name: cashLabel });
    expect(cashRadio).not.toHaveAttribute("aria-disabled", "true");

    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(queueOfflineSale).toHaveBeenCalledTimes(1));
    expect(queueOfflineSale).toHaveBeenCalledWith(
      "tenant-1",
      expect.anything(),
      "shift-123",
      expect.anything(),
      "tenant-1",
    );
  });

  it("blocks cash when shift state is unknown so the sale cannot miss drawer reconciliation", async () => {
    getOpenShift.mockRejectedValue(new Error("offline"));
    renderRegister();

    await addProductToCart();
    const cashRadio = screen.getByRole("radio", { name: cashLabel });
    expect((await screen.findAllByText(copy.register.cashShiftUnknown)).length).toBeGreaterThan(0);
    expect(cashRadio).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("radio", { name: copy.register.bankTransfer })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("keeps cash blocked without a failure warning while the initial shift lookup is pending", async () => {
    let resolveShift!: (shift: Shift | null) => void;
    getOpenShift.mockReturnValue(new Promise<Shift | null>((resolve) => { resolveShift = resolve; }));
    renderRegister();

    await addProductToCart();
    expect(screen.getByRole("status")).toHaveTextContent(copy.register.cashShiftLoading);
    expect(screen.queryByText(copy.register.cashShiftUnknown)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: copy.register.openShift })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: cashLabel })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("radio", { name: copy.register.bankTransfer })).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toHaveAttribute("aria-disabled", "true");
    expect(queueOfflineSale).not.toHaveBeenCalled();

    await act(async () => { resolveShift(openShift); });
    expect(screen.queryByText(copy.register.cashShiftLoading)).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: cashLabel })).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toHaveAttribute("aria-disabled", "false");
    expect(screen.queryByText(copy.register.cashShiftUnknown)).not.toBeInTheDocument();
  });

  it("shows the real shift failure only after the initial lookup rejects and keeps cash blocked", async () => {
    let rejectShift!: (error: Error) => void;
    getOpenShift.mockReturnValue(new Promise<Shift | null>((_resolve, reject) => { rejectShift = reject; }));
    renderRegister();

    await addProductToCart();
    expect(screen.queryByText(copy.register.cashShiftUnknown)).not.toBeInTheDocument();

    await act(async () => { rejectShift(new Error("offline")); });
    expect(screen.queryByText(copy.register.cashShiftLoading)).not.toBeInTheDocument();
    expect(screen.getAllByText(copy.register.cashShiftUnknown).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: copy.register.openShift }).length).toBeGreaterThan(0);
    expect(screen.getByRole("radio", { name: cashLabel })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("radio", { name: copy.register.bankTransfer })).not.toHaveAttribute("aria-disabled", "true");
    expect(queueOfflineSale).not.toHaveBeenCalled();
  });

  it("shows neutral cash guidance before interaction and keeps the financial guard", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    await addProductToCart();

    const cashInput = screen.getByLabelText(copy.register.amountTendered);
    expect(screen.getByText(copy.register.cashTenderedHint)).toBeInTheDocument();
    expect(screen.queryByText(copy.register.cashTooLow)).not.toBeInTheDocument();
    expect(cashInput).not.toHaveAttribute("aria-invalid", "true");
    expect(cashInput).toHaveAttribute("aria-describedby", "cashTendered-help");
    const submit = screen.getByRole("button", { name: copy.register.completeSale });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).not.toBeDisabled();
    expect(telemetry.trackSaleValidationBlocked).not.toHaveBeenCalled();
  });

  it("reveals and tracks insufficient cash only after input, blur, or a charge attempt", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    await addProductToCart();
    const cashInput = screen.getByLabelText(copy.register.amountTendered);

    fireEvent.change(cashInput, { target: { value: "20.00" } });
    expect(screen.getByText(copy.register.cashTooLow)).toBeInTheDocument();
    expect(cashInput).toHaveAttribute("aria-invalid", "true");
    expect(cashInput).toHaveAttribute("aria-describedby", "cashTendered-error");
    expect(telemetry.trackSaleValidationBlocked).toHaveBeenCalledTimes(1);
    expect(telemetry.trackSaleValidationBlocked).toHaveBeenCalledWith(
      "cash_tendered",
      "insufficient_cash",
    );

    fireEvent.change(cashInput, { target: { value: "" } });
    fireEvent.blur(cashInput);
    expect(screen.getByText(copy.register.cashTooLow)).toBeInTheDocument();
    expect(telemetry.trackSaleValidationBlocked).toHaveBeenCalledTimes(1);
  });

  it("reveals empty-cash guidance as an error only when the disabled charge is attempted", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    await addProductToCart();
    const submit = screen.getByRole("button", { name: copy.register.completeSale });
    expect(screen.queryByText(copy.register.cashTooLow)).not.toBeInTheDocument();

    fireEvent.click(submit);

    expect(screen.getByText(copy.register.cashTooLow)).toBeInTheDocument();
    expect(telemetry.trackSaleValidationBlocked).toHaveBeenCalledWith(
      "cash_tendered",
      "insufficient_cash",
    );
    expect(queueOfflineSale).not.toHaveBeenCalled();
  });

  it("clears cash interaction state when the payment method changes or the cart empties", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    await addProductToCart();
    const submit = screen.getByRole("button", { name: copy.register.completeSale });
    const cashInput = screen.getByLabelText(copy.register.amountTendered);
    fireEvent.change(cashInput, { target: { value: "10.00" } });
    expect(screen.getByText(copy.register.cashTooLow)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: copy.register.bankTransfer }));
    fireEvent.click(screen.getByRole("radio", { name: copy.register.cash }));
    expect(screen.getByLabelText(copy.register.amountTendered)).toHaveValue(null);
    expect(screen.getByText(copy.register.cashTenderedHint)).toBeInTheDocument();
    expect(screen.queryByText(copy.register.cashTooLow)).not.toBeInTheDocument();

    fireEvent.click(submit);
    expect(screen.getByText(copy.register.cashTooLow)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: copy.register.removeItem(product.name) }));
    await screen.findByText(copy.register.paymentEmptyTitle);

    await addProductToCart();
    expect(screen.getByText(copy.register.cashTenderedHint)).toBeInTheDocument();
    expect(screen.queryByText(copy.register.cashTooLow)).not.toBeInTheDocument();
  });

  it("never offers ingredients for sale but keeps them in the offline catalog cache", async () => {
    getOpenShift.mockResolvedValue(openShift);
    const milk: Product = { ...product, id: "milk-1", name: "Leche entera", sku: "INS-LECHE", is_sellable: false, stock_unit: "ml" };
    catalogApi.listProducts.mockResolvedValue([product, milk]);
    renderRegister();

    expect(await screen.findByRole("button", { name: `${copy.register.add} ${product.name}` })).toBeVisible();
    expect(screen.queryByText(milk.name)).not.toBeInTheDocument();
    await waitFor(() => expect(catalogCache.saveCatalogCache).toHaveBeenCalledWith(
      expect.anything(), [product, milk], expect.anything(),
    ));
  });

  it("restores an undone cart line at its original position", async () => {
    // Object spread appends, so the previous undo moved a middle line to the
    // bottom of the cart. Invisible before; obvious now that the row collapses
    // in place and would reappear somewhere else.
    getOpenShift.mockResolvedValue(openShift);
    const secondProduct: Product = { ...product, id: "product-2", name: "Bolillo", sku: "PAN-002" };
    catalogApi.listProducts.mockResolvedValue([product, secondProduct]);
    renderRegister();

    await addProductToCart();
    fireEvent.click(
      await screen.findByRole("button", { name: `${copy.register.add} ${secondProduct.name}` }),
    );

    const cart = screen.getByLabelText(copy.register.cart);
    const lineOrder = () => {
      const text = cart.textContent ?? "";
      return [product.name, secondProduct.name].sort(
        (left, right) => text.indexOf(left) - text.indexOf(right),
      );
    };
    expect(lineOrder()).toEqual([product.name, secondProduct.name]);

    fireEvent.click(screen.getByRole("button", { name: copy.register.removeItem(product.name) }));
    fireEvent.click(await screen.findByRole("button", { name: copy.register.undo }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: copy.register.removeItem(product.name) }),
      ).toBeInTheDocument(),
    );
    expect(lineOrder()).toEqual([product.name, secondProduct.name]);
  });

  it("locks cart and payment edits while saving, then keeps the draft if saving fails", async () => {
    getOpenShift.mockResolvedValue(openShift);
    let rejectSave!: (reason: Error) => void;
    queueOfflineSale.mockImplementation(() => new Promise((_resolve, reject) => {
      rejectSave = reject;
    }));
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    const add = screen.getByRole("button", { name: `${copy.register.add} ${product.name}` });
    const increase = screen.getByRole("button", { name: copy.register.increaseQuantity });
    const remove = screen.getByRole("button", { name: copy.register.removeItem(product.name) });
    const cash = screen.getByLabelText(copy.register.amountTendered);
    expect(add).toBeDisabled();
    expect(increase).toBeDisabled();
    expect(remove).toBeDisabled();
    expect(cash).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /pago dividido/i })).toBeDisabled();

    // Programmatic callbacks and global shortcuts must respect the same lock.
    fireEvent.click(add);
    fireEvent.click(increase);
    fireEvent.click(remove);
    fireEvent.keyDown(document.body, { key: "2", altKey: true });
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    expect(queueOfflineSale).toHaveBeenCalledTimes(1);
    expect(queueOfflineSale.mock.calls[0][1]).toMatchObject({
      items: [{ product_id: product.id, quantity: 1 }],
      payments: [{ method: "cash", amount: "50.00", amount_tendered: "50.00" }],
    });

    rejectSave(new Error("storage unavailable"));
    expect(await screen.findByText(copy.register.saleError)).toBeVisible();
    expect(add).not.toBeDisabled();
    expect(cash).toHaveValue(50);
    expect(remove).toBeVisible();
    fireEvent.click(increase);
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    expect(cash).toHaveValue(100);
  });

  it("does not let an old undo action put a removed product into the next sale", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "saved-sale" });
    syncOfflineSales.mockResolvedValue([]);
    const secondProduct = { ...product, id: "product-2", name: "Bolillo", sku: "PAN-002" };
    catalogApi.listProducts.mockResolvedValue([product, secondProduct]);
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: `${copy.register.add} ${secondProduct.name}` }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.removeItem(product.name) }));
    const undo = await screen.findByRole("button", { name: copy.register.undo });
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await screen.findByRole("dialog", { name: copy.register.offlineSaleSavedTitle });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getByText(copy.register.paymentEmptyTitle)).toBeVisible());
    fireEvent.click(undo);

    expect(screen.getByText(copy.register.paymentEmptyTitle)).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", {
      name: copy.register.removeItem(product.name),
    })).not.toBeInTheDocument());
  });

  it("requires explicit cash received when switching to split payments", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("checkbox", { name: /pago dividido/i }));

    expect(screen.getByLabelText(copy.register.amountTendered)).toHaveValue(null);
    expect(screen.getByText(copy.register.splitCashShort)).toBeVisible();
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toBeDisabled();
    expect(queueOfflineSale).not.toHaveBeenCalled();
  });

  it("does not submit the underlying cart while a product modifier dialog is open", async () => {
    getOpenShift.mockResolvedValue(openShift);
    const customizedProduct: Product = {
      ...product,
      id: "product-customized",
      name: "Café",
      sku: "CAFE-001",
      modifier_groups: [{
        id: "milk", tenant_id: "tenant-1", name: "Leche", is_required: true,
        min_selections: 1, max_selections: 1, sort_order: 0, is_active: true,
        options: [{
          id: "whole", group_id: "milk", name: "Entera", price_delta: "0.00",
          sort_order: 0, is_active: true,
        }],
      }],
    };
    catalogApi.listProducts.mockResolvedValue([product, customizedProduct]);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: `${copy.register.add} ${customizedProduct.name}` }));
    expect(await screen.findByRole("dialog", { name: /Café/ })).toBeVisible();
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    expect(queueOfflineSale).not.toHaveBeenCalled();
  });

  it("preserves entered cash and change when switching to split payments", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "split-sale" });
    syncOfflineSales.mockResolvedValue([]);
    renderRegister();
    await addProductToCart();
    fireEvent.change(screen.getByLabelText(copy.register.amountTendered), { target: { value: "100.00" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /pago dividido/i }));
    expect(screen.getByLabelText(copy.register.amountTendered)).toHaveValue(100);
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(queueOfflineSale).toHaveBeenCalledWith(
      "tenant-1",
      expect.objectContaining({ payments: [{ method: "cash", amount: "50.00", amount_tendered: "100.00" }] }),
      "shift-123",
      expect.objectContaining({ total_tendered: "100.00", total_change: "50.00" }),
      "tenant-1",
    ));
  });

  it("removes a line without updating ToastProvider from the cart updater", async () => {
    getOpenShift.mockResolvedValue(openShift);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.removeItem(product.name) }));

    expect(await screen.findByText(copy.register.itemRemoved(product.name))).toBeInTheDocument();
    expect(
      errorSpy.mock.calls.some((call) =>
        call.some((value) => String(value).includes("Cannot update a component")),
      ),
    ).toBe(false);
    errorSpy.mockRestore();
  });

  it("renders the saved catalog when product and category fetches fail offline", async () => {
    getOpenShift.mockRejectedValue(new Error("offline"));
    catalogApi.listProducts.mockRejectedValue(new Error("offline"));
    catalogApi.listCategories.mockRejectedValue(new Error("offline"));
    catalogCache.readCatalogCache.mockResolvedValue({
      tenant_id: "tenant-1",
      products: [product],
      categories: [],
      cached_at: "2026-07-09T16:30:00.000Z",
    });

    renderRegister();

    expect(await screen.findByText(copy.register.offlineCatalogNotice)).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: `${copy.register.add} ${product.name}` }),
    ).toBeInTheDocument();
    expect(catalogCache.readCatalogCache).toHaveBeenCalledWith("tenant-1");
  });

  it("shows the register load error when offline cache is unavailable", async () => {
    getOpenShift.mockRejectedValue(new Error("offline"));
    catalogApi.listProducts.mockRejectedValue(new Error("offline"));
    catalogApi.listCategories.mockRejectedValue(new Error("offline"));
    catalogCache.readCatalogCache.mockResolvedValue(undefined);

    renderRegister();

    expect(await screen.findByText(copy.register.loadError)).toBeInTheDocument();
    expect(screen.queryByText(copy.register.offlineCatalogNotice)).not.toBeInTheDocument();
  });

  it("adds a keyboard-wedge scan on Enter without waiting for the debounce", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    fireEvent.change(scanner, { target: { value: "PAN-001" } });
    fireEvent.keyDown(scanner, { key: "Enter" });

    expect(screen.getByRole("button", { name: copy.register.removeItem(product.name) })).toBeVisible();
    expect(scanner).toHaveValue("");
    await waitFor(() => expect(scanner).toHaveFocus());
  });

  it("accepts consecutive scans without duplicating the delayed callback", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    fireEvent.change(scanner, { target: { value: "PAN-001" } });
    fireEvent.keyDown(scanner, { key: "Enter" });
    fireEvent.change(scanner, { target: { value: "PAN-001" } });
    fireEvent.keyDown(scanner, { key: "Enter" });

    const cart = screen.getByLabelText(copy.register.cart);
    await waitFor(() => expect(cart).toHaveTextContent("2"));
    await new Promise((resolve) => window.setTimeout(resolve, 200));
    expect(cart).toHaveTextContent("2");
  });

  it("does not exceed known stock through SKU scans or the quantity control", async () => {
    getOpenShift.mockResolvedValue(openShift);
    inventoryApi.listStock.mockResolvedValue([{
      product_id: product.id,
      product_name: product.name,
      sku: product.sku,
      track_inventory: true,
      stock_on_hand: 1,
      reserved_quantity: 0,
      available_quantity: 1,
      low_stock_threshold: 0,
      is_low_stock: false,
    }]);
    renderRegister();

    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    await waitFor(() => expect(screen.getByRole("button", { name: `${copy.register.add} ${product.name}` })).toBeVisible());
    fireEvent.change(scanner, { target: { value: product.sku } });
    fireEvent.keyDown(scanner, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: copy.register.increaseQuantity }));

    const cart = screen.getByLabelText(copy.register.cart);
    expect(cart).toHaveTextContent("1");
    expect(await screen.findByText(copy.register.outOfStockBlocked(product.name))).toBeVisible();
  });

  it("respects a manual sheet collapse when another cart line is added", async () => {
    getOpenShift.mockResolvedValue(openShift);
    const secondProduct = { ...product, id: "product-2", name: "Bolillo", sku: "PAN-002" };
    catalogApi.listProducts.mockResolvedValue([product, secondProduct]);
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.collapseCart }));
    fireEvent.click(screen.getByRole("button", { name: `${copy.register.add} ${secondProduct.name}` }));

    expect(screen.getByRole("button", { name: copy.register.expandCart })).toHaveAttribute("aria-expanded", "false");
  });

  it("moves focus into the mobile sale summary and closes it with Escape", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();

    const addButton = await screen.findByRole("button", { name: `${copy.register.add} ${product.name}` });
    addButton.focus();
    fireEvent.click(addButton);
    const dialog = await screen.findByRole("dialog", { name: copy.register.cartSheetTitle });
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: copy.register.cartSheetTitle })).not.toBeInTheDocument();
    expect(addButton).toHaveFocus();
  });

  it("returns focus to a product activated without native pointer focus", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    const addButton = await screen.findByRole("button", { name: `${copy.register.add} ${product.name}` });
    expect(addButton).not.toHaveFocus();
    fireEvent.click(addButton);
    const dialog = await screen.findByRole("dialog", { name: copy.register.cartSheetTitle });
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: copy.register.cartSheetTitle })).not.toBeInTheDocument();
    expect(addButton).toHaveFocus();
  });

  it("gives the SKU clear action an accessible name", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    fireEvent.change(scanner, { target: { value: "PAN" } });
    expect(screen.getByRole("button", { name: copy.register.clearSkuSearch })).toBeVisible();
  });

  it("does not choose between duplicate exact SKUs and reports a no-match after lookup", async () => {
    getOpenShift.mockResolvedValue(openShift);
    const duplicate: Product = {
      ...product,
      id: "product-duplicate",
      name: "Concha grande",
    };
    catalogApi.listProducts.mockResolvedValue([product, duplicate]);
    renderRegister();

    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    fireEvent.change(scanner, { target: { value: "PAN-001" } });
    fireEvent.keyDown(scanner, { key: "Enter" });

    expect(await screen.findByText(copy.register.skuMultipleMatches)).toBeVisible();
    expect(screen.queryByRole("button", { name: copy.register.removeItem(product.name) })).not.toBeInTheDocument();

    fireEvent.change(scanner, { target: { value: "NO-EXISTE" } });
    fireEvent.keyDown(scanner, { key: "Enter" });
    expect(await screen.findByText(copy.register.skuNoMatch("NO-EXISTE"))).toBeVisible();
    expect(screen.getByText(copy.register.skuNoMatch("NO-EXISTE"))).toHaveAttribute("aria-live", "polite");
  });

  it("announces a sale saved on this device while offline", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "offline-announced-sale" });
    renderRegister();
    await addProductToCart();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
      fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
      const region = await screen.findByText(copy.register.offlineSaleSavedAnnouncement);
      expect(region).toHaveAttribute("aria-live", "polite");
      expect(claimOfflineSale).not.toHaveBeenCalled();
    } finally {
      onLine.mockRestore();
    }
  });

  it("labels the scanner input for assistive technology", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    expect(await screen.findByRole("textbox", { name: copy.register.skuSearchLabel })).toBe(
      screen.getByPlaceholderText(copy.register.skuSearchPlaceholder),
    );
  });

  it("hides manual discount and tax rate for roles without orders.discount", async () => {
    deniedPermissions.add("orders.discount");
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();
    expect(screen.getByText(copy.register.saleOptions)).toBeInTheDocument();
    expect(screen.queryByLabelText(copy.register.saleDiscount)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(copy.register.saleTax)).not.toBeInTheDocument();
  });

  it("keeps manual discount and tax rate for roles with orders.discount", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();
    expect(screen.getByLabelText(copy.register.saleDiscount)).toBeInTheDocument();
    expect(screen.getByLabelText(copy.register.saleTax)).toBeInTheDocument();
  });

  it("refreshes shift and stock once when focus and visibility fire together", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await screen.findByText(product.name);
    getOpenShift.mockClear();
    inventoryApi.listStock.mockClear();
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getOpenShift).toHaveBeenCalledTimes(1);
    expect(inventoryApi.listStock).toHaveBeenCalledTimes(1);
  });

  it("scans from the tenant catalog cache while offline", async () => {
    getOpenShift.mockRejectedValue(new Error("offline"));
    catalogApi.listProducts.mockRejectedValue(new Error("offline"));
    catalogApi.listCategories.mockRejectedValue(new Error("offline"));
    catalogCache.readCatalogCache.mockResolvedValue({
      tenant_id: "tenant-1",
      products: [product],
      categories: [],
      cached_at: "2026-07-09T16:30:00.000Z",
    });
    renderRegister();

    const scanner = await screen.findByPlaceholderText(copy.register.skuSearchPlaceholder);
    fireEvent.change(scanner, { target: { value: "PAN-001" } });
    fireEvent.keyDown(scanner, { key: "Enter" });

    expect(screen.getByRole("button", { name: copy.register.removeItem(product.name) })).toBeVisible();
    expect(screen.getByText(copy.register.offlineCatalogNotice)).toBeVisible();
  });

  it("shows the receipt and prints it in one tap after a synced sale", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "c-1" });
    syncOfflineSales.mockResolvedValue([
      { status: "synced", order: { id: "o-1", total_amount: "50.00" } },
    ]);
    getReceipt.mockResolvedValue({
      order_id: "o-1",
      receipt_number: "A-000123",
      tenant_name: "Sweet Home",
      created_at: "2026-07-09T16:30:00.000Z",
      status: "completed",
      items: [
        {
          product_name: "Concha",
          quantity: 1,
          unit_price_amount: "50.00",
          line_total_amount: "50.00",
          modifiers: [],
        },
      ],
      subtotal_amount: "50.00",
      total_amount: "50.00",
      payments: [
        {
          method: "cash",
          amount_amount: "50.00",
          amount_tendered_amount: "50.00",
          change_due_amount: "0.00",
          reference: null,
        },
      ],
      total_tendered: "50.00",
      total_change: "0.00",
      refunds: [],
      void: null,
    });
    const printSpy = vi.fn();
    vi.stubGlobal("print", printSpy);

    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(getReceipt).toHaveBeenCalledWith("o-1"));

    // Receipt number renders (desktop + mobile success blocks are both mounted).
    const printButtons = await screen.findAllByRole("button", {
      name: copy.register.printReceipt,
    });
    expect(printButtons.length).toBeGreaterThan(0);
    expect(screen.getAllByText("A-000123").length).toBeGreaterThan(0);

    fireEvent.click(printButtons[0]);
    expect(printSpy).toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("prints a clearly marked local receipt before an offline sale syncs", async () => {
    getOpenShift.mockRejectedValue(new Error("offline"));
    queueOfflineSale.mockImplementation(
      async (_sale: unknown, _shiftId: unknown, receiptSnapshot: unknown) => ({
        client_uuid: "abcd1234-0000-4000-8000-000000000001",
        receipt_snapshot: receiptSnapshot,
      }),
    );
    syncOfflineSales.mockRejectedValue(new TypeError("Failed to fetch"));
    const printSpy = vi.fn();
    vi.stubGlobal("print", printSpy);

    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("radio", { name: copy.register.bankTransfer }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    expect(
      (await screen.findAllByText(copy.register.offlineSaleSavedTitle)).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(copy.register.pendingSync).length).toBeGreaterThan(0);
    expect(screen.getAllByText(copy.register.localReceiptNumber("ABCD1234")).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/1 x Concha/).length).toBeGreaterThan(0);
    expect(getReceipt).not.toHaveBeenCalled();
    expect(queueOfflineSale).toHaveBeenCalledWith(
      "tenant-1",
      expect.anything(),
      undefined,
      expect.objectContaining({
        business_name: "Sweet Home",
        total_amount: "50.00",
        items: [expect.objectContaining({ product_name: "Concha" })],
      }),
      "tenant-1",
    );

    const printButtons = screen.getAllByRole("button", { name: copy.register.printReceipt });
    fireEvent.click(printButtons[0]);
    expect(printSpy).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });

  it("schedules recovery when foreground sync fails while the browser stays online", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "pending-sale" });
    const failure = new Error("Sync failed with status 503");
    syncOfflineSales.mockRejectedValue(failure);
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(scheduleOfflineSyncRetry).toHaveBeenCalledWith("tenant-1", failure));
    expect(queueOfflineSale).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: copy.register.removeItem(product.name) })).not.toBeInTheDocument(), { timeout: 5_000 });
    expect(screen.getAllByText(copy.register.offlineSaleSavedTitle).length).toBeGreaterThan(0);
  });

  it("preserves the original failed sale instead of restoring a cart that creates a second identity", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "failed-sale" });
    syncOfflineSales.mockResolvedValue([{
      client_uuid: "failed-sale",
      status: "failed",
      order_id: null,
      order: null,
      error: "OUT_OF_STOCK",
    }]);
    renderRegister();

    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

    await waitFor(() => expect(screen.getAllByText(copy.register.saleRejected).length).toBeGreaterThan(0));
    expect(screen.getAllByText(copy.register.offlineSaleSavedTitle).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: copy.register.viewQueue }).every(link => link.getAttribute("href") === "/sync-queue")).toBe(true);

    // Start the next sale, then attempt to charge: the rejected payment must
    // not reappear as a fresh cart or acquire a second queue UUID.
    fireEvent.click(screen.getAllByRole("button", { name: copy.register.newSale })[0]);
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    expect(queueOfflineSale).toHaveBeenCalledTimes(1);
  });

  it("opens the shift from the register without losing the cart in progress", async () => {
    getOpenShift.mockResolvedValueOnce(null).mockResolvedValue(openShift);
    openShiftRequest.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();
    await waitFor(() => expect(screen.getByRole("radio", { name: cashLabel })).toHaveAttribute("aria-disabled", "true"));

    fireEvent.click(screen.getAllByRole("button", { name: copy.register.openShift })[0]);
    expect(await screen.findByRole("dialog", { name: copy.openShiftModal.title })).toBeVisible();
    fireEvent.change(screen.getByLabelText(copy.openShiftModal.openingCash), { target: { value: "500" } });
    fireEvent.click(
      within(screen.getByRole("dialog", { name: copy.openShiftModal.title })).getByRole("button", { name: copy.openShiftModal.submit }),
    );

    await waitFor(() => expect(openShiftRequest).toHaveBeenCalledWith({ opening_cash_amount: "500" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: cashLabel })).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.getByRole("radio", { name: cashLabel })).toBeChecked();
    expect(screen.queryByRole("dialog", { name: copy.openShiftModal.title })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.register.removeItem(product.name) })).toBeInTheDocument();
  });

  it("keeps the cart and the shift dialog when opening the shift fails", async () => {
    getOpenShift.mockResolvedValue(null);
    openShiftRequest.mockRejectedValue(new Error("network"));
    renderRegister();
    await addProductToCart();

    await waitFor(() => expect(screen.getByRole("radio", { name: cashLabel })).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(screen.getAllByRole("button", { name: copy.register.openShift })[0]);
    const dialog = await screen.findByRole("dialog", { name: copy.openShiftModal.title });
    fireEvent.click(within(dialog).getByRole("button", { name: copy.openShiftModal.submit }));

    await waitFor(() => expect(openShiftRequest).toHaveBeenCalled());
    expect(await screen.findByRole("dialog", { name: copy.openShiftModal.title })).toBeVisible();
    expect(screen.getByRole("button", { name: copy.register.removeItem(product.name) })).toBeInTheDocument();
  });

  it("suggests cash amounts above the total and shows the total on the charge button", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();

    // $50.00 total: exact plus round-ups, never a bill below the total.
    for (const amount of ["$60", "$100", "$200", "$500"]) {
      expect(screen.getByRole("button", { name: amount })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "$50" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toHaveTextContent("$50.00");
  });

  it("shows split payment without opening a disclosure", async () => {
    getOpenShift.mockResolvedValue(openShift);
    renderRegister();
    await addProductToCart();

    expect(screen.getByRole("checkbox", { name: /pago dividido/i })).toBeVisible();
  });

  it("returns focus to the search box after starting a new sale on desktop", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      getOpenShift.mockResolvedValue(openShift);
      queueOfflineSale.mockResolvedValue({ client_uuid: "focus-sale" });
      syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "focus-order", total_amount: "50.00" } }]);
      renderRegister();
      await addProductToCart();
      fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
      fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

      fireEvent.click((await screen.findAllByRole("button", { name: copy.register.newSale }))[0]);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByPlaceholderText(copy.register.skuSearchPlaceholder)),
      );
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("starts the next sale with the N shortcut", async () => {
    getOpenShift.mockResolvedValue(openShift);
    queueOfflineSale.mockResolvedValue({ client_uuid: "shortcut-sale" });
    syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "shortcut-order", total_amount: "50.00" } }]);
    renderRegister();
    await addProductToCart();
    fireEvent.click(screen.getByRole("button", { name: copy.register.exactCash }));
    fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));
    await screen.findAllByRole("button", { name: copy.register.newSale });

    fireEvent.keyDown(document.body, { key: "n" });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: copy.register.newSale })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: copy.register.completeSale })).toBeDisabled();
  });

  describe("on desktop", () => {
    let originalWidth: number;
    beforeEach(() => {
      originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    });
    afterEach(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    });

    it("keeps one compact line per product where the minus removes the last unit with undo", async () => {
      getOpenShift.mockResolvedValue(openShift);
      renderRegister();
      await addProductToCart();

      const line = await screen.findByTestId("cart-line");
      expect(within(line).getByText(product.name)).toBeInTheDocument();
      expect(within(line).getByText("$50.00")).toBeInTheDocument();
      expect(within(line).queryByRole("button", { name: copy.register.decreaseQuantity })).not.toBeInTheDocument();
      fireEvent.click(within(line).getByRole("button", { name: copy.register.increaseQuantity }));
      expect(within(line).getByText("$100.00")).toBeInTheDocument();
      fireEvent.click(within(line).getByRole("button", { name: copy.register.decreaseQuantity }));
      fireEvent.click(within(line).getByRole("button", { name: copy.register.removeItem(product.name) }));

      await waitFor(() => expect(screen.queryByTestId("cart-line")).not.toBeInTheDocument());
      expect(await screen.findByRole("button", { name: copy.register.undo })).toBeInTheDocument();
    });

    it("keeps payment, cash received and Cobrar in the footer, apart from the cart and sale options", async () => {
      getOpenShift.mockResolvedValue(openShift);
      renderRegister();
      await addProductToCart();

      const line = await screen.findByTestId("cart-line");
      const scroller = line.closest(".overflow-y-auto")!;
      const charge = screen.getByRole("button", { name: copy.register.completeSale });
      expect(scroller).toContainElement(screen.getByText(copy.register.saleOptions));
      expect(scroller).not.toContainElement(charge);
      expect(scroller).not.toContainElement(screen.getByRole("radiogroup", { name: copy.register.paymentMethod }));
      expect(scroller).not.toContainElement(screen.getByLabelText(copy.register.amountTendered));
      expect(charge.closest("form")).toContainElement(line);
    });

    it("replaces the cart with the confirmation, change and next sale, focused for the keyboard", async () => {
      getOpenShift.mockResolvedValue(openShift);
      queueOfflineSale.mockResolvedValue({ client_uuid: "desktop-sale" });
      syncOfflineSales.mockResolvedValue([{ status: "synced", order: { id: "desktop-order", total_amount: "50.00" } }]);
      renderRegister();
      await addProductToCart();
      fireEvent.change(screen.getByLabelText(copy.register.amountTendered), { target: { value: "120" } });
      fireEvent.click(screen.getByRole("button", { name: copy.register.completeSale }));

      const confirmation = await screen.findByRole("region", { name: copy.register.saleSuccessTitle });
      expect(within(confirmation).getByText("$50.00")).toBeInTheDocument();
      expect(within(confirmation).getByText(copy.register.changeDue).parentElement).toHaveTextContent("$70.00");
      const next = within(confirmation).getByRole("button", { name: copy.register.newSale });
      await waitFor(() => expect(next).toHaveFocus());
      // The $0.00 cart and its Cobrar button are not left behind it.
      expect(screen.queryByRole("button", { name: copy.register.completeSale })).not.toBeInTheDocument();

      fireEvent.click(next);
      expect(await screen.findByRole("button", { name: copy.register.completeSale })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: copy.register.saleSuccessTitle })).not.toBeInTheDocument();
    });
  });
});

describe("RegisterView cache-first catalog", () => {
  const cachedProduct: Product = { ...product, id: "product-cached", name: "Concha", sku: "PAN-001" };
  const freshProduct: Product = { ...product, id: "product-fresh", name: "Bolillo", sku: "PAN-002" };
  const cachedCatalog = {
    tenant_id: "tenant-1",
    products: [cachedProduct],
    categories: [],
    cached_at: "2026-07-17T16:30:00.000Z",
  };

  beforeEach(() => {
    getOpenShift.mockResolvedValue(openShift);
    getReceipt.mockRejectedValue(new Error("no receipt"));
    catalogCache.readCatalogCache.mockResolvedValue(cachedCatalog);
    catalogCache.saveCatalogCache.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("paints the cached catalog before the network resolves, without the offline notice", async () => {
    // Network fetch that never settles during the assertion window.
    let resolveProducts: (products: Product[]) => void = () => undefined;
    catalogApi.listProducts.mockImplementation(
      () => new Promise<Product[]>((resolve) => (resolveProducts = resolve)),
    );
    catalogApi.listCategories.mockResolvedValue([]);

    renderRegister();

    // Cached product is usable while the request is still in flight...
    expect(
      await screen.findByRole("button", { name: `${copy.register.add} ${cachedProduct.name}` }),
    ).toBeInTheDocument();
    // ...and the offline notice is NOT shown: the network verdict isn't in yet.
    expect(screen.queryByText(copy.register.offlineCatalogNotice)).not.toBeInTheDocument();

    resolveProducts([cachedProduct]);
  });

  it("replaces the cached catalog and re-saves the cache when the fetch resolves", async () => {
    catalogApi.listProducts.mockResolvedValue([freshProduct]);
    catalogApi.listCategories.mockResolvedValue([]);

    renderRegister();

    expect(
      await screen.findByRole("button", { name: `${copy.register.add} ${freshProduct.name}` }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: `${copy.register.add} ${cachedProduct.name}` }))
        .not.toBeInTheDocument(),
    );
    expect(screen.queryByText(copy.register.offlineCatalogNotice)).not.toBeInTheDocument();
    expect(catalogCache.saveCatalogCache).toHaveBeenCalledWith("tenant-1", [freshProduct], []);
  });

  it("keeps the cached catalog and shows the offline notice when the fetch fails", async () => {
    catalogApi.listProducts.mockRejectedValue(new Error("offline"));
    catalogApi.listCategories.mockRejectedValue(new Error("offline"));

    renderRegister();

    expect(await screen.findByText(copy.register.offlineCatalogNotice)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `${copy.register.add} ${cachedProduct.name}` }),
    ).toBeInTheDocument();
  });
});
