import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { IntegrationContents, IntegrationsPage } from "./IntegrationsPage";
import { createInvoiceRequest, getReadiness, listInvoiceRequests } from "./api";
import { getOrder, listOrders } from "@/orders/api";
// Keep request-creation tests isolated; CFDI provider lifecycle has its own suite.
vi.mock("./CfdiPanel", () => ({ CfdiPanel: () => null }));
const auth = vi.hoisted(() => ({ role: "owner" }));
vi.mock("@/auth/AuthContext", () => ({
  useAuthContext: () => ({
    state: { status: "authenticated", user: { role: auth.role } },
  }),
}));
vi.mock("@/orders/api", () => ({
  listOrders: vi.fn().mockResolvedValue({ items: [] }),
  getOrder: vi.fn(),
}));
vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  getReadiness: vi.fn(),
  listInvoiceRequests: vi.fn(),
  saveIssuer: vi.fn(),
  createInvoiceRequest: vi.fn(),
}));
describe("IntegrationsPage", () => {
  beforeEach(() => {
    vi.mocked(getReadiness).mockResolvedValue({
      cfdi_status: "not_connected",
      terminal_status: "not_connected",
      can_issue_cfdi: false,
      can_charge_terminal: false,
      issuer: null,
      validation_scope: "format_only",
    });
    vi.mocked(listInvoiceRequests).mockResolvedValue([]);
    vi.clearAllMocks();
    auth.role = "owner";
    vi.mocked(listOrders).mockResolvedValue({
      items: [],
      total: 0,
      limit: 100,
      offset: 0,
    });
    vi.mocked(createInvoiceRequest).mockReset();
  });
  it("explains that invoicing is not active and keeps requests private for viewers", async () => {
    render(<IntegrationContents />);
    await waitFor(() =>
      expect(
        screen.queryByText("Cargando datos fiscales…"),
      ).not.toBeInTheDocument(),
    );
    expect(listInvoiceRequests).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "La facturación aún no está activa en tu negocio" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Datos fiscales" })).toBeInTheDocument();
    expect(screen.queryByText(/Terminal bancaria/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Activa la facturación/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Sin conectar/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Guardar solicitud pendiente" }),
    ).not.toBeInTheDocument();
  });
  it("shows actual Live readiness to a manager without loading customer requests", async () => {
    auth.role = "manager";
    vi.mocked(getReadiness).mockResolvedValue({
      cfdi_status: "live_ready",
      terminal_status: "not_connected",
      can_issue_cfdi: true,
      can_charge_terminal: false,
      issuer: null,
      validation_scope: "format_only",
    });
    render(
      <MemoryRouter>
        <IntegrationsPage />
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole("heading", {
        name: "Facturación CFDI · Facturación real activa",
      }),
    ).toBeInTheDocument();
    expect(document.title).toBe("Solicitudes de factura · Kova");
    expect(listInvoiceRequests).not.toHaveBeenCalled();
    expect(listOrders).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Guardar conexión" }),
    ).not.toBeInTheDocument();
  });
  it("requires issuer preparation before a manager can submit a request", async () => {
    vi.mocked(getReadiness).mockResolvedValue({
      cfdi_status: "test_connected",
      terminal_status: "not_connected",
      can_issue_cfdi: false,
      can_charge_terminal: false,
      issuer: null,
      validation_scope: "format_only",
    });
    render(<IntegrationContents canManage />);
    const button = await screen.findByRole("button", {
      name: "Guardar solicitud pendiente",
    });
    expect(button).toBeDisabled();
    expect(screen.getByText(/No se consulta ni valida/)).toBeInTheDocument();
    expect(listInvoiceRequests).toHaveBeenCalledOnce();
  });
});

const identity = {
  rfc: "EKU9003173C9",
  legal_name: "Mi negocio",
  postal_code: "06000",
  tax_regime: "601",
};
const sale = {
  id: "00112233-4455-6677-8899-aabbccddeeff",
  created_at: "2026-10-05T18:30:00Z",
  status: "completed",
  total_amount: "100.00",
  subtotal_amount: "100.00",
};
async function prepareRequest() {
  vi.mocked(getReadiness).mockResolvedValue({
    cfdi_status: "test_connected",
    terminal_status: "not_connected",
    can_issue_cfdi: false,
    can_charge_terminal: false,
    issuer: identity,
    validation_scope: "format_only",
  });
  vi.mocked(listOrders).mockResolvedValue({
    items: [sale],
    total: 1,
    limit: 100,
    offset: 0,
  });
  render(
    <MemoryRouter>
      <IntegrationsPage />
    </MemoryRouter>,
  );
  const selector = await screen.findByRole("combobox", {
    name: "Venta completada",
  });
  expect(
    screen.getByRole("option", { name: /100.00/ }),
  ).toHaveTextContent("$100.00");
  expect(screen.getByRole("option", { name: /100.00/ })).not.toHaveTextContent("00112233");
  expect(screen.queryByLabelText(/ID de la venta/)).not.toBeInTheDocument();
  fireEvent.change(selector, { target: { value: sale.id } });
  const section = screen
    .getByRole("heading", { name: "Registrar solicitud de factura" })
    .closest("section")!;
  const fields = within(section);
  for (const [label, value] of [
    ["RFC", identity.rfc],
    ["Nombre o razón social", "Cliente real"],
    ["Código postal fiscal", "06000"],
    ["Clave de régimen fiscal", "601"],
    ["Clave de uso CFDI", "G03"],
    ["Correo del cliente", "cliente@example.com"],
  ]) {
    fireEvent.change(fields.getByLabelText(label), { target: { value } });
  }
  return {
    selector,
    button: fields.getByRole("button", { name: "Guardar solicitud pendiente" }),
  };
}

describe("invoice request user flow", () => {
  it("denies unauthorized roles before reading any fiscal data", () => {
    vi.clearAllMocks();
    auth.role = "cashier";
    render(
      <MemoryRouter>
        <IntegrationsPage />
      </MemoryRouter>,
    );
    expect(screen.getByText(/No tienes permiso/)).toBeInTheDocument();
    expect(getReadiness).not.toHaveBeenCalled();
    expect(listInvoiceRequests).not.toHaveBeenCalled();
    auth.role = "owner";
  });
  it("retries uncertain network outcome with the same operation and shows the confirmed pending request", async () => {
    vi.clearAllMocks();
    auth.role = "owner";
    vi.mocked(listInvoiceRequests).mockResolvedValue([]);
    vi.mocked(createInvoiceRequest)
      .mockRejectedValueOnce(new Error("No se pudo conectar"))
      .mockResolvedValueOnce({
        id: "request-1",
        order_id: sale.id,
        recipient_snapshot: {
          ...identity,
          legal_name: "Cliente real",
          cfdi_use: "G03",
          email: "cliente@example.com",
        },
        total_amount: "100.00",
        status: "pending_provider",
        fiscal_status: "not_issued",
        created_at: sale.created_at,
      });
    const { selector, button } = await prepareRequest();
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo conectar",
    );
    fireEvent.click(button);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "La factura no se ha emitido",
    );
    const calls = vi.mocked(createInvoiceRequest).mock.calls;
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0][0]).toBe(sale.id);
    expect(selector).toHaveValue("");
    expect(screen.getByText("Cliente real")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver venta" })).toHaveAttribute("href", `/orders/${sale.id}`);
    expect(screen.queryByText(/Folio 00112233/)).not.toBeInTheDocument();
    expect(listInvoiceRequests).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

it.each(["Unexpected token '<', invalid JSON", "Failed to fetch: backend postgres connection failed"])("keeps technical fiscal read errors out of the screen: %s", async diagnostic => {
  vi.mocked(getReadiness).mockRejectedValueOnce(new Error(diagnostic));
  render(<IntegrationContents />);
  expect(await screen.findByRole("alert")).toHaveTextContent("No pudimos consultar los datos fiscales. Intenta de nuevo.");
  expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
});

describe("invoice preparation from an existing ticket", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = "owner";
    vi.mocked(getReadiness).mockResolvedValue({
      cfdi_status: "test_connected",
      terminal_status: "not_connected",
      can_issue_cfdi: false,
      can_charge_terminal: false,
      issuer: identity,
      validation_scope: "format_only",
    });
    vi.mocked(listInvoiceRequests).mockResolvedValue([]);
    vi.mocked(listOrders).mockResolvedValue({
      items: [sale],
      total: 1,
      limit: 100,
      offset: 0,
    });
    vi.mocked(getOrder).mockReset();
  });
  function openTicket(id = sale.id) {
    render(
      <MemoryRouter initialEntries={[`/settings/integrations?order_id=${id}`]}>
        <IntegrationsPage />
      </MemoryRouter>,
    );
  }
  it("prefills the linked recent sale and waits for owner review without creating a request", async () => {
    openTicket();
    expect(
      await screen.findByRole("combobox", { name: "Venta completada" }),
    ).toHaveValue(sale.id);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Revisa los datos del receptor",
    );
    expect(createInvoiceRequest).not.toHaveBeenCalled();
    expect(getOrder).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText("RFC")[1]).toHaveValue("");
  });
  it("loads an older ticket only when it is missing from recent sales", async () => {
    const oldId = "11223344-5566-7788-9900-aabbccddeeff";
    vi.mocked(getOrder).mockResolvedValue({
      id: oldId,
      tenant_id: "tenant-1",
      status: "completed",
      total_amount: "85.00",
      subtotal_amount: "85.00",
      items: [],
      payments: [],
    });
    openTicket(oldId);
    expect(
      await screen.findByRole("combobox", { name: "Venta completada" }),
    ).toHaveValue(oldId);
    expect(
      screen.getByRole("option", { name: /Venta del ticket.*85.00/ }),
    ).toBeInTheDocument();
    expect(getOrder).toHaveBeenCalledOnce();
    expect(getOrder).toHaveBeenCalledWith(oldId);
    expect(createInvoiceRequest).not.toHaveBeenCalled();
  });
  it("points to an existing request without creating another or reloading the ticket", async () => {
    vi.mocked(listInvoiceRequests).mockResolvedValue([
      {
        id: "request-1",
        order_id: sale.id,
        total_amount: sale.total_amount,
        recipient_snapshot: {
          ...identity,
          cfdi_use: "G03",
          email: "client@example.com",
        },
        status: "pending_provider",
        fiscal_status: "not_issued",
        created_at: sale.created_at,
      },
    ]);
    openTicket();
    expect(await screen.findByText(/Esta venta ya tiene una solicitud registrada/)).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Venta completada" }),
    ).toHaveValue("");
    expect(getOrder).not.toHaveBeenCalled();
    expect(createInvoiceRequest).not.toHaveBeenCalled();
  });
  it("ignores owner-only ticket prefill for a manager without reading sale or recipient data", async () => {
    auth.role = "manager";
    openTicket();
    await screen.findByText("Mi negocio · EKU9003173C9");
    expect(
      screen.queryByRole("combobox", { name: "Venta completada" }),
    ).not.toBeInTheDocument();
    expect(listOrders).not.toHaveBeenCalled();
    expect(getOrder).not.toHaveBeenCalled();
    expect(listInvoiceRequests).not.toHaveBeenCalled();
    expect(createInvoiceRequest).not.toHaveBeenCalled();
  });
  it("rejects an older voided ticket instead of selecting another sale", async () => {
    const oldId = "11223344-5566-7788-9900-aabbccddeeff";
    vi.mocked(getOrder).mockResolvedValue({
      id: oldId,
      tenant_id: "tenant-1",
      status: "voided",
      total_amount: "85.00",
      subtotal_amount: "85.00",
      items: [],
      payments: [],
    });
    openTicket(oldId);
    expect(await screen.findByText(/Esta venta no está completada/)).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Venta completada" }),
    ).toHaveValue("");
    expect(createInvoiceRequest).not.toHaveBeenCalled();
  });
});

describe("business without a fiscal connection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = "owner";
    vi.mocked(getReadiness).mockResolvedValue({
      cfdi_status: "not_connected",
      terminal_status: "not_connected",
      can_issue_cfdi: false,
      can_charge_terminal: false,
      issuer: identity,
      validation_scope: "format_only",
    });
    vi.mocked(listInvoiceRequests).mockResolvedValue([]);
  });
  it("keeps fiscal data editable without offering a request form that cannot issue", async () => {
    render(
      <MemoryRouter initialEntries={[`/settings/integrations?order_id=${sale.id}`]}>
        <IntegrationsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "La facturación aún no está activa en tu negocio" })).toBeVisible();
    expect(document.title).toBe("Datos fiscales · Kova");
    expect(screen.getByRole("button", { name: "Guardar datos del negocio" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("primero hay que activar la facturación");
    expect(screen.getByRole("link", { name: "escríbenos a soporte" })).toHaveAttribute("href", expect.stringMatching(/^mailto:/));
    expect(screen.queryByRole("heading", { name: "Registrar solicitud de factura" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Solicitudes recientes" })).toBeNull();
    expect(listOrders).not.toHaveBeenCalled();
    expect(getOrder).not.toHaveBeenCalled();
  });
  it("still shows requests saved before invoicing was hidden", async () => {
    vi.mocked(listInvoiceRequests).mockResolvedValue([{
      id: "request-1", order_id: sale.id, total_amount: sale.total_amount,
      recipient_snapshot: { ...identity, legal_name: "Cliente anterior", cfdi_use: "G03", email: "cliente@example.com" },
      status: "pending_provider", fiscal_status: "not_issued", created_at: sale.created_at,
    }]);
    render(<MemoryRouter><IntegrationContents canManage /></MemoryRouter>);
    expect(await screen.findByText("Cliente anterior")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Registrar solicitud de factura" })).toBeNull();
  });
});
