import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const allowed = vi.hoisted(() => ({ billing: true }));
vi.mock("@/auth/permissions", () => ({
  BILLING_VIEW_PERMISSION: "billing.view",
  usePermission: () => allowed.billing,
}));

import { PlanFeatureNotice } from "./PlanFeatureNotice";

afterEach(() => { allowed.billing = true; });

it("sends the owner to support to change plans today instead of a page without an upgrade", () => {
  render(<PlanFeatureNotice />);
  expect(screen.getByText(/necesitas el Plan Gestión/)).toBeVisible();
  const link = screen.getByRole("link", { name: "Escríbenos y lo cambiamos hoy" });
  expect(link.getAttribute("href")).toMatch(/^mailto:soporte@kovasuite\.com\?subject=/);
  expect(decodeURIComponent(link.getAttribute("href")!)).toContain("Plan Gestión");
  expect(screen.queryByRole("link", { name: /Consultar mi suscripción/ })).not.toBeInTheDocument();
});

it("keeps the module-specific message and tells other roles who can ask for the change", () => {
  allowed.billing = false;
  render(<PlanFeatureNotice>Para agregar nuevos gastos necesitas Gestión.</PlanFeatureNotice>);
  expect(screen.getByText("Para agregar nuevos gastos necesitas Gestión.")).toBeVisible();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.getByText(/propietario del negocio puede solicitar el cambio/)).toBeVisible();
});
