import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ReconciliationStrip } from "./ReconciliationStrip";
import type { Shift } from "./types";

const shift = (id: string, status: Shift["reconciliation_status"], variance: string | null = "0.00"): Shift => ({
  id, tenant_id: "t", status: "closed", opening_cash_amount: "500.00", actual_cash_amount: "500.00",
  expected_cash_amount: "500.00", reconciliation_status: status, variance_amount: variance,
  opened_at: "2026-11-28T14:00:00Z", closed_at: "2026-11-28T23:00:00Z", movements: [],
});

it("summarizes how recent cortes closed with one square each and a text equivalent", () => {
  render(<ReconciliationStrip shifts={[
    shift("a", "balanced"), shift("b", "shortage", "-35.00"), shift("c", "balanced"),
    shift("d", "overage", "12.50"), shift("e", null, null),
  ]} />);
  // Shifts without a reconciliation are left out instead of counted as balanced.
  expect(screen.getByText("Últimos 4 cortes")).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "Últimos 4 cortes: Caja cuadrada 2, Sobrante 1, Faltante 1" }))
    .toBeInTheDocument();
});

it("shows nothing when no corte has a reconciliation yet", () => {
  const { container } = render(<ReconciliationStrip shifts={[shift("e", null, null)]} />);
  expect(container).toBeEmptyDOMElement();
});
