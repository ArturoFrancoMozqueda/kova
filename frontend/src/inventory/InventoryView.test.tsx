import type { CommercialAccess } from "@/auth/types";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { copy } from "@/i18n/messages";
import InventoryView from "./InventoryView";
import { adjustStock, listLowStock, listMovements, listStock, listVelocity, recordStockTake, updateLowStockThreshold } from "./api";
import type { StockItem } from "./types";
import { listLots, type Lot } from "./lots";

const authIdentity = vi.hoisted(() => ({ tenantId: "tenant-1", user: { id: "user-1" }, commercialAccess: undefined as CommercialAccess | undefined }));
vi.mock("../auth/useAuth", () => ({ useOptionalAuth: () => ({ state: { status: "authenticated", ...authIdentity } }) }));

vi.mock("../auth/permissions", () => ({
  INVENTORY_ADJUST_PERMISSION: "inventory.adjust",
  usePermission: () => true,
}));
vi.mock("./api", () => ({
  adjustStock: vi.fn(),
  listLowStock: vi.fn(),
  listMovements: vi.fn(),
  listStock: vi.fn(),
  listVelocity: vi.fn(),
  recordStockTake: vi.fn(),
  updateLowStockThreshold: vi.fn(),
}));
vi.mock("@/catalog/api", () => ({ listProducts: vi.fn(async () => []) }));
vi.mock("./lots", async importOriginal => ({
  ...await importOriginal<typeof import("./lots")>(),
  listLots: vi.fn(),
}));

const item: StockItem = {
  product_id: "product-1",
  product_name: "Café",
  sku: "CAF-1",
  track_inventory: true,
  stock_on_hand: 10,
  reserved_quantity: 0,
  available_quantity: 10,
  low_stock_threshold: 2,
  is_low_stock: false,
};

function renderView() {
  return render(<MemoryRouter><ToastProvider><InventoryView /></ToastProvider></MemoryRouter>);
}

async function openModal(action = copy.inventoryView.adjust) {
  renderView();
  await screen.findByRole("heading", { name: item.product_name });
  if (action === copy.inventoryView.stockTake || action === copy.inventoryView.setThreshold) {
    fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.moreActions(item.product_name) }));
  }
  fireEvent.click(screen.getByRole("button", { name: action }));
  return screen.getByRole("dialog");
}

beforeEach(() => {
  vi.resetAllMocks();
  authIdentity.commercialAccess = undefined;
  authIdentity.tenantId = "tenant-1";
  authIdentity.user.id = "user-1";
  vi.mocked(listStock).mockResolvedValue([item]);
  vi.mocked(listLowStock).mockResolvedValue([]);
  vi.mocked(listVelocity).mockResolvedValue([]);
});

describe("inventory write safety", () => {
  it("requires an explicit physical count instead of submitting the initial zero", async () => {
    const dialog = await openModal(copy.inventoryView.stockTake);
    expect(within(dialog).getByLabelText(copy.inventoryModal.countedQuantity)).toHaveValue(null);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeDisabled();
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(copy.inventoryModal.amountRequired);
  });

  it("opens an adjustment without an error and previews the resulting stock", async () => {
    const dialog = await openModal();
    const amount = within(dialog).getByLabelText(copy.inventoryModal.quantityDelta);
    expect(amount).toHaveValue(null);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByText(copy.inventoryModal.adjustHint)).toBeVisible();

    fireEvent.change(amount, { target: { value: "3" } });
    expect(within(dialog).getByText(copy.inventoryModal.resultingStock(10, 13))).toBeVisible();
    fireEvent.change(amount, { target: { value: "-4" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reasonCode), { target: { value: "caducidad" } });
    expect(within(dialog).getByText(copy.inventoryModal.resultingStock(10, 6))).toBeVisible();
  });

  it("explains a missing quantity once the owner tries to save", async () => {
    const dialog = await openModal();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Compra" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(copy.inventoryModal.amountRequired);
    expect(adjustStock).not.toHaveBeenCalled();
  });

  it.each(["0", "1.5", "9007199254740992", "-11", "2147483648", "-2147483649", "2147483638"])("blocks an invalid adjustment of %s before calling the API", async (amount) => {
    const dialog = await openModal();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: amount } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Compra" } });

    expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeDisabled();
    fireEvent.submit(dialog.querySelector("form")!);
    expect(adjustStock).not.toHaveBeenCalled();
  });

  it.each([copy.inventoryView.stockTake, copy.inventoryView.setThreshold])("blocks a negative quantity in %s", async (action) => {
    const dialog = await openModal(action);
    fireEvent.change(within(dialog).getByRole("spinbutton"), { target: { value: "-1" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/negativ/);
    expect(recordStockTake).not.toHaveBeenCalled();
    expect(updateLowStockThreshold).not.toHaveBeenCalled();
  });

  it.each([copy.inventoryView.stockTake, copy.inventoryView.setThreshold])("limits %s to the INTEGER contract and allows its boundary", async (action) => {
    const dialog = await openModal(action);
    const amount = within(dialog).getByRole("spinbutton");
    expect(amount).toHaveAttribute("max", "2147483647");
    expect(amount).toHaveAttribute("min", "0");
    fireEvent.change(amount, { target: { value: "2147483648" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).not.toHaveBeenCalled();
    expect(updateLowStockThreshold).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("límite permitido");
    fireEvent.change(amount, { target: { value: "2147483647" } });
    if (action === copy.inventoryView.stockTake) {
      fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    }
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled();
  });

  it("bounds an adjustment by current stock and allows reaching the maximum exactly", async () => {
    const dialog = await openModal();
    const amount = within(dialog).getByRole("spinbutton");
    expect(amount).toHaveAttribute("min", "-10");
    expect(amount).toHaveAttribute("max", "2147483637");
    fireEvent.change(amount, { target: { value: "2147483637" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Compra" } });
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled();
  });

  it("requires an outgoing reason code and allows a typed withdrawal down to zero", async () => {
    const dialog = await openModal();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: "-10" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Caducidad" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(adjustStock).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(copy.inventoryModal.reasonCodeRequired);
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reasonCode), { target: { value: "caducidad" } });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(adjustStock).toHaveBeenCalledWith(item.product_id, -10, "Caducidad", "caducidad", expect.any(String)));
  });

  it.each([copy.inventoryView.stockTake, copy.inventoryView.setThreshold])("blocks fractional quantities in %s", async (action) => {
    const dialog = await openModal(action);
    fireEvent.change(within(dialog).getByRole("spinbutton"), { target: { value: "2.5" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("cantidad entera");
    expect(recordStockTake).not.toHaveBeenCalled();
    expect(updateLowStockThreshold).not.toHaveBeenCalled();
  });

  it("rejects whitespace-only reasons and trims a valid reason", async () => {
    vi.mocked(adjustStock).mockResolvedValue({ id: "movement-1", product_id: item.product_id, movement_type: "adjustment", quantity_delta: 3, stock_on_hand: 13, reason: "Compra" });
    const dialog = await openModal();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: "3" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "   " } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(adjustStock).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("motivo");

    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "  Compra  " } });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(adjustStock).toHaveBeenCalledWith(item.product_id, 3, "Compra", null, expect.any(String)));
  });

  it("clears an outgoing reason code when an adjustment changes to incoming stock", async () => {
    const dialog = await openModal();
    const amount = within(dialog).getByLabelText(copy.inventoryModal.quantityDelta);
    fireEvent.change(amount, { target: { value: "-2" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reasonCode), { target: { value: "merma" } });
    fireEvent.change(amount, { target: { value: "3" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Compra" } });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(adjustStock).toHaveBeenCalledWith(item.product_id, 3, "Compra", null, expect.any(String)));
  });

  it("keeps a pending write open and prevents duplicate submissions", async () => {
    let rejectWrite!: (cause: Error) => void;
    vi.mocked(adjustStock).mockImplementation(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    const dialog = await openModal();
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: "3" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Compra" } });
    const form = dialog.querySelector("form")!;
    act(() => { fireEvent.submit(form); fireEvent.submit(form); });
    expect(adjustStock).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("spinbutton")).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.cancel })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cerrar" }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await act(async () => { rejectWrite(new Error("connection failed")); });
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled();
    expect(within(dialog).getByLabelText(copy.inventoryModal.reason)).toHaveValue("Compra");
  });

  it.each([copy.inventoryView.stockTake, copy.inventoryView.setThreshold])("allows a valid zero in %s", async (action) => {
    const dialog = await openModal(action);
    fireEvent.change(within(dialog).getByRole("spinbutton"), { target: { value: "0" } });
    if (action === copy.inventoryView.stockTake) {
      fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    }
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled();
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => {
      if (action === copy.inventoryView.stockTake) expect(recordStockTake).toHaveBeenCalledWith(item.product_id, 0, "Conteo físico", expect.any(String));
      else expect(updateLowStockThreshold).toHaveBeenCalledWith(item.product_id, 0, expect.any(String));
    });
  });
});

describe("physical counts by lot", () => {
  const lots: Lot[] = ["Lote A", "Lote B"].map((code, index) => ({
    id: `lot-${index}`, product_id: item.product_id, code, is_unknown: false,
    manufactured_on: null, rotation_on: null, expires_on: null,
    rotation_label: "consumo_preferente", stock_on_hand: 5,
    reserved_quantity: 0, available_quantity: 5, stock_conflict: false, date_status: "sin_fecha",
  }));

  beforeEach(() => {
    vi.mocked(listStock).mockResolvedValue([{ ...item, track_lots: true }]);
    vi.mocked(listLots).mockResolvedValue(lots);
  });

  it("requires every lot to be counted and preserves an explicitly entered zero", async () => {
    const dialog = await openModal(copy.inventoryView.stockTake);
    const first = await within(dialog).findByLabelText("Lote A");
    const second = within(dialog).getByLabelText("Lote B");
    expect(first).toHaveValue(null);
    expect(second).toHaveValue(null);
    const total = within(dialog).getByLabelText(copy.inventoryModal.countedQuantity);
    expect(total).toHaveValue(null);
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    fireEvent.change(first, { target: { value: "3" } });
    expect(total).toHaveValue(null);
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).not.toHaveBeenCalled();
    fireEvent.change(second, { target: { value: "0" } });
    expect(total).toHaveValue(3);
    fireEvent.change(second, { target: { value: "" } });
    expect(total).toHaveValue(null);
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeDisabled();
    fireEvent.change(second, { target: { value: "0" } });
    expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled();
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(recordStockTake).toHaveBeenCalledWith(item.product_id, 3, "Conteo físico", expect.any(String), [
      { lot_id: "lot-0", counted_quantity: 3 }, { lot_id: "lot-1", counted_quantity: 0 },
    ]));
  });

  it.each([["-1", "4"], ["1.5", "1.5"], ["2147483648", "0"]])(
    "rejects invalid individual counts even when their sum could be valid: %s and %s",
    async (first, second) => {
      const dialog = await openModal(copy.inventoryView.stockTake);
      fireEvent.change(await within(dialog).findByLabelText("Lote A"), { target: { value: first } });
      fireEvent.change(within(dialog).getByLabelText("Lote B"), { target: { value: second } });
      fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
      expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeDisabled();
      fireEvent.submit(dialog.querySelector("form")!);
      expect(recordStockTake).not.toHaveBeenCalled();
      expect(within(dialog).getAllByRole("alert").length).toBeGreaterThan(0);
    },
  );

  it("blocks a count when the lot list cannot be loaded", async () => {
    vi.mocked(listLots).mockRejectedValue(new Error("offline"));
    const dialog = await openModal(copy.inventoryView.stockTake);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/No pudimos cargar los lotes/);
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).not.toHaveBeenCalled();
  });

  it("keeps the count blank and blocked while lots are loading", async () => {
    vi.mocked(listLots).mockReturnValue(new Promise(() => {}));
    const dialog = await openModal(copy.inventoryView.stockTake);
    expect(within(dialog).getByRole("status")).toHaveTextContent(/Cargando lotes/);
    expect(within(dialog).getByLabelText(copy.inventoryModal.countedQuantity)).toHaveValue(null);
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).not.toHaveBeenCalled();
  });

  it("locks every lot field during the write and reuses the same key after a failed response", async () => {
    let rejectWrite!: (error: Error) => void;
    vi.mocked(recordStockTake).mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject; }));
    const dialog = await openModal(copy.inventoryView.stockTake);
    const first = await within(dialog).findByLabelText("Lote A");
    const second = within(dialog).getByLabelText("Lote B");
    fireEvent.change(first, { target: { value: "3" } });
    fireEvent.change(second, { target: { value: "0" } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: "Conteo físico" } });
    fireEvent.submit(dialog.querySelector("form")!);
    const firstKey = vi.mocked(recordStockTake).mock.calls[0][3];
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();
    fireEvent.submit(dialog.querySelector("form")!);
    expect(recordStockTake).toHaveBeenCalledTimes(1);
    await act(async () => { rejectWrite(new Error("connection failed")); });
    expect(first).toHaveValue(3);
    expect(second).toHaveValue(0);
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(recordStockTake).toHaveBeenCalledTimes(2));
    expect(vi.mocked(recordStockTake).mock.calls[1][3]).toBe(firstKey);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("inventory stock visibility", () => {
  it("preserves heading order with and without inventory warnings", async () => {
    vi.mocked(listLowStock).mockResolvedValue([item]);
    const view = renderView();
    await screen.findByRole("heading", { name: item.product_name });
    expect(screen.getByRole("heading", { name: copy.inventoryView.attentionTitle, level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: copy.inventoryView.stockSectionTitle, level: 2 })).toBeInTheDocument();
    expect((await axe(view.container, { runOnly: ["heading-order"] })).violations).toEqual([]);
    view.unmount();
    vi.mocked(listLowStock).mockResolvedValue([]);
    const withoutWarnings = renderView();
    await screen.findByRole("heading", { name: item.product_name });
    expect((await axe(withoutWarnings.container, { runOnly: ["heading-order"] })).violations).toEqual([]);
  });

  it.each([
    ["purchase", "Compra", 2],
    ["transfer_in", "Traspaso de entrada", 2],
    ["transfer_out", "Traspaso de salida", -2],
  ])("identifies the source of a %s movement in inventory history", async (movementType, label, delta) => {
    vi.mocked(listMovements).mockResolvedValue({
      items: [{ id: "movement-1", movement_type: movementType, quantity_delta: delta,
        stock_on_hand_after: 10 + delta, reason: "Recepción o traspaso registrado",
        created_by_user_id: "user-1", created_at: "2026-10-10T16:00:00Z" }],
      total: 1, limit: 20, offset: 0,
    });
    renderView();
    await screen.findByRole("heading", { name: item.product_name });
    fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.viewHistory }));
    const history = await screen.findByRole("region", { name: `Movimientos de ${item.product_name}` });
    expect(within(history).getByText(label)).toBeInTheDocument();
    expect(within(history).queryByText("Movimiento", { exact: true })).not.toBeInTheDocument();
    expect(listMovements).toHaveBeenCalledWith(item.product_id, 20, 0);
  });

  it("includes depleted products without thresholds in low stock and excludes them from healthy stock", async () => {
    vi.mocked(listStock).mockResolvedValue([item, { ...item, product_id: "product-2", product_name: "Agua", stock_on_hand: 0, low_stock_threshold: null }]);
    renderView();
    await screen.findByRole("heading", { name: "Agua" });
    expect(screen.getByRole("img", { name: `Salud del inventario: En existencia 1, ${copy.inventoryView.lowStock} 0, Agotados 1` })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(copy.inventoryView.filterStock), { target: { value: "healthy" } });
    expect(screen.queryByRole("heading", { name: "Agua" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: item.product_name })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(copy.inventoryView.filterStock), { target: { value: "low" } });
    expect(screen.getByRole("heading", { name: "Agua" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: item.product_name })).not.toBeInTheDocument();
  });

  it("shows homonymous products separately while deduplicating low-stock and velocity alerts for the same product", async () => {
    const first = { ...item, stock_on_hand: 1, is_low_stock: true };
    const second = { ...first, product_id: "product-2", sku: "CAF-2" };
    vi.mocked(listStock).mockResolvedValue([first, second]);
    vi.mocked(listLowStock).mockResolvedValue([first, second]);
    vi.mocked(listVelocity).mockResolvedValue([{ product_id: first.product_id, product_name: first.product_name, stock_on_hand: 1, units_per_day_7d: "2", days_until_out: "0.5" }]);
    renderView();
    await screen.findAllByRole("heading", { name: item.product_name });
    expect(screen.getAllByRole("button", { name: `${copy.inventoryModal.adjustmentTitle}: ${item.product_name}` })).toHaveLength(2);
  });
});

describe("inventory ambiguous-response retries", () => {
  function submitAdjustment(reason = "Compra", amount = "3") {
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: amount } });
    fireEvent.change(within(dialog).getByLabelText(copy.inventoryModal.reason), { target: { value: reason } });
    fireEvent.submit(dialog.querySelector("form")!);
  }

  it("replays a processed adjustment after closing/reopening instead of applying stock twice, then rotates after success", async () => {
    const processed = new Map<string, number>();
    vi.mocked(adjustStock).mockImplementation(async (productId, delta, reason, _code, key) => {
      if (!processed.has(key!)) {
        processed.set(key!, delta);
        if (processed.size === 1) throw new TypeError("Response lost after commit");
      }
      return { id: "movement-1", product_id: productId, movement_type: "adjustment", quantity_delta: delta, stock_on_hand: 13, reason };
    });
    const dialog = await openModal();
    submitAdjustment();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled());
    expect(processed.size).toBe(1);
    fireEvent.click(within(dialog).getByRole("button", { name: copy.inventoryModal.cancel }));
    fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.adjust }));
    submitAdjustment();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(processed.size).toBe(1);
    expect(vi.mocked(adjustStock).mock.calls[0][4]).toBe(vi.mocked(adjustStock).mock.calls[1][4]);

    await screen.findByRole("button", { name: copy.inventoryView.adjust });
    fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.adjust }));
    submitAdjustment();
    await waitFor(() => expect(adjustStock).toHaveBeenCalledTimes(3));
    expect(processed.size).toBe(2);
    expect(vi.mocked(adjustStock).mock.calls[2][4]).not.toBe(vi.mocked(adjustStock).mock.calls[1][4]);
  });

  it("creates a new key when the retry payload changes", async () => {
    vi.mocked(adjustStock).mockRejectedValue(new TypeError("Response lost"));
    const dialog = await openModal();
    submitAdjustment();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled());
    submitAdjustment("Otra compra", "4");
    await waitFor(() => expect(adjustStock).toHaveBeenCalledTimes(2));
    expect(vi.mocked(adjustStock).mock.calls[0][4]).not.toBe(vi.mocked(adjustStock).mock.calls[1][4]);
  });

  it.each(["tenantId", "userId"])("clears retry state when %s changes", async (change) => {
    vi.mocked(adjustStock).mockRejectedValue(new TypeError("Response lost"));
    const { rerender } = renderView();
    await screen.findByRole("button", { name: copy.inventoryView.adjust });
    fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.adjust }));
    submitAdjustment();
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("button", { name: copy.inventoryModal.submit })).toBeEnabled());
    if (change === "tenantId") authIdentity.tenantId = "tenant-2";
    else authIdentity.user.id = "user-2";
    rerender(<MemoryRouter><ToastProvider><InventoryView /></ToastProvider></MemoryRouter>);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // A different identity must load its own stock before another write.
    expect(screen.queryByRole("button", { name: copy.inventoryView.adjust })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: copy.inventoryView.adjust }));
    submitAdjustment();
    await waitFor(() => expect(adjustStock).toHaveBeenCalledTimes(2));
    expect(vi.mocked(adjustStock).mock.calls[0][4]).not.toBe(vi.mocked(adjustStock).mock.calls[1][4]);
  });
});

it("shows authoritative stock while alerts and rotation are still pending", async () => {
  vi.mocked(listLowStock).mockReturnValue(new Promise(() => {}));
  vi.mocked(listVelocity).mockReturnValue(new Promise(() => {}));
  renderView();
  expect(await screen.findByRole("button", { name: copy.inventoryView.adjust })).toBeEnabled();
  expect(screen.getByRole("status", { name: "Cargando alertas de inventario" })).toBeVisible();
  expect(screen.getByText(item.product_name)).toBeVisible();
});

it.each([4, 10])("distinguishes physical stock from available units with %s reserved", async reservedQuantity => {
  const available = 10 - reservedQuantity;
  const reserved = { ...item, stock_on_hand: 10, reserved_quantity: reservedQuantity, available_quantity: available, low_stock_threshold: 8, is_low_stock: true };
  vi.mocked(listStock).mockResolvedValue([reserved]);
  vi.mocked(listLowStock).mockResolvedValue([reserved]);
  renderView();
  expect(await screen.findByText(`${available} disponibles · ${reservedQuantity} reservados`)).toBeVisible();
  expect(screen.getByText(available === 0 ? "Todas las unidades están reservadas para pedidos." : copy.inventoryView.lowStockDetail(available, 8))).toBeVisible();
  expect(screen.queryByText(copy.inventoryView.lowStockDetail(10, 8))).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: copy.inventoryView.adjust }));
  fireEvent.change(screen.getByLabelText(copy.inventoryModal.quantityDelta), { target: { value: "1" } });
  expect(screen.getByText(copy.inventoryModal.resultingStock(10, 11))).toBeVisible();
});


it("loads core stock and minimum alerts without requesting or awaiting premium velocity", async () => {
  authIdentity.commercialAccess = { allowed: true, reason: "active", valid_until: null, plan_code: "esencial", features: ["inventory"] };
  vi.mocked(listVelocity).mockReturnValue(new Promise(() => {}));
  render(<MemoryRouter><ToastProvider><InventoryView /></ToastProvider></MemoryRouter>);
  await screen.findByText(item.product_name);
  await waitFor(() => expect(listLowStock).toHaveBeenCalled());
  expect(listVelocity).not.toHaveBeenCalled();
  expect(screen.queryByText(/No pudimos consultar la rotación/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Cargando alertas de inventario")).not.toBeInTheDocument();
});

it("draws available stock against the minimum and real days of coverage", async () => {
  const low = { ...item, stock_on_hand: 3, available_quantity: 3, low_stock_threshold: 5, is_low_stock: true };
  vi.mocked(listStock).mockResolvedValue([low]);
  vi.mocked(listVelocity).mockResolvedValue([{ product_id: low.product_id, product_name: low.product_name, stock_on_hand: 3, units_per_day_7d: "1.5", days_until_out: "2.0" }]);
  renderView();
  const meter = await screen.findByRole("meter", { name: "Disponible de Café: 3 disponibles · mínimo 5" });
  expect(meter).toHaveAttribute("aria-valuenow", "3");
  expect(meter.firstElementChild).toHaveClass("bg-warning");
  expect(await screen.findByText("2 días de cobertura")).toBeVisible();
  expect(screen.getAllByText("Sin fotografía").length).toBeGreaterThan(0);
});

it("omits coverage without rotation data and marks depleted stock in danger", async () => {
  const out = { ...item, stock_on_hand: 0, available_quantity: 0, low_stock_threshold: null, is_low_stock: true };
  vi.mocked(listStock).mockResolvedValue([out]);
  renderView();
  const meter = await screen.findByRole("meter", { name: "Disponible de Café: 0 disponibles" });
  expect(meter.firstElementChild).toHaveClass("bg-kova-danger");
  expect(screen.queryByText(/de cobertura/)).not.toBeInTheDocument();
});
