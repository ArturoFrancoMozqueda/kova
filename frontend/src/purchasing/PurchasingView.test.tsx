import type { CommercialAccess } from "@/auth/types";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

const authPlan = vi.hoisted(() => ({ access: undefined as CommercialAccess | undefined }));
vi.mock("@/auth/useAuth", () => ({ useOptionalAuth: () => ({ state: { status: "authenticated", commercialAccess: authPlan.access } }) }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/auth/permissions", () => ({ INVENTORY_ADJUST_PERMISSION: "inventory.adjust", BILLING_VIEW_PERMISSION: "billing.view", usePermission: () => true }));
vi.mock("@/catalog/api", () => ({ listProducts: vi.fn() }));
vi.mock("./api", () => ({ listSuppliers: vi.fn(), listPurchases: vi.fn(), createSupplier: vi.fn(), createPurchase: vi.fn(), receivePurchase: vi.fn(), cancelPurchase: vi.fn() }));

import { listProducts } from "@/catalog/api";
import { cancelPurchase, listPurchases, listSuppliers, receivePurchase, createSupplier, type Supplier } from "./api";
import type { Product } from "@/catalog/types";
import PurchasingView from "./PurchasingView";

const mount = (path = "/purchasing") => render(<MemoryRouter initialEntries={[path]}><PurchasingView /></MemoryRouter>);

beforeEach(() => {
  authPlan.access = undefined;
  vi.clearAllMocks();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  vi.mocked(listProducts).mockResolvedValue([]);
  vi.mocked(listSuppliers).mockResolvedValue([]);
  vi.mocked(listPurchases).mockResolvedValue([{ id: "purchase-1", branch_id: "branch-1", supplier_id: "supplier-1", supplier_name: "Molino", notes: null, status: "partial", created_at: "2026-10-05T12:00:00Z", items: [{ id: "item-1", product_id: "product-1", product_name: "Harina", quantity: 10, received_quantity: 3, unit_cost: "4.50" }] }]);
});

it("receives only entered pending units and leaves cost unchanged by default", async () => {
  vi.mocked(receivePurchase).mockResolvedValue({} as Awaited<ReturnType<typeof receivePurchase>>);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Recibir mercancía" }));
  const quantity = screen.getByLabelText("Harina · pendientes 7");
  fireEvent.change(quantity, { target: { value: "2" } });
  // Receiving less without closing keeps the rest pending: no reason requested.
  expect(screen.queryByLabelText("Motivo del faltante")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Confirmar recepción" }));
  await waitFor(() => expect(receivePurchase).toHaveBeenCalledWith("purchase-1", [{ item_id: "item-1", quantity: 2 }], false, expect.any(String)));
});

it("asks for a reason when more arrived than ordered", async () => {
  vi.mocked(receivePurchase).mockResolvedValue({} as Awaited<ReturnType<typeof receivePurchase>>);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Recibir mercancía" }));
  fireEvent.change(screen.getByLabelText("Harina · pendientes 7"), { target: { value: "9" } });
  const reason = screen.getByLabelText("Motivo de las 2 de más");
  expect(reason).toBeRequired();
  fireEvent.change(reason, { target: { value: "Bonificación del proveedor" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirmar recepción" }));
  await waitFor(() => expect(receivePurchase).toHaveBeenCalledWith("purchase-1", [{ item_id: "item-1", quantity: 9, difference_reason: "Bonificación del proveedor" }], false, expect.any(String)));
});

it("closes a line short with its reason", async () => {
  vi.mocked(receivePurchase).mockResolvedValue({} as Awaited<ReturnType<typeof receivePurchase>>);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Recibir mercancía" }));
  fireEvent.change(screen.getByLabelText("Harina · pendientes 7"), { target: { value: "5" } });
  fireEvent.click(screen.getByLabelText("Ya no llegará el resto: cerrar la partida con 2 sin llegar"));
  fireEvent.change(screen.getByLabelText("Motivo del faltante"), { target: { value: "Sin existencias" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirmar recepción" }));
  await waitFor(() => expect(receivePurchase).toHaveBeenCalledWith("purchase-1", [{ item_id: "item-1", quantity: 5, close_remaining: true, difference_reason: "Sin existencias" }], false, expect.any(String)));
});

it("shows the evidence of a line closed short", async () => {
  vi.mocked(listPurchases).mockResolvedValue([{ id: "purchase-1", branch_id: "branch-1", supplier_id: "supplier-1", supplier_name: "Molino", notes: null, status: "received", created_at: "2026-10-05T12:00:00Z", items: [{ id: "item-1", product_id: "product-1", product_name: "Harina", quantity: 10, received_quantity: 6, unit_cost: "4.50", closed_at: "2026-10-06T12:00:00Z", difference_reason: "Sin existencias" }] }]);
  mount();
  expect(await screen.findByText("Cerrada con 4 sin llegar · Sin existencias")).toBeVisible();
  // The closed line counts as settled: 6 of 6 expected, not 6 of 10.
  expect(screen.getByText("6 de 6 unidades")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Recibir mercancía" })).not.toBeInTheDocument();
});

it("blocks purchasing while offline", async () => {
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  mount();
  expect(await screen.findByRole("button", { name: "Recibir mercancía" })).toBeDisabled();
  expect(screen.getByText("Conéctate a internet para crear compras y recibir mercancía.")).toBeVisible();
  expect(receivePurchase).not.toHaveBeenCalled();
});

it("does not show setup empty states while the first purchasing load is pending", async () => {
  let resolveSuppliers!: (rows: Supplier[]) => void;
  vi.mocked(listSuppliers).mockReturnValue(new Promise<Supplier[]>(resolve => { resolveSuppliers = resolve; }));
  vi.mocked(listProducts).mockResolvedValue([{
    id: "product-1", tenant_id: "tenant-1", category_id: null, name: "Harina",
    description: null, sku: null, price_amount: "10.00", track_inventory: true,
    low_stock_threshold: 2, image_url: null, image_position_x: 50, image_position_y: 50,
    image_zoom: 1, is_active: true, modifier_groups: [],
  } satisfies Product]);
  mount();

  expect(screen.getByText("Cargando compras…")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Nuevo proveedor" }));
  expect(screen.getByText("Cargando proveedores…")).toBeInTheDocument();
  expect(screen.queryByText("Agrega tu primer proveedor para preparar una compra.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Preparar compra" }));
  expect(screen.getByText("Cargando productos con inventario…")).toBeInTheDocument();
  expect(screen.queryByText("Agrega tu primer proveedor para preparar una compra.")).not.toBeInTheDocument();
  expect(screen.queryByText("Activa el control de inventario de tus productos en Catálogo para comprarlos.")).not.toBeInTheDocument();
  expect(screen.queryByText("No hay compras en esta página.")).not.toBeInTheDocument();

  await act(async () => { resolveSuppliers([{ id: "supplier-1", name: "Molino", contact: null, is_active: true }]); });
  expect(screen.queryByText("Cargando compras…")).not.toBeInTheDocument();
  expect(screen.queryByText("Cargando proveedores…")).not.toBeInTheDocument();
  expect(screen.queryByText("Cargando productos con inventario…")).not.toBeInTheDocument();
  expect(screen.getByRole("option", { name: "Molino" })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "Harina" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Recibir mercancía" })).toBeInTheDocument();
});

it("shows setup empty states only after the requests successfully return empty results", async () => {
  let resolveSuppliers!: (rows: Supplier[]) => void;
  vi.mocked(listSuppliers).mockReturnValue(new Promise<Supplier[]>(resolve => { resolveSuppliers = resolve; }));
  vi.mocked(listPurchases).mockResolvedValue([]);
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Nuevo proveedor" }));

  expect(screen.queryByText("Agrega tu primer proveedor para preparar una compra.")).not.toBeInTheDocument();
  await act(async () => { resolveSuppliers([]); });
  expect(screen.getByText("Agrega tu primer proveedor para preparar una compra.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Preparar compra" }));
  expect(screen.getByText("Activa el control de inventario de tus productos en Catálogo para comprarlos.")).toBeInTheDocument();
  expect(screen.getByText("No hay compras en esta página.")).toBeInTheDocument();
});

it("keeps a load failure distinct from empty results and clears it after a successful retry", async () => {
  vi.mocked(listSuppliers).mockRejectedValueOnce(new Error("No pudimos consultar proveedores."));
  vi.mocked(listPurchases).mockResolvedValue([]);
  mount();

  expect(await screen.findByRole("alert")).toHaveTextContent("No pudimos consultar proveedores.");
  expect(screen.queryByText("Agrega tu primer proveedor para preparar una compra.")).not.toBeInTheDocument();
  expect(screen.queryByText("Activa el control de inventario de tus productos en Catálogo para comprarlos.")).not.toBeInTheDocument();
  expect(screen.queryByText("No hay compras en esta página.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Actualizar" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Nuevo proveedor" }));
  expect(screen.getByText("Agrega tu primer proveedor para preparar una compra.")).toBeInTheDocument();
});

it("prioritizes existing purchases and opens setup only from the header actions", async () => {
  mount();
  const record = await screen.findByRole("region", { name: /^Compra de Molino ·/ });
  expect(record).not.toHaveTextContent("purchase-1");
  expect(record).not.toHaveTextContent("Referencia purchase");
  const prepare = screen.getByRole("button", { name: "Preparar compra" });
  const supplier = screen.getByRole("button", { name: "Nuevo proveedor" });
  expect(prepare).toHaveAttribute("aria-expanded", "false");
  expect(supplier).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByLabelText("Nombre")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Crear compra pendiente" })).not.toBeInTheDocument();

  fireEvent.click(prepare);
  const form = screen.getByRole("region", { name: "Preparar compra pendiente" });
  expect(prepare).toHaveAttribute("aria-expanded", "true");
  expect(prepare).toHaveAttribute("aria-controls", form.id);
  expect(form).toHaveFocus();
  expect(record.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("button", { name: "Crear compra pendiente" })).toBeDisabled();
  expect(receivePurchase).not.toHaveBeenCalled();
});

it("preserves supplier and purchase drafts when folding or switching setup panels", async () => {
  mount();
  await screen.findByRole("region", { name: /^Compra de Molino ·/ });
  const supplier = screen.getByRole("button", { name: "Nuevo proveedor" });
  const purchase = screen.getByRole("button", { name: "Preparar compra" });
  fireEvent.click(supplier);
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Proveedor del borrador" } });
  fireEvent.change(screen.getByLabelText("Teléfono o correo (opcional)"), { target: { value: "contacto@example.com" } });
  fireEvent.click(purchase);
  fireEvent.change(screen.getByLabelText("Unidades"), { target: { value: "8" } });
  fireEvent.change(screen.getByLabelText("Costo unitario MXN"), { target: { value: "25.50" } });
  fireEvent.change(screen.getByLabelText("Referencia o notas (opcional)"), { target: { value: "Compra pendiente de revisar" } });
  fireEvent.click(purchase);
  expect(screen.queryByRole("region", { name: "Preparar compra pendiente" })).not.toBeInTheDocument();
  fireEvent.click(supplier);
  expect(screen.getByLabelText("Nombre")).toHaveValue("Proveedor del borrador");
  expect(screen.getByLabelText("Teléfono o correo (opcional)")).toHaveValue("contacto@example.com");
  fireEvent.click(purchase);
  expect(screen.getByLabelText("Unidades")).toHaveValue(8);
  expect(screen.getByLabelText("Costo unitario MXN")).toHaveValue(25.5);
  expect(screen.getByLabelText("Referencia o notas (opcional)")).toHaveValue("Compra pendiente de revisar");
});

it("opens the exact purchase from replenishment without receiving anything, including on a fresh mount", async () => {
  const view = mount("/purchasing?purchase_id=purchase-1");
  const record = await screen.findByRole("region", { name: /^Compra de Molino ·/ });
  await waitFor(() => expect(record).toHaveFocus());
  expect(screen.getByRole("status")).toHaveTextContent("Estás revisando la compra del enlace");
  expect(screen.queryByRole("button", { name: "Confirmar recepción" })).not.toBeInTheDocument();
  expect(receivePurchase).not.toHaveBeenCalled();
  view.unmount();

  mount("/purchasing?purchase_id=purchase-1");
  await waitFor(() => expect(screen.getByRole("region", { name: /^Compra de Molino ·/ })).toHaveFocus());
  expect(receivePurchase).not.toHaveBeenCalled();
});

it("does not substitute another purchase when the link is outside the loaded page or branch", async () => {
  mount("/purchasing?purchase_id=another-purchase");
  await screen.findByText(/La compra del enlace no aparece en esta página/);
  expect(screen.getByRole("region", { name: /^Compra de Molino ·/ })).not.toHaveFocus();
  expect(screen.queryByRole("button", { name: "Confirmar recepción" })).not.toBeInTheDocument();
  expect(receivePurchase).not.toHaveBeenCalled();
});

it("keeps raw network and database diagnostics out of the purchasing screen", async () => {
  vi.mocked(listSuppliers).mockRejectedValueOnce(new TypeError("Failed to fetch https://private.invalid/api"));
  mount();
  expect(await screen.findByRole("alert")).not.toHaveTextContent(/Failed to fetch|private.invalid|\/api/);
  expect(screen.getByRole("alert")).toHaveTextContent(/conexión|internet|conect/i);
});


it("returns to the purchase with the saved supplier selected and the full draft preserved", async () => {
  const supplier = { id: "supplier-created", name: "Molino del Centro", contact: null, is_active: true };
  vi.mocked(createSupplier).mockResolvedValue(supplier);
  vi.mocked(listSuppliers).mockResolvedValue([supplier]).mockResolvedValueOnce([]);
  mount(); await screen.findByRole("region", { name: /^Compra de Molino ·/ });
  fireEvent.click(screen.getByRole("button", { name: "Preparar compra" }));
  fireEvent.change(screen.getByLabelText("Unidades"), { target: { value: "8" } });
  fireEvent.change(screen.getByLabelText("Costo unitario MXN"), { target: { value: "25.50" } });
  fireEvent.change(screen.getByLabelText("Referencia o notas (opcional)"), { target: { value: "Entrega el viernes" } });
  fireEvent.click(screen.getByRole("button", { name: "Registrar proveedor sin perder la compra" }));
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: supplier.name } });
  fireEvent.click(screen.getByRole("button", { name: "Guardar proveedor" }));
  await waitFor(() => expect(screen.getByLabelText("Proveedor")).toHaveValue(supplier.id));
  expect(screen.getByLabelText("Unidades")).toHaveValue(8);
  expect(screen.getByLabelText("Costo unitario MXN")).toHaveValue(25.5);
  expect(screen.getByLabelText("Referencia o notas (opcional)")).toHaveValue("Entrega el viernes");
  expect(screen.getByRole("region", { name: "Preparar compra pendiente" })).toHaveFocus();
  expect(createSupplier).toHaveBeenCalledWith(supplier.name, "", expect.any(String));
});


it("keeps an existing purchase receivable after downgrade while preventing new purchases and suppliers", async () => {
  authPlan.access = { allowed: true, reason: "active", valid_until: null, plan_code: "esencial", features: ["inventory"] };
  mount();
  expect(await screen.findByRole("button", { name: "Recibir mercancía" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Preparar compra" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Nuevo proveedor" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Recibir mercancía" }));
  expect(screen.getByRole("button", { name: "Confirmar recepción" })).toBeEnabled();
});

it("draws received vs. ordered units per line and for the whole purchase", async () => {
  mount();
  expect(await screen.findByText(/3 de 10 recibidas/)).toBeInTheDocument();
  const line = screen.getByRole("meter", { name: "Harina, unidades recibidas: 3 de 10" });
  expect(line).toHaveAttribute("aria-valuenow", "3");
  expect(line).toHaveAttribute("aria-valuemax", "10");
  expect(screen.getByRole("meter", { name: "Avance de la recepción: 3 de 10 unidades" })).toBeInTheDocument();
  expect(screen.getByText("3 de 10 unidades")).toBeInTheDocument();
});

it("confirms cancelling pending units in the shared dialog instead of a browser prompt", async () => {
  const nativeConfirm = vi.spyOn(window, "confirm");
  vi.mocked(cancelPurchase).mockResolvedValue({} as Awaited<ReturnType<typeof cancelPurchase>>);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Cancelar pendiente" }));
  const dialog = await screen.findByRole("dialog", { name: "¿Cancelar las unidades pendientes?" });
  expect(dialog).toHaveTextContent("Compra de Molino");
  fireEvent.click(screen.getByRole("button", { name: "Conservar compra" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(cancelPurchase).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancelar pendiente" }));
  const again = await screen.findByRole("dialog");
  fireEvent.click(within(again).getByRole("button", { name: "Cancelar pendiente" }));
  await waitFor(() => expect(cancelPurchase).toHaveBeenCalledWith("purchase-1", expect.any(String)));
  expect(nativeConfirm).not.toHaveBeenCalled();
  nativeConfirm.mockRestore();
});
