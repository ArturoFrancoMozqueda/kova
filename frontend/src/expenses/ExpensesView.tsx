import { useOptionalAuth } from "@/auth/useAuth";
import { hasPlanFeature } from "@/billing/entitlements";
import { PlanFeatureNotice } from "@/billing/PlanFeatureNotice";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  BarChart3, Building2, Landmark, Megaphone, Pencil, Percent, Plus, ReceiptText, Trash2, Truck, Users, WalletCards, Wrench, Zap,
  type LucideIcon,
} from "lucide-react";

import { useFeature } from "@/auth/useFeature";
import { EXPENSES_MANAGE_PERMISSION, usePermission } from "@/auth/permissions";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { resolveUserFacingError } from "@/lib/apiError";
import { ViewEmpty, ViewError, ViewPermissionDenied } from "@/components/ui/view-states";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { useTenantTimezone } from "@/hooks/useTenantTimezone";
import { currentMonthStartInTimezone, formatDayWithWeekday, todayInTimezone } from "@/i18n/date";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { copy } from "@/i18n/messages";
import { formatMoney } from "@/orders/format";
import { RankBars } from "@/components/visual";
import { createExpense, deleteExpense, listExpenses, updateExpense } from "./api";
import type { Expense, ExpenseCategory, ExpensePayload } from "./types";

export default function ExpensesView() {
  useDocumentTitle(copy.expenses.title);
  const enabled = useFeature("margin_reports");
  const canManage = usePermission(EXPENSES_MANAGE_PERMISSION);
  const auth = useOptionalAuth();
  const canCreate = hasPlanFeature(auth?.state.status === "authenticated" ? auth.state.commercialAccess : undefined, "advanced_reports");
  const { toast } = useToast();
  const { timezone, isResolved: timezoneResolved } = useTenantTimezone();
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const rangeSeeded = useRef(false);

  useEffect(() => {
    if (!timezoneResolved || rangeSeeded.current) return;
    rangeSeeded.current = true;
    setStartDate(currentMonthStartInTimezone(timezone));
    setEndDate(todayInTimezone(timezone));
  }, [timezone, timezoneResolved]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState<Expense | null | "new">(null);
  const [deleting, setDeleting] = useState<Expense | null>(null);
  const [busy, setBusy] = useState(false);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    if (!startDate || !endDate) return;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(false);
    try {
      const rows = await listExpenses(startDate, endDate);
      if (requestId === requestIdRef.current) setExpenses(rows);
    } catch {
      if (requestId === requestIdRef.current) setError(true);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [endDate, startDate]);

  useEffect(() => {
    if (enabled && canManage) void load();
    return () => { requestIdRef.current += 1; };
  }, [canManage, enabled, load]);

  // Sum in cents, like the category breakdown, so both always agree.
  const total = useMemo(
    () => expenses.reduce((sum, expense) => sum + Math.round(Number(expense.amount) * 100), 0) / 100,
    [expenses],
  );

  if (!enabled) {
    return (
      <ViewLayout width="standard">
        <ViewEmpty
          icon={<BarChart3 className="h-6 w-6" />}
          title={copy.expenses.unavailableTitle}
          body={copy.expenses.unavailableBody}
          primaryCta={{ label: copy.expenses.backToReports, to: "/reports" }}
        />
      </ViewLayout>
    );
  }
  if (!canManage) {
    return <ViewPermissionDenied title={copy.expenses.deniedTitle} description={copy.expenses.deniedBody} />;
  }

  const save = async (payload: ExpensePayload) => {
    if (editing === "new" && !canCreate) return;
    setBusy(true);
    try {
      if (editing === "new") await createExpense(payload);
      else if (editing) await updateExpense(editing.id, payload);
      toast(editing === "new" ? copy.expenses.created : copy.expenses.updated, "success");
      setEditing(null);
      await load();
    } catch (err) {
      toast(resolveUserFacingError(err, copy.expenses.saveError), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await deleteExpense(deleting.id);
      toast(copy.expenses.deleted, "success");
      setDeleting(null);
      await load();
    } catch (err) {
      toast(resolveUserFacingError(err, copy.expenses.deleteError), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ViewLayout width="standard" className="space-y-6">
      {!canCreate && <PlanFeatureNotice>Conservas el historial de gastos y puedes corregir registros anteriores. Para agregar nuevos gastos necesitas Gestión.</PlanFeatureNotice>}
      <ViewHeader
        eyebrow={copy.expenses.eyebrow}
        title={copy.expenses.title}
        actions={<Button disabled={!timezoneResolved || !canCreate} onClick={() => setEditing("new")}><Plus className="mr-2 h-4 w-4" />{copy.expenses.add}</Button>}
        meta={copy.expenses.meta}
      />

      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div className="space-y-2"><Label htmlFor="expense-start">{copy.expenses.startDate}</Label><Input id="expense-start" type="date" value={startDate} max={endDate} onChange={(event) => setStartDate(event.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="expense-end">{copy.expenses.endDate}</Label><Input id="expense-end" type="date" value={endDate} min={startDate} onChange={(event) => setEndDate(event.target.value)} /></div>
        <Button variant="outline" disabled={!startDate || !endDate} onClick={() => void load()}>{copy.expenses.apply}</Button>
      </div>

      {!loading && !error ? <Card className="overflow-hidden border-kova-blue/20">
        <CardContent className="flex items-center gap-4 p-5">
          <div className="flex h-11 w-11 items-center justify-center rounded-kova-md bg-kova-blue/10 text-kova-blue"><WalletCards className="h-5 w-5" /></div>
          <div><p className="text-xs font-medium uppercase tracking-wide text-kova-tertiary">{copy.expenses.periodTotal}</p><p className="text-2xl font-bold tabular-nums text-kova-ink">{formatMoney(total)}</p><p className="text-xs text-kova-muted">{copy.expenses.records(expenses.length)}</p></div>
        </CardContent>
      </Card> : null}

      {!loading && !error && expenses.length > 0 ? <ExpenseCategoryBreakdown expenses={expenses} /> : null}

      {loading ? <ExpenseSkeleton /> : error ? <ViewError message={copy.expenses.loadError} onRetry={() => void load()} retryLabel={copy.expenses.retry} /> : expenses.length === 0 ? (
        <ViewEmpty illustration="receipt" icon={<ReceiptText className="h-6 w-6" />} title={copy.expenses.emptyTitle} body={copy.expenses.emptyBody} primaryCta={canCreate ? { label: copy.expenses.add, onClick: () => setEditing("new") } : undefined} />
      ) : (
        <div className="divide-y divide-kova-border rounded-kova-lg border-[0.5px] border-kova-border bg-white shadow-kova-card">
          {expenses.map((expense) => (
            <article key={expense.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
              <ExpenseCategoryIcon category={expense.category} />
              <div className="min-w-0 flex-1"><p className="font-semibold text-kova-ink">{copy.expenses.categories[expense.category]}</p><p className="text-sm text-kova-muted">{formatDayWithWeekday(expense.expense_date)}{expense.note ? ` · ${expense.note}` : ""}</p></div>
              <p className="text-lg font-bold tabular-nums text-kova-ink">{formatMoney(expense.amount)}</p>
              <div className="flex gap-1 self-end sm:self-auto"><Button variant="ghost" size="icon" aria-label={copy.expenses.edit} onClick={() => setEditing(expense)}><Pencil className="h-4 w-4" /></Button><Button variant="ghost" size="icon" aria-label={copy.expenses.delete} onClick={() => setDeleting(expense)}><Trash2 className="h-4 w-4 text-destructive" /></Button></div>
            </article>
          ))}
        </div>
      )}

      {editing && (editing !== "new" || canCreate) ? <ExpenseDialog timezone={timezone} expense={editing === "new" ? null : editing} busy={busy} onCancel={() => setEditing(null)} onSave={save} /> : null}
      <ConfirmDialog open={deleting !== null} title={copy.expenses.deleteTitle} description={copy.expenses.deleteBody} confirmLabel={copy.expenses.deleteConfirm} busy={busy} onCancel={() => setDeleting(null)} onConfirm={() => void remove()} />
    </ViewLayout>
  );
}

const categoryIcons: Record<ExpenseCategory, LucideIcon> = {
  renta: Building2,
  nomina: Users,
  servicios: Zap,
  transporte: Truck,
  mantenimiento: Wrench,
  marketing: Megaphone,
  comisiones: Percent,
  impuestos: Landmark,
  otro: ReceiptText,
};

/** Decorative: the category name is always written next to it. */
export function ExpenseCategoryIcon({ category }: { category: ExpenseCategory }) {
  const Icon = categoryIcons[category] ?? ReceiptText;
  return (
    <div data-testid="expense-category-icon" data-category={category} aria-hidden="true"
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-kova-md bg-kova-mist text-kova-blue">
      <Icon className="h-4 w-4" />
    </div>
  );
}

function ExpenseDialog({ timezone, expense, busy, onCancel, onSave }: { timezone: string; expense: Expense | null; busy: boolean; onCancel: () => void; onSave: (payload: ExpensePayload) => Promise<void> }) {
  const [category, setCategory] = useState<ExpenseCategory>(expense?.category ?? "servicios");
  const [amount, setAmount] = useState(expense?.amount ?? "");
  const [expenseDate, setExpenseDate] = useState(expense?.expense_date ?? todayInTimezone(timezone));
  const [note, setNote] = useState(expense?.note ?? "");
  const valid = Number(amount) > 0 && expenseDate !== "";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    void onSave({ category, amount, expense_date: expenseDate, note: note.trim() || null });
  };
  return (
    <Dialog open onClose={busy ? () => {} : onCancel}>
      <form onSubmit={submit}>
        <DialogHeader><DialogTitle>{expense ? copy.expenses.editTitle : copy.expenses.createTitle}</DialogTitle><DialogDescription>{copy.expenses.formBody}</DialogDescription></DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2"><Label htmlFor="expense-category">{copy.expenses.category}</Label><Select id="expense-category" value={category} onChange={(event) => setCategory(event.target.value as ExpenseCategory)}>{Object.entries(copy.expenses.categories).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></div>
          <div className="space-y-2"><Label htmlFor="expense-amount">{copy.expenses.amount}</Label><Input id="expense-amount" type="number" min="0.01" step="0.01" data-money value={amount} onChange={(event) => setAmount(event.target.value)} required /></div>
          <div className="space-y-2"><Label htmlFor="expense-date">{copy.expenses.date}</Label><Input id="expense-date" type="date" value={expenseDate} onChange={(event) => setExpenseDate(event.target.value)} required /></div>
          <div className="space-y-2"><Label htmlFor="expense-note">{copy.expenses.note}</Label><Input id="expense-note" maxLength={500} value={note} placeholder={copy.expenses.notePlaceholder} onChange={(event) => setNote(event.target.value)} /></div>
        </div>
        <DialogFooter><Button type="button" variant="outline" onClick={onCancel} disabled={busy}>{copy.expenses.cancel}</Button><Button type="submit" disabled={busy || !valid}>{busy ? copy.expenses.saving : copy.expenses.save}</Button></DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * Where the money went, from the same rows listed below (the API returns the
 * whole selected period, not a page). Sums in cents to avoid float drift.
 */
export function ExpenseCategoryBreakdown({ expenses }: { expenses: Expense[] }) {
  const rows = useMemo(() => {
    const byCategory = new Map<ExpenseCategory, { cents: number; count: number }>();
    for (const expense of expenses) {
      const current = byCategory.get(expense.category) ?? { cents: 0, count: 0 };
      current.cents += Math.round(Number(expense.amount) * 100);
      current.count += 1;
      byCategory.set(expense.category, current);
    }
    const totalCents = [...byCategory.values()].reduce((sum, row) => sum + row.cents, 0);
    return [...byCategory.entries()]
      .sort(([, a], [, b]) => b.cents - a.cents)
      .map(([category, row]) => ({
        id: category,
        label: copy.expenses.categories[category],
        value: row.cents,
        valueLabel: formatMoney(row.cents / 100),
        detail: `${row.count === 1 ? "1 registro" : `${row.count} registros`}${totalCents > 0 ? ` · ${Math.round((row.cents / totalCents) * 100)}% del total` : ""}`,
      }));
  }, [expenses]);
  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div>
          <h2 className="text-base font-semibold text-kova-ink">En qué se fue el dinero</h2>
          <p className="text-xs text-kova-muted">Gastos registrados en este periodo, por categoría.</p>
        </div>
        <RankBars rows={rows} label="Gastos registrados en este periodo por categoría" emptyLabel="Sin gastos en este periodo." />
      </CardContent>
    </Card>
  );
}

function ExpenseSkeleton() {
  return <div className="space-y-2" aria-label={copy.expenses.loading}>{[0, 1, 2].map((item) => <Skeleton key={item} className="h-20 rounded-kova-lg" />)}</div>;
}
