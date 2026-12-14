import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { makeStory } from "@/reports/__fixtures__/story";
import { controlRoutes, type DashboardControl } from "./controlTypes";
import { makeControl, northId, principalId } from "./__fixtures__/control";
import type { DashboardOverview } from "./api";
import { summaryFromStory } from "./storyAdapters";

const auth = vi.hoisted(() => ({ state: { status: "authenticated", tenantId: "11111111-1111-4111-8111-111111111111", tenantName: "Negocio de control", sessionMode: "online", user: { id: "user-control", role: "owner" } } }));
vi.mock("@/auth/useAuth", () => ({ useAuth: () => auth }));
vi.mock("./api", () => ({ getDashboardOverview: vi.fn() }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/components/brand/RealTime", () => ({ CountUp: ({ value }: { value: number }) => <span data-testid="net-sales">{value}</span> }));
vi.mock("@/offline/useSyncQueue", () => ({ useIsOnline: () => true, useSyncQueue: () => ({ ready: true, pendingCount: 2, failedEntries: [], quarantinedCount: 0 }) }));
import DashboardView from "./DashboardView";
import { getDashboardOverview } from "./api";

const destinations = [
  { to: "/register", label: "Caja" },
  ...Object.entries(controlRoutes).map(([key, to]) => ({ to, label: key === "inventory" ? "Inventario" : key })),
];
function overview(control = makeControl()): DashboardOverview {
  const story = makeStory();
  // `as_of` pins the business clock so the hourly line never depends on when the suite runs.
  return { story, hourly: [{ hour: 12, net_sales: "10000.00", order_count: 100 }], previous_summary: summaryFromStory(story), timezone: "America/Mexico_City",
    as_of: "2026-07-07T18:30:00-06:00",
    active_catalog_count: 20, tracked_inventory_count: 10, low_stock_items: [], active_employee_count: 2,
    closed_shift_count: 4, billing: null, onboarding: { tenant_id: principalId, completed_count: 0, total_count: 0, steps: [] }, control_center: control };
}
function host() {
  return render(<MemoryRouter initialEntries={["/dashboard"]}><Routes>
    <Route element={<Outlet context={{ destinations }} />}><Route path="/dashboard" element={<DashboardView />} /></Route>
    <Route path="/inventory" element={<p>Inventario abierto</p>} />
  </Routes></MemoryRouter>);
}
beforeEach(() => {
  vi.clearAllMocks(); sessionStorage.clear(); localStorage.clear();
  auth.state.tenantId = principalId;
  vi.mocked(getDashboardOverview).mockResolvedValue(overview());
});

describe("dashboard supervision", () => {
  it("loads the overview before area cards and replaces placeholders with the confirmed report", async () => {
    let resolve!: (value: DashboardOverview) => void;
    vi.mocked(getDashboardOverview).mockImplementation(() => new Promise(done => { resolve = done; }));
    const { container } = host();
    const loading = screen.getByRole("status", { name: "Cargando centro de control" });
    const areas = screen.getByRole("region", { name: "Tu operación, de un vistazo" });
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(loading.compareDocumentPosition(areas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const title of ["Ritmo de ventas", "Necesita tu atención", "Resultados por sucursal", "Productos más vendidos", "Horas con más venta", "Cómo te pagaron"]) {
      expect(within(loading).getByText(title)).toBeInTheDocument();
    }
    expect(screen.queryByRole("navigation", { name: "Acciones rápidas" })).not.toBeInTheDocument();
    expect(screen.queryByText("Consulta tus existencias")).not.toBeInTheDocument();
    expect(screen.queryByText("Sin señales prioritarias.")).not.toBeInTheDocument();
    expect((await axe(container, { runOnly: ["heading-order", "aria-valid-attr-value"] })).violations).toEqual([]);
    await act(async () => resolve(overview()));
    expect(screen.queryByRole("status", { name: "Cargando centro de control" })).not.toBeInTheDocument();
    expect(areas).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("img", { name: "Gráfica de ventas netas por hora" }).compareDocumentPosition(areas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const products = screen.getByRole("article", { name: "Productos y operación" });
    for (const label of ["Stock bajo", "Sin existencias disponibles"]) {
      const metric = within(products).getByText(label).closest("div")!;
      expect(metric.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
  });

  it("hides the previous branch's figures and keeps its scope control while refreshing", async () => {
    host();
    const selector = await screen.findByLabelText("Consultar");
    vi.mocked(getDashboardOverview).mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Actualizar centro de control" }));
    expect(screen.getByRole("status", { name: "Cargando centro de control" })).toBeVisible();
    expect(selector).toBeDisabled();
    expect(screen.queryByLabelText("Ventas netas del periodo")).not.toBeInTheDocument();
    expect(screen.queryByText("Stock bajo", { exact: true })).not.toBeInTheDocument();
  });

  it("leads with a chart before operational lists and exposes exact values by keyboard", async () => {
    host();
    const chart = await screen.findByRole("img", { name: "Gráfica de ventas netas por hora" });
    const areas = screen.getByRole("region", { name: "Tu operación, de un vistazo" });
    expect(chart.compareDocumentPosition(areas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const products = screen.getByRole("article", { name: "Productos y operación" });
    expect(within(products).getByText("Compras con recepción parcial")).not.toBeVisible();
    fireEvent.click(within(products).getByText("Ver detalle y herramientas"));
    expect(within(products).getByText("Compras con recepción parcial")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Consultar hora"), { target: { value: "12" } });
    expect(screen.getByText("12:00", { exact: true })).toBeVisible();
    expect(screen.getByRole("img", { name: "Distribución de cobros brutos por método de pago" })).toBeVisible();
  });

  it("defaults to all branches, shows attributed alerts, operational metrics and partial cost data", async () => {
    const { container } = host();
    expect(await screen.findByLabelText("Consultar")).toHaveValue("all");
    expect(getDashboardOverview).toHaveBeenCalledExactlyOnceWith("day", "all");
    expect(screen.getByRole("heading", { name: "Resultados por sucursal" })).toBeVisible();
    fireEvent.click(within(screen.getByRole("article", { name: "Clientes y atención" })).getByText("Ver detalle y herramientas"));
    expect(screen.getByText("Citas programadas para hoy")).toBeVisible();
    expect(screen.getByText("Sin datos suficientes")).toBeVisible();
    const business = screen.getByRole("article", { name: "Configuración" });
    expect(within(business).getByText("Sin conexión", { exact: true })).toBeVisible();
    expect(screen.getByText(/2 por sincronizar/)).toBeVisible();
    expect(screen.queryByText("Lectura del periodo", { exact: true })).not.toBeInTheDocument();
    expect((await axe(container, { runOnly: ["heading-order", "definition-list", "dlitem", "aria-valid-attr-value"] })).violations).toEqual([]);
  });

  it("filters supervision and retains its period without changing the operating branch preference", async () => {
    host();
    const selector = await screen.findByLabelText("Consultar");
    const key = `kova-branch:${principalId}:user-control`;
    sessionStorage.setItem(key, principalId);
    const selected = makeControl({ scope: { kind: "branch", branch_id: northId, label: "Norte", can_view_all: true }, branch_sales: makeControl().branch_sales.slice(1) });
    vi.mocked(getDashboardOverview).mockResolvedValue(overview(selected));
    fireEvent.change(selector, { target: { value: northId } });
    await waitFor(() => expect(getDashboardOverview).toHaveBeenLastCalledWith("day", northId));
    await waitFor(() => expect(selector).toHaveValue(northId));
    fireEvent.click(screen.getByRole("radio", { name: "7 días" }));
    await waitFor(() => expect(getDashboardOverview).toHaveBeenLastCalledWith("week", northId));
    expect(sessionStorage.getItem(key)).toBe(principalId);
  });

  it("requires explicit confirmation to open an alert from another operating branch and cancellation preserves it", async () => {
    host();
    const alert = await screen.findByRole("link", { name: /Pedidos con entrega vencida/ });
    fireEvent.click(alert);
    const dialog = screen.getByRole("dialog", { name: "Abrir Norte" });
    expect(within(dialog).getByText(/se vaciará el carrito/)).toBeVisible();
    expect(sessionStorage.getItem(`kova-branch:${principalId}:user-control`)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(sessionStorage.getItem(`kova-branch:${principalId}:user-control`)).toBeNull();
  });

  it("asks for a branch when opening an area from the consolidated view", async () => {
    host();
    const products = await screen.findByRole("article", { name: "Productos y operación" });
    fireEvent.click(within(products).getByText("Ver detalle y herramientas"));
    fireEvent.click(within(products).getByRole("link", { name: "Inventario" }));
    const dialog = screen.getByRole("dialog", { name: "¿Qué sucursal quieres abrir?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sucursal principal" }));
    expect(await screen.findByText("Inventario abierto")).toBeVisible();
  });

  it("shows unavailable sources without inventing cleared inventory or a healthy score", async () => {
    const control = makeControl();
    control.areas = control.areas.map(area => area.key === "products" ? { ...area, status: "unavailable", metrics: [] } : area);
    vi.mocked(getDashboardOverview).mockResolvedValue(overview(control));
    host();
    expect(await screen.findByRole("heading", { name: "Lectura parcial" })).toBeVisible();
    expect(screen.getByText(/Algunas áreas no pudieron actualizarse/)).toBeVisible();
    const products = screen.getByRole("article", { name: "Productos y operación" });
    expect(within(products).queryByText("Stock bajo", { exact: true })).not.toBeInTheDocument();
    for (const summary of screen.getAllByText("Caja e inventario actuales")) fireEvent.click(summary);
    // Unavailable sources read as "No disponible", never as empty data.
    expect(screen.getAllByText("No disponible", { exact: true })).toHaveLength(2);
    expect(screen.queryByText("Sin datos", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("Saludable", { exact: true })).not.toBeInTheDocument();
  });

  it("discards a late consolidated response after a newer branch query", async () => {
    let resolve!: (value: DashboardOverview) => void;
    host();
    const selector = await screen.findByLabelText("Consultar");
    vi.mocked(getDashboardOverview).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole("button", { name: "Actualizar centro de control" }));
    const newer: DashboardControl = makeControl({ scope: { kind: "branch", branch_id: northId, label: "Norte", can_view_all: true } });
    vi.mocked(getDashboardOverview).mockResolvedValue(overview(newer));
    fireEvent.change(selector, { target: { value: northId } });
    await waitFor(() => expect(selector).toHaveValue(northId));
    await act(async () => resolve(overview()));
    expect(selector).toHaveValue(northId);
  });
});

it("never promotes zero or negative hours as peak sales and wraps the last hour at midnight", async () => {
  const data = overview();
  data.hourly = [{ hour: 0, net_sales: "0.00", order_count: 0 }, { hour: 15, net_sales: "-12.50", order_count: 1 }, { hour: 23, net_sales: "45.00", order_count: 1 }];
  vi.mocked(getDashboardOverview).mockResolvedValue(data);
  host();
  const hours = within(await screen.findByRole("region", { name: "Horas con más venta" }));
  expect(hours.getByText("23:00–00:00")).toBeVisible();
  expect(hours.queryByText("00:00–01:00")).not.toBeInTheDocument();
  expect(hours.queryByText("15:00–16:00")).not.toBeInTheDocument();
});

it("uses an empty state rather than a ranking when all hourly net sales are zero", async () => {
  const data = overview(); data.hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, net_sales: "0.00", order_count: 0 }));
  vi.mocked(getDashboardOverview).mockResolvedValue(data); host();
  const hours = within(await screen.findByRole("region", { name: "Horas con más venta" }));
  expect(hours.getByText("Sin ventas registradas en este desglose.")).toBeVisible();
  expect(hours.queryByRole("list")).not.toBeInTheDocument();
});

it("compares a running day with yesterday up to the same hour and stops the line at the current hour", async () => {
  const data = overview();
  const full = { ...summaryFromStory(data.story!), start_date: "2026-07-06", end_date: "2026-07-06", net_sales: "20000.00", order_count: 200 };
  data.as_of = "2026-07-07T09:30:00-06:00";
  data.hourly = [{ hour: 8, net_sales: "600.00", order_count: 6 }, { hour: 9, net_sales: "400.00", order_count: 4 }];
  data.previous_summary = full;
  data.previous_comparable_summary = { ...full, net_sales: "800.00", order_count: 8 };
  data.previous_hourly = [{ hour: 8, net_sales: "800.00", order_count: 8 }, { hour: 14, net_sales: "19200.00", order_count: 192 }];
  vi.mocked(getDashboardOverview).mockResolvedValue(data);
  const { container } = host();
  expect(await screen.findByRole("img", { name: "Gráfica de ventas netas por hora, hoy hasta ahora contra ayer" })).toBeVisible();
  // The headline note compares with yesterday until 09:30, never with all of yesterday.
  expect(screen.getByText("$800.00 vs ayer a esta hora")).toBeVisible();
  expect(screen.queryByText(/\$20,000\.00 vs ayer/)).not.toBeInTheDocument();
  // Completed sales compare with the same cut: 100 against 8 is too large a
  // jump for a percentage, so the chip states the absolute difference.
  expect(within(screen.getByRole("region", { name: "Tu día" })).getByText("(+92)")).toBeVisible();
  const legend = screen.getByRole("list", { name: "Leyenda de la gráfica" });
  expect(within(legend).getByText("Hoy, hasta ahora")).toBeVisible();
  expect(within(legend).getByText("Ayer")).toBeVisible();
  // Hours that have not happened are neither drawn nor offered as $0.
  const options = within(screen.getByLabelText("Consultar hora")).getAllByRole("option").map(option => option.textContent);
  expect(options).toContain("09:00 · $400.00 · ayer $0.00");
  expect(options).toContain("08:00 · $600.00 · ayer $800.00");
  expect(options.some(option => option?.startsWith("10:00"))).toBe(false);
  const current = container.querySelector("polyline[data-series=current]")!.getAttribute("points")!.split(" ");
  expect(current).toHaveLength(10);
  const previous = container.querySelector("polyline[data-series=previous]")!.getAttribute("points")!.split(" ");
  expect(previous).toHaveLength(24);
});

it("keeps the full previous period when an older backend has no comparable cut", async () => {
  const data = overview();
  data.previous_summary = { ...summaryFromStory(data.story!), net_sales: "9000.00", order_count: 90 };
  vi.mocked(getDashboardOverview).mockResolvedValue(data);
  const { container } = host();
  expect(await screen.findByText("$9,000.00 vs ayer")).toBeVisible();
  expect(screen.queryByRole("list", { name: "Leyenda de la gráfica" })).not.toBeInTheDocument();
  expect(container.querySelector("polyline[data-series=previous]")).toBeNull();
});
