import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { SwitchPeople } from "./quickSwitch";

const api = vi.hoisted(() => ({ login: vi.fn(), refresh: vi.fn(), people: vi.fn() }));
vi.mock("./useAuth", () => ({ useAuth: () => ({ refresh: api.refresh }) }));
vi.mock("./quickSwitch", async () => {
  const actual = await vi.importActual<typeof import("./quickSwitch")>("./quickSwitch");
  return { ...actual, pinLogin: (...args: unknown[]) => api.login(...args), getSwitchPeople: () => api.people() };
});
vi.mock("./AuthView", () => ({ default: () => <p>Formulario de contraseña</p> }));
import { QuickSwitchError } from "./quickSwitch";
import { QuickSwitchView } from "./QuickSwitchView";
import LoginEntry from "./LoginEntry";

const device: SwitchPeople = {
  tenant_name: "Café del Patio", device_name: "Caja mostrador",
  people: [
    { membership_id: "m-ana", display_name: "Ana", role: "cashier", locked: false },
    { membership_id: "m-lupita", display_name: "Lupita", role: "owner", locked: true },
  ],
};

const renderSwitch = () => render(
  <MemoryRouter initialEntries={["/login"]}>
    <Routes>
      <Route path="/login" element={<QuickSwitchView device={device} />} />
      <Route path="/register" element={<p>Caja abierta</p>} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.refresh.mockResolvedValue({ status: "authenticated", user: { role: "cashier" } });
});

it("lists who can sell and enters with the chosen person's PIN", async () => {
  api.login.mockRejectedValueOnce(new QuickSwitchError("El PIN no es correcto.", 401)).mockResolvedValueOnce(undefined);
  renderSwitch();
  expect(screen.getByRole("heading", { name: "¿Quién vende?" })).toBeVisible();
  expect(screen.getByText("Bloqueado unos minutos")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Ana/ }));
  for (const digit of ["2", "5", "8", "1"]) fireEvent.click(screen.getByRole("button", { name: digit }));
  fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
  expect(await screen.findByText("El PIN no es correcto.")).toBeVisible();
  expect(api.login).toHaveBeenLastCalledWith("m-ana", "2581");

  for (const digit of ["2", "5", "8", "0"]) fireEvent.keyDown(window, { key: digit });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(await screen.findByText("Caja abierta")).toBeVisible();
  expect(api.login).toHaveBeenLastCalledWith("m-ana", "2580");
});

it("starts sign-in with ¿Quién vende? only on an enabled device", async () => {
  api.people.mockResolvedValue(device);
  const view = render(<MemoryRouter initialEntries={["/login"]}><LoginEntry /></MemoryRouter>);
  expect(await screen.findByRole("heading", { name: "¿Quién vende?" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Entrar con correo y contraseña" })).toHaveAttribute("href", "/login?correo=1");
  view.unmount();

  api.people.mockRejectedValue(new QuickSwitchError("", 401));
  render(<MemoryRouter initialEntries={["/login"]}><LoginEntry /></MemoryRouter>);
  expect(await screen.findByText("Formulario de contraseña")).toBeVisible();
  await waitFor(() => expect(api.people).toHaveBeenCalledTimes(2));
});
