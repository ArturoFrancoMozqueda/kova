import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import ReconciliationUnavailable from "./ReconciliationUnavailable";

describe("hidden deposit reconciliation", () => {
  it("lands old links on a helpful state instead of the Kova-only CSV form", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(<MemoryRouter><ReconciliationUnavailable /></MemoryRouter>);
    expect(screen.getByRole("heading", { level: 1, name: "Conciliación de depósitos" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Todavía no disponible" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Ver ventas" })).toHaveAttribute("href", "/orders");
    expect(screen.getByRole("link", { name: "Ver turnos" })).toHaveAttribute("href", "/shifts");
    expect(screen.queryByLabelText(/CSV/)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
