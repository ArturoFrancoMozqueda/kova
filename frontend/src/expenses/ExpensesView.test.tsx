import type { CommercialAccess } from "@/auth/types";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { ToastProvider } from "@/components/ui/toast";
import { copy } from "@/i18n/messages";

const access = vi.hoisted(() => ({ commercialAccess: undefined as CommercialAccess | undefined, featureEnabled: true, timezone: "America/Mexico_City", timezoneResolved: true }));

vi.mock("@/auth/useAuth", () => ({ useOptionalAuth: () => ({ state: { status: "authenticated", commercialAccess: access.commercialAccess } }) }));
vi.mock("@/hooks/useTenantTimezone", () => ({
  useTenantTimezone: () => ({ timezone: access.timezone, isResolved: access.timezoneResolved }),
}));

vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/auth/useFeature", () => ({ useFeature: () => access.featureEnabled }));
vi.mock("@/auth/permissions", () => ({
  EXPENSES_MANAGE_PERMISSION: "expenses.manage", BILLING_VIEW_PERMISSION: "billing.view",
  usePermission: () => true,
}));
vi.mock("./api", () => ({
  listExpenses: vi.fn(),
  createExpense: vi.fn(),
  updateExpense: vi.fn(),
  deleteExpense: vi.fn(),
}));

import { createExpense, listExpenses } from "./api";
import ExpensesView from "./ExpensesView";

function renderView() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <ExpensesView />
      </ToastProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  access.commercialAccess = undefined;
  access.featureEnabled = true;
  access.timezone = "America/Mexico_City";
  access.timezoneResolved = true;
});

describe("ExpensesView", () => {
  it("explains the real feature gate instead of redirecting silently", () => {
    access.featureEnabled = false;
    renderView();

    expect(screen.getByRole("heading", { name: copy.expenses.unavailableTitle })).toBeVisible();
    expect(screen.getByText(copy.expenses.unavailableBody)).toBeVisible();
    expect(screen.getByRole("link", { name: copy.expenses.backToReports })).toHaveAttribute(
      "href",
      "/reports",
    );
    expect(listExpenses).not.toHaveBeenCalled();
  });
  it("shows exact period totals and real expense rows", async () => {
    (listExpenses as Mock).mockResolvedValue([
      {
        id: "expense-1",
        category: "servicios",
        amount: "425.50",
        expense_date: "2026-07-10",
        note: "Recibo de luz",
        created_by_user_id: "user-1",
        created_at: "2026-07-10T12:00:00Z",
        updated_at: "2026-07-10T12:00:00Z",
      },
    ]);
    renderView();
    // Period total, category breakdown and the expense row.
    expect(await screen.findAllByText("$425.50")).toHaveLength(3);
    expect(screen.getAllByText("Servicios")).toHaveLength(2);
    expect(screen.getByText(/Recibo de luz/)).toBeInTheDocument();
  });

  it("marks each expense with its category icon and a readable date", async () => {
    const row = (id: string, category: string, expense_date: string) => ({
      id, category, amount: "100.00", expense_date, note: null,
      created_by_user_id: "user-1", created_at: "2026-07-10T12:00:00Z", updated_at: "2026-07-10T12:00:00Z",
    });
    (listExpenses as Mock).mockResolvedValue([row("a", "renta", "2026-07-01"), row("b", "nomina", "2026-07-10")]);
    renderView();
    const icons = await screen.findAllByTestId("expense-category-icon");
    expect(icons.map(icon => icon.dataset.category)).toEqual(["renta", "nomina"]);
    for (const icon of icons) expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("Mié 1 jul")).toBeInTheDocument();
    expect(screen.queryByText("2026-07-01")).not.toBeInTheDocument();
  });

  it("ranks the period's expenses by category with exact cent totals", async () => {
    const row = (id: string, category: string, amount: string) => ({
      id, category, amount, expense_date: "2026-07-10", note: null,
      created_by_user_id: "user-1", created_at: "2026-07-10T12:00:00Z", updated_at: "2026-07-10T12:00:00Z",
    });
    (listExpenses as Mock).mockResolvedValue([
      row("a", "servicios", "0.10"), row("b", "servicios", "0.20"), row("c", "renta", "5000.00"),
    ]);
    renderView();
    const breakdown = await screen.findByRole("list", { name: "Gastos registrados en este periodo por categoría" });
    const items = within(breakdown).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Renta$5,000.00");
    expect(items[0]).toHaveTextContent("1 registro · 100% del total");
    expect(items[1]).toHaveTextContent("Servicios$0.30");
    expect(items[1]).toHaveTextContent("2 registros · 0% del total");
  });

  it("does not present an unknown total as zero while expenses are loading", () => {
    (listExpenses as Mock).mockReturnValue(new Promise(() => {}));
    renderView();
    expect(screen.queryByText(copy.expenses.periodTotal)).not.toBeInTheDocument();
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });

  it("does not retain the previous period total after the next period fails", async () => {
    (listExpenses as Mock).mockResolvedValueOnce([{
      id: "expense-1", category: "servicios", amount: "425.50",
      expense_date: "2026-07-10", note: "Luz",
      created_by_user_id: "user-1", created_at: "2026-07-10T12:00:00Z",
      updated_at: "2026-07-10T12:00:00Z",
    }]).mockRejectedValueOnce(new Error("Network unavailable"));
    renderView();
    expect(await screen.findAllByText("$425.50")).toHaveLength(3);
    fireEvent.change(screen.getByLabelText(copy.expenses.endDate), { target: { value: "2026-07-20" } });
    expect(await screen.findByText(copy.expenses.loadError)).toBeVisible();
    expect(screen.queryByText(copy.expenses.periodTotal)).not.toBeInTheDocument();
    expect(screen.queryByText("$425.50")).not.toBeInTheDocument();
  });

  it("creates an expense from the accessible mobile dialog", async () => {
    (listExpenses as Mock).mockResolvedValue([]);
    (createExpense as Mock).mockResolvedValue({});
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: /registrar gasto/i }));
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "renta" } });
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "1000.00" } });
    fireEvent.change(screen.getByLabelText("Fecha del gasto"), { target: { value: "2026-07-10" } });
    fireEvent.change(screen.getByLabelText("Nota"), { target: { value: "Local" } });
    fireEvent.click(screen.getByRole("button", { name: /guardar gasto/i }));
    await waitFor(() => expect(createExpense).toHaveBeenCalledWith({
      category: "renta",
      amount: "1000.00",
      expense_date: "2026-07-10",
      note: "Local",
    }));
  });
});


describe("expense period request ordering", () => {
  const expense = (note: string, amount: string) => ({
    id: note, category: "servicios", amount, expense_date: "2026-07-10",
    note, created_by_user_id: "user-1",
    created_at: "2026-07-10T12:00:00Z", updated_at: "2026-07-10T12:00:00Z",
  });

  it("keeps the newest period when an earlier response arrives last", async () => {
    let finishOld!: (rows: ReturnType<typeof expense>[]) => void;
    (listExpenses as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      finishOld = resolve;
    })).mockResolvedValue([expense("Periodo nuevo", "125.00")]);
    renderView();
    fireEvent.change(screen.getByLabelText(copy.expenses.endDate), {
      target: { value: "2026-07-20" },
    });
    expect(await screen.findByText(/Periodo nuevo/)).toBeVisible();
    await act(async () => { finishOld([expense("Periodo anterior", "900.00")]); });
    expect(screen.queryByText(/Periodo anterior/)).not.toBeInTheDocument();
    expect(screen.getAllByText("$125.00")).toHaveLength(3);
  });

  it("ignores an old failure after the latest period loaded successfully", async () => {
    let failOld!: (error: Error) => void;
    (listExpenses as Mock).mockImplementationOnce(() => new Promise((_, reject) => {
      failOld = reject;
    })).mockResolvedValue([expense("Periodo nuevo", "125.00")]);
    renderView();
    fireEvent.change(screen.getByLabelText(copy.expenses.endDate), {
      target: { value: "2026-07-20" },
    });
    expect(await screen.findByText(/Periodo nuevo/)).toBeVisible();
    await act(async () => { failOld(new Error("old request failed")); });
    expect(screen.queryByText(copy.expenses.loadError)).not.toBeInTheDocument();
    expect(screen.getByText(/Periodo nuevo/)).toBeVisible();
  });
});

afterEach(() => { vi.useRealTimers(); });

describe("expense business dates", () => {
  it.each([
    ["America/Mexico_City", "2026-07-31", "2026-07-01"],
    ["America/Tijuana", "2026-07-31", "2026-07-01"],
    ["America/Cancun", "2026-08-01", "2026-08-01"],
  ])("uses %s for the month filter and new expense date", async (timezone, today, monthStart) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-01T05:30:00Z"));
    access.timezone = timezone;
    (listExpenses as Mock).mockResolvedValue([]);
    renderView();
    await waitFor(() => expect(listExpenses).toHaveBeenCalledWith(monthStart, today));
    expect(screen.getByLabelText(copy.expenses.startDate)).toHaveValue(monthStart);
    expect(screen.getByLabelText(copy.expenses.endDate)).toHaveValue(today);
    fireEvent.click(screen.getAllByRole("button", { name: /registrar gasto/i })[0]);
    expect(screen.getByLabelText("Fecha del gasto")).toHaveValue(today);
  });

  it("waits for the configured timezone before fetching and preserves manual ranges", async () => {
    access.timezoneResolved = false;
    (listExpenses as Mock).mockResolvedValue([]);
    const view = renderView();
    expect(listExpenses).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /registrar gasto/i })).toBeDisabled();
    access.timezoneResolved = true;
    view.rerender(<MemoryRouter><ToastProvider><ExpensesView /></ToastProvider></MemoryRouter>);
    await waitFor(() => expect(listExpenses).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText(copy.expenses.endDate), { target: { value: "2026-07-20" } });
    view.rerender(<MemoryRouter><ToastProvider><ExpensesView /></ToastProvider></MemoryRouter>);
    await waitFor(() => expect(listExpenses).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText(copy.expenses.endDate)).toHaveValue("2026-07-20");
  });
});


it("keeps expense history editable after downgrade while disabling new expenses even with the rollout enabled", async () => {
  access.commercialAccess = { allowed: true, reason: "active", valid_until: null, plan_code: "esencial", features: ["sales_reports"] };
  vi.mocked(listExpenses).mockResolvedValue([{ id: "expense-1", category: "servicios", amount: "425.50", expense_date: "2026-11-01", note: "Recibo previo", created_by_user_id: "user-1", created_at: "2026-11-01T12:00:00Z", updated_at: "2026-11-01T12:00:00Z" }]);
  renderView();
  await screen.findByText(/Recibo previo/);
  expect(screen.getByRole("button", { name: copy.expenses.add })).toBeDisabled();
  expect(screen.getByRole("button", { name: copy.expenses.edit })).toBeEnabled();
  expect(screen.getByRole("button", { name: copy.expenses.delete })).toBeEnabled();
  expect(createExpense).not.toHaveBeenCalled();
});
