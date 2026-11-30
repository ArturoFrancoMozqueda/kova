import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, Banknote, Building2, CheckCircle2, CreditCard, Loader2, Plus, Printer, SplitSquareHorizontal, Trash2, Users } from "lucide-react";
import { Link } from "react-router-dom";

import { useAuth } from "@/auth/useAuth";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { TicketPaper } from "@/components/ui/ticket";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { DrawerActions } from "@/hardware/DrawerActions";
import { useCashDrawer } from "@/hardware/useCashDrawer";
import { resolveApiErrorMessage, safeUserMessage } from "@/lib/apiError";
import { formatTenantName } from "@/lib/formatTenantName";
import { centsToMoney, moneyToCents } from "@/lib/money";
import { useIsOnline } from "@/offline/useSyncQueue";
import { getReceipt } from "@/orders/api";
import { formatMoney } from "@/orders/format";
import { ReceiptTemplate } from "@/orders/ReceiptTemplate";
import type { Receipt } from "@/orders/types";
import { RegisterPaymentMethodSelector } from "@/register/RegisterPresentation";
import { SplitBillPanel, newPersonPayment, splitBillReady, type PersonPayment } from "@/register/SplitBillPanel";
import { MIN_PEOPLE, pedidoPersonDue, unitsOf, type SplitAssignment } from "@/register/splitBill";
import { getOpenShift } from "@/shifts/api";
import { checkoutTab, DiningApiError, getTab, type OpenTab, type TabPayment } from "./api";
import { itemDetail } from "./flow";

type Method = TabPayment["method"];
type DraftPayment = { id: string; method: Method; amount: string; tendered: string; reference: string };

const paymentOptions = [
  { value: "cash" as const, label: "Efectivo", icon: <Banknote className="h-5 w-5" /> },
  { value: "bank_transfer" as const, label: "Transferencia", icon: <Building2 className="h-5 w-5" /> },
  { value: "manual_card" as const, label: "Tarjeta manual", icon: <CreditCard className="h-5 w-5" /> },
];

export function TabCheckoutRegister({ tabId }: { tabId: string }) {
  // Each tab owns its payments and its retry identity.
  return <TabCheckoutSession key={tabId} tabId={tabId} />;
}

/** Charges a table's open tab once, together or by person; the sale is built from the tab on the server. */
function TabCheckoutSession({ tabId }: { tabId: string }) {
  const { state } = useAuth();
  const online = useIsOnline();
  const drawer = useCashDrawer();
  const canOpenDrawer = state.status === "authenticated" && ["owner", "manager", "cashier"].includes(state.user?.role);
  const tenantName = formatTenantName(state.status === "authenticated" ? state.tenantName : "");
  const logoUrl = state.status === "authenticated" ? state.tenantLogoUrl ?? undefined : undefined;
  const [tab, setTab] = useState<OpenTab | null>(null);
  const [loading, setLoading] = useState(true);
  const [payments, setPayments] = useState<DraftPayment[]>([{ id: crypto.randomUUID(), method: "cash", amount: "", tendered: "", reference: "" }]);
  const [split, setSplit] = useState(false);
  const [splitBill, setSplitBill] = useState(false);
  const [splitPeople, setSplitPeople] = useState(MIN_PEOPLE);
  const [splitAssignment, setSplitAssignment] = useState<SplitAssignment>({});
  const [personPayments, setPersonPayments] = useState<PersonPayment[]>(() => [newPersonPayment(), newPersonPayment()]);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const checkoutKeyRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saleOrderId, setSaleOrderId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [receiptError, setReceiptError] = useState(false);
  const [openShift, setOpenShift] = useState<boolean | undefined>(undefined);
  const [shiftCheckFailed, setShiftCheckFailed] = useState(false);

  const load = () => getTab(tabId)
    .then((detail) => {
      setTab(detail);
      setPayments((current) => [{ ...current[0], amount: detail.total_amount }, ...current.slice(1)]);
      return detail;
    })
    .catch(() => {
      setError("No se pudo cargar la cuenta de la mesa. Cobrar una mesa requiere conexión.");
      return null;
    })
    .finally(() => setLoading(false));

  useEffect(() => { void load(); }, [tabId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false;
    void getOpenShift()
      .then((shift) => {
        if (cancelled) return;
        setOpenShift(Boolean(shift));
        if (!shift) setPayments((current) => current.map((payment) => (payment.method === "cash" ? { ...payment, method: "bank_transfer", tendered: "" } : payment)));
        setShiftCheckFailed(false);
      })
      .catch(() => { if (!cancelled) setShiftCheckFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const totalCents = moneyToCents(tab?.total_amount ?? "0");
  const assignedCents = payments.reduce((sum, payment) => sum + moneyToCents(payment.amount), 0);
  const remainingCents = totalCents - assignedCents;
  const cashBlocked = payments.some((payment) => payment.method === "cash") && openShift !== true;
  const valid = !cashBlocked && totalCents > 0 && assignedCents === totalCents && payments.every((payment) =>
    moneyToCents(payment.amount) > 0 && (payment.method !== "cash" || moneyToCents(payment.tendered) >= moneyToCents(payment.amount)));
  const splitDue = useMemo(() => pedidoPersonDue(
    (tab?.items ?? []).map((item) => ({ key: item.id, quantity: item.quantity, lineTotalCents: moneyToCents(item.line_total_amount) })),
    splitAssignment, splitPeople, 0,
  ), [tab, splitAssignment, splitPeople]);
  const splitValid = splitBillReady(splitDue.due, personPayments, openShift === true);
  const canSubmit = online && (splitBill ? splitValid : valid);

  const updatePayment = (id: string, patch: Partial<DraftPayment>) => {
    checkoutKeyRef.current = null;
    setPayments((current) => current.map((payment) => (payment.id === id ? { ...payment, ...patch } : payment)));
  };

  const submit = async () => {
    if (!tab || !canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const payload: TabPayment[] = splitBill
      ? splitDue.due.flatMap((due, person) => {
          if (due <= 0) return [];
          const payment = personPayments[person];
          return [{
            method: payment.method,
            amount: centsToMoney(due),
            ...(payment.method === "cash" ? { amount_tendered: centsToMoney(moneyToCents(payment.tendered)) } : { reference: payment.reference.trim() || undefined }),
            split_group: person + 1,
          }];
        })
      : payments.map((payment) => ({
          method: payment.method,
          amount: centsToMoney(moneyToCents(payment.amount)),
          ...(payment.method === "cash" ? { amount_tendered: centsToMoney(moneyToCents(payment.tendered)) } : { reference: payment.reference.trim() || undefined }),
        }));
    const key = checkoutKeyRef.current ?? crypto.randomUUID();
    checkoutKeyRef.current = key;
    try {
      const groups = splitBill ? splitDue.groups.map((group) => ({ item_id: group.key, split_group: group.person + 1, quantity: group.quantity })) : undefined;
      const result = await checkoutTab(tab, payload, key, groups);
      setTab(result.tab);
      setSaleOrderId(result.sale_order.id);
      checkoutKeyRef.current = null;
      if (payload.some((payment) => payment.method === "cash")) void drawer.open("sale", "", result.sale_order.id);
      try {
        setReceipt(await getReceipt(result.sale_order.id));
      } catch {
        setReceiptError(true);
      }
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, "No se pudo cobrar la cuenta.")));
      if (caught instanceof DiningApiError && caught.status < 500) {
        checkoutKeyRef.current = null;
        // Someone added or removed something: show the tab as it is now before charging.
        if (caught.status === 409) void load();
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (loading) return <ViewLayout width="wide" aria-busy="true"><Skeleton className="h-96 w-full rounded-kova-lg" /></ViewLayout>;
  if (!tab) return <ViewLayout width="focused"><div role="alert" className="rounded-kova-md border border-destructive/30 bg-destructive/10 p-5 text-sm text-destructive-strong">{error}</div></ViewLayout>;

  if (saleOrderId) {
    return (
      <ViewLayout width="focused" className="animate-fade-in">
        <DrawerActions drawer={drawer} canOpen={openShift === true && canOpenDrawer} />
        <Card className="print:hidden">
          <CardContent className="flex flex-col items-center p-8 text-center">
            <CheckCircle2 className="h-12 w-12 text-kova-growth" />
            <h1 className="mt-3 text-2xl font-bold">{tab.table_name} cobrada</h1>
            <p className="mt-1 text-muted-foreground">La mesa quedó libre para los siguientes clientes.</p>
            {receiptError ? <p role="status" className="mt-4 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-foreground">El cobro se completó, pero el recibo no pudo cargarse. Puedes consultarlo en Ventas.</p> : null}
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {receipt ? <Button onClick={() => window.print()}><Printer className="mr-2 h-4 w-4" /> Imprimir recibo</Button> : null}
              <Link to="/mesas" className={buttonVariants({ variant: "outline" })}>Volver a mesas</Link>
            </div>
          </CardContent>
        </Card>
        {receipt ? (
          <TicketPaper className="mx-auto mt-5 max-w-sm">
            <ReceiptTemplate
              className="print-receipt-root"
              paperWidthMm={receipt.paper_width_mm ?? 80}
              businessName={receipt.tenant_name || tenantName}
              logoUrl={logoUrl}
              receiptNumber={receipt.receipt_number}
              createdAt={receipt.created_at}
              items={receipt.items}
              subtotalAmount={receipt.subtotal_amount}
              totalAmount={receipt.total_amount}
              payments={receipt.payments}
              totalTendered={receipt.total_tendered}
              totalChange={receipt.total_change}
            />
          </TicketPaper>
        ) : null}
      </ViewLayout>
    );
  }

  const closed = tab.status !== "open";
  return (
    <ViewLayout width="wide" className="animate-fade-in">
      <DrawerActions drawer={drawer} canOpen={openShift === true && canOpenDrawer} />
      <ViewHeader
        eyebrow={<Link to={`/mesas?mesa=${tab.table_id}`} className="inline-flex items-center text-muted-foreground hover:text-foreground"><ArrowLeft className="mr-1 h-4 w-4" /> Volver a la mesa</Link>}
        title={`Caja · ${tab.table_name}`}
        meta="Revisa la cuenta y registra el pago. Si falta algo, vuelve a la mesa y agrégalo antes de cobrar."
      />
      {!online ? <p role="status" className="my-4 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-foreground">Sin conexión: cobra la mesa cuando vuelva internet, o registra la venta en Caja.</p> : null}
      {closed ? <p role="status" className="my-4 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-foreground">Esta cuenta ya se cerró.</p> : null}
      {error ? <div className="my-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive" role="alert">{error}</div> : null}
      {(openShift === false || shiftCheckFailed) ? (
        <div className="my-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-foreground" role="alert">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{openShift === false ? "Abre un turno antes de cobrar en efectivo." : "No pudimos comprobar el turno. Usa otro método o inténtalo de nuevo con conexión."}</span>
        </div>
      ) : null}
      <div className="mt-5 grid gap-5 xl:grid-cols-[1fr_420px]">
        <Card>
          <CardHeader><CardTitle>Cuenta de {tab.table_name}</CardTitle></CardHeader>
          <CardContent className="divide-y p-0">
            {tab.items.map((item) => (
              <div key={item.id} className="grid grid-cols-[auto_1fr_auto] gap-3 px-5 py-4">
                <span className="font-semibold">{item.quantity}×</span>
                <div><p className="font-medium">{item.product_name}</p>{itemDetail(item) ? <p className="text-xs text-muted-foreground">{itemDetail(item)}</p> : null}</div>
                <span className="font-semibold tabular-nums">{formatMoney(item.line_total_amount)}</span>
              </div>
            ))}
            <div className="flex justify-between px-5 py-5 text-xl font-bold"><span>Total</span><span>{formatMoney(tab.total_amount)}</span></div>
          </CardContent>
        </Card>

        <Card><CardHeader><CardTitle>Pago</CardTitle></CardHeader><CardContent className="space-y-5">
          <Button variant="outline" className="w-full" aria-pressed={splitBill} disabled={closed} onClick={() => { checkoutKeyRef.current = null; setSplit(false); setSplitBill((current) => !current); }}>
            <Users className="mr-2 h-4 w-4" /> {splitBill ? "Cobrar a una sola persona" : "Dividir cuenta: cada quien paga lo suyo"}
          </Button>
          {splitBill ? <SplitBillPanel
            idPrefix="mesa-split"
            lines={tab.items.map((item) => ({ key: item.id, name: item.product_name, detail: itemDetail(item), quantity: item.quantity }))}
            owners={Object.fromEntries(tab.items.map((item) => [item.id, unitsOf({ key: item.id, quantity: item.quantity, unitCents: 0 }, splitAssignment, splitPeople)]))}
            people={splitPeople}
            totals={splitDue.due}
            payments={personPayments}
            cashAllowed={openShift === true}
            onPeopleChange={(people) => { checkoutKeyRef.current = null; setSplitPeople(people); setPersonPayments((current) => Array.from({ length: people }, (_, person) => current[person] ?? newPersonPayment())); }}
            onAssign={(key, unit, person) => { checkoutKeyRef.current = null; const item = tab.items.find((candidate) => candidate.id === key); if (!item) return; setSplitAssignment((current) => { const units = unitsOf({ key, quantity: item.quantity, unitCents: 0 }, current, splitPeople); units[unit] = person; return { ...current, [key]: units }; }); }}
            onPaymentChange={(person, patch) => { checkoutKeyRef.current = null; setPersonPayments((current) => current.map((payment, index) => (index === person ? { ...payment, ...patch } : payment))); }}
          /> : null}
          {!split && !splitBill ? <RegisterPaymentMethodSelector value={payments[0].method} options={paymentOptions.map((option) => ({ ...option, disabled: option.value === "cash" && openShift !== true }))} onChange={(method) => updatePayment(payments[0].id, { method, tendered: "", reference: "" })} label="Método de pago" /> : null}
          {!splitBill ? <>
            <Button variant="ghost" className="w-full" onClick={() => { checkoutKeyRef.current = null; setSplit((current) => !current); if (split) setPayments([{ ...payments[0], amount: tab.total_amount }]); }}>
              <SplitSquareHorizontal className="mr-2 h-4 w-4" /> {split ? "Usar un solo pago" : "Dividir pago"}
            </Button>
            <div className="space-y-3">
              {payments.map((payment, index) => {
                const amountId = `tab-payment-${payment.id}-amount`;
                const detailId = `tab-payment-${payment.id}-detail`;
                return (
                  <div key={payment.id} className="rounded-lg border p-3">
                    <div className="mb-3 flex items-center gap-2">
                      <span className="text-sm font-semibold">Pago {index + 1}</span>
                      {split ? <Select aria-label={`Método del pago ${index + 1}`} value={payment.method} onChange={(event) => updatePayment(payment.id, { method: event.target.value as Method, tendered: "", reference: "" })} className="ml-auto w-auto min-w-0 flex-1"><option value="cash" disabled={openShift !== true}>Efectivo</option><option value="bank_transfer">Transferencia</option><option value="manual_card">Tarjeta manual</option></Select> : null}
                      {split && payments.length > 1 ? <Button size="icon" variant="ghost" aria-label="Quitar pago" onClick={() => { checkoutKeyRef.current = null; setPayments((current) => current.filter((item) => item.id !== payment.id)); }}><Trash2 className="h-4 w-4" /></Button> : null}
                    </div>
                    {split ? <div><Label htmlFor={amountId}>Monto</Label><Input id={amountId} type="number" min="0" step="0.01" inputMode="decimal" value={payment.amount} onChange={(event) => updatePayment(payment.id, { amount: event.target.value })} /></div> : null}
                    {payment.method === "cash"
                      ? <div className="mt-3"><Label htmlFor={detailId}>Efectivo recibido</Label><Input id={detailId} type="number" min="0" step="0.01" inputMode="decimal" value={payment.tendered} onChange={(event) => updatePayment(payment.id, { tendered: event.target.value })} placeholder={payment.amount} /></div>
                      : <div className="mt-3"><Label htmlFor={detailId}>Referencia opcional</Label><Input id={detailId} value={payment.reference} onChange={(event) => updatePayment(payment.id, { reference: event.target.value })} /></div>}
                  </div>
                );
              })}
            </div>
            {split ? <Button variant="outline" className="w-full" disabled={remainingCents <= 0} onClick={() => { checkoutKeyRef.current = null; setPayments((current) => [...current, { id: crypto.randomUUID(), method: "bank_transfer", amount: centsToMoney(Math.max(remainingCents, 0)), tendered: "", reference: "" }]); }}><Plus className="mr-2 h-4 w-4" /> Agregar pago</Button> : null}
            <div className="rounded-lg bg-muted/60 p-3 text-sm tabular-nums">
              <div className="flex justify-between"><span>Asignado</span><span>{formatMoney(centsToMoney(assignedCents))}</span></div>
              <div className="mt-1 flex justify-between font-semibold"><span>Restante</span><span className={remainingCents === 0 ? "text-kova-growth-strong" : "text-destructive"}>{formatMoney(centsToMoney(Math.abs(remainingCents)))}</span></div>
            </div>
          </> : null}
          {cashBlocked && !splitBill ? <p className="text-sm text-destructive" role="alert">{openShift === false ? "Abre un turno para cobrar en efectivo." : "No se pudo comprobar el turno para este cobro en efectivo."}</p> : null}
          <Button className="w-full" size="lg" disabled={!canSubmit || submitting || closed} onClick={() => void submit()}>
            {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Banknote className="mr-2 h-4 w-4" />} Cobrar {formatMoney(tab.total_amount)}
          </Button>
        </CardContent></Card>
      </div>
    </ViewLayout>
  );
}
