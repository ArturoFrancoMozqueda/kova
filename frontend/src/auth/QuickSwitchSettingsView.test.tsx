import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  state: { status: "authenticated", user: { role: "cashier" }, authMethod: "password", quickSwitchDevice: null } as Record<string, unknown>,
  getMyPin: vi.fn(), setMyPin: vi.fn(), listDevices: vi.fn(), enable: vi.fn(),
}));
vi.mock("./useAuth", () => ({ useAuth: () => ({ state: api.state, refresh: vi.fn() }) }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("./quickSwitch", async () => {
  const actual = await vi.importActual<typeof import("./quickSwitch")>("./quickSwitch");
  return {
    ...actual,
    getMyPin: () => api.getMyPin(), setMyPin: (...args: unknown[]) => api.setMyPin(...args),
    listDevices: () => api.listDevices(), enableThisDevice: (...args: unknown[]) => api.enable(...args),
  };
});
import QuickSwitchSettingsView from "./QuickSwitchSettingsView";

const renderView = () => render(<MemoryRouter><QuickSwitchSettingsView /></MemoryRouter>);

beforeEach(() => {
  api.state = { status: "authenticated", user: { role: "cashier" }, authMethod: "password", quickSwitchDevice: null };
  api.getMyPin.mockReset().mockResolvedValue({ has_pin: false, display_name: null });
  api.setMyPin.mockReset().mockResolvedValue({ has_pin: true, display_name: "Ana" });
  api.listDevices.mockReset().mockResolvedValue([]);
  api.enable.mockReset().mockResolvedValue({ id: "d1", name: "Caja mostrador", created_at: "", last_used_at: null });
});

it("lets a cashier create their own PIN, refusing obvious or mismatched ones", async () => {
  renderView();
  await screen.findByText(/Crea tu PIN/);
  expect(screen.queryByText("Dispositivos de mostrador")).toBeNull();
  fireEvent.change(screen.getByLabelText("Nombre en el mostrador"), { target: { value: "Ana" } });
  fireEvent.change(screen.getByLabelText("PIN (4 a 6 números)"), { target: { value: "1234" } });
  expect(screen.getByText(/menos obvio/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("PIN (4 a 6 números)"), { target: { value: "2580" } });
  fireEvent.change(screen.getByLabelText("Repite el PIN"), { target: { value: "2581" } });
  expect(screen.getByText("Los dos PIN no coinciden.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Crear PIN" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Repite el PIN"), { target: { value: "2580" } });
  fireEvent.click(screen.getByRole("button", { name: "Crear PIN" }));
  await waitFor(() => expect(api.setMyPin).toHaveBeenCalledWith("2580", "Ana"));
  expect(await screen.findByText("Tu PIN quedó guardado.")).toBeVisible();
});

it("lets an owner enable this device and asks for the password in a PIN session", async () => {
  api.state = { ...api.state, user: { role: "owner" } };
  const view = renderView();
  fireEvent.click(await screen.findByRole("button", { name: "Activar en este dispositivo" }));
  await waitFor(() => expect(api.enable).toHaveBeenCalledWith("Caja mostrador"));
  view.unmount();

  api.state = { ...api.state, authMethod: "pin" };
  renderView();
  expect(screen.getByText(/Entraste con PIN/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Crear PIN" })).toBeNull();
});
