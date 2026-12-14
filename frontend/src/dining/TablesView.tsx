import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, Armchair, Banknote, ChefHat, Minus, Plus, Search, Send, Trash2, X } from "lucide-react";

import { usePermission, CATALOG_UPDATE_PERMISSION, ORDER_VOID_PERMISSION } from "@/auth/permissions";
import { listProducts } from "@/catalog/api";
import type { Product } from "@/catalog/types";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { ViewEmpty, ViewError } from "@/components/ui/view-states";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { resolveApiErrorMessage, safeUserMessage } from "@/lib/apiError";
import { centsToMoney, moneyToCents } from "@/lib/money";
import { cn } from "@/lib/utils";
import { useIsOnline } from "@/offline/useSyncQueue";
import { formatMoney } from "@/orders/format";
import { ModifierSelectionModal, type SelectedModifier } from "@/register/ModifierSelectionModal";
import { RegisterProductCard } from "@/register/RegisterPresentation";
import { RegisterProductPhoto } from "@/register/RegisterProductPhoto";
import {
  addTabItems, cancelTab, getFloor, moveTab, openTab, removeTabItem, sendTabRound,
  type Floor, type FloorTable, type OpenTab, type TabItem,
} from "./api";
import { itemDetail, itemSections, minutesOpen, tableSummary } from "./flow";
import { TablesButton } from "./TablesDialog";

export const DINING_FLOOR_KEY = ["dining-floor"] as const;
const PRODUCTS_KEY = ["dining-products"] as const;

type DraftLine = { key: string; product: Product; modifiers: SelectedModifier[]; quantity: number };

const draftKey = (product: Product, modifiers: SelectedModifier[]) =>
  [product.id, ...modifiers.map((modifier) => modifier.optionId).sort()].join(":");

const unitCents = (line: DraftLine) =>
  moneyToCents(line.product.price_amount) + line.modifiers.reduce((sum, modifier) => sum + moneyToCents(modifier.priceDelta), 0);

/** Tables of this branch: open a tab, add what each table orders, send it to preparation, charge once. */
export default function TablesView() {
  useDocumentTitle("Mesas");
  const isOnline = useIsOnline();
  const canManage = usePermission(CATALOG_UPDATE_PERMISSION);
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedTableId = searchParams.get("mesa");
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const { data, isPending, isError, refetch } = useQuery({
    queryKey: DINING_FLOOR_KEY,
    queryFn: getFloor,
    refetchInterval: isOnline ? 5_000 : false,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const selected = data?.tables.find((table) => table.id === selectedTableId) ?? null;
  const select = (tableId: string | null) => {
    setError(null);
    setSearchParams(tableId ? { mesa: tableId } : {}, { replace: false });
  };

  /** Keep the floor in step with what a change returned, before the next refresh. */
  const applyTab = (tab: OpenTab) => {
    queryClient.setQueryData<Floor>(DINING_FLOOR_KEY, (floor) => floor && {
      ...floor,
      tables: floor.tables.map((table) => {
        if (table.id === tab.table_id) return { ...table, tab: tab.status === "open" ? tab : null };
        return table.tab?.id === tab.id ? { ...table, tab: null } : table;
      }),
    });
    void queryClient.invalidateQueries({ queryKey: DINING_FLOOR_KEY });
  };

  const choose = async (table: FloorTable) => {
    if (table.tab) return select(table.id);
    if (!isOnline || opening) return;
    setOpening(table.id);
    setError(null);
    try {
      applyTab(await openTab(table.id));
      select(table.id);
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, "No se pudo abrir la cuenta de la mesa.")));
    } finally {
      setOpening(null);
    }
  };

  if (isPending) return <ViewLayout width="wide"><Skeleton className="h-8 w-48" /><Skeleton className="mt-6 h-72 w-full" /></ViewLayout>;
  if (isError || !data) return <ViewLayout width="wide"><ViewError message="No pudimos cargar las mesas." onRetry={() => void refetch()} retryLabel="Reintentar" /></ViewLayout>;

  const occupied = data.tables.filter((table) => table.tab).length;
  const refresh = () => void queryClient.invalidateQueries({ queryKey: DINING_FLOOR_KEY });

  return (
    <ViewLayout width="wide" className="animate-fade-in">
      <ViewHeader
        title="Mesas"
        meta={data.tables.length ? `${occupied} de ${data.tables.length} ocupadas. Lo que pidas se envía a Preparación y se cobra al final, junto o por persona.` : "Abre una cuenta por mesa, agrega lo que pidan y cóbrala al final."}
        actions={canManage ? <TablesButton onChanged={refresh} /> : undefined}
      />
      {!isOnline ? <p role="status" className="mt-4 rounded-kova-md border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-foreground">Sin conexión: las mesas se comparten entre dispositivos y necesitan internet. Puedes seguir vendiendo en Caja.</p> : null}
      {error ? <p role="alert" className="mt-4 rounded-kova-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">{error}</p> : null}

      {data.tables.length === 0 ? (
        <div className="mt-6">
          <ViewEmpty
            icon={<Armchair className="h-6 w-6" />}
            title="Aún no tienes mesas"
            body={canManage ? "Usa el botón Mesas para agregarlas con el nombre que usa tu equipo. Cada una podrá tener su cuenta abierta." : "Pide a gerencia que agregue las mesas del local."}
          />
        </div>
      ) : (
        <div className={cn("mt-5 grid gap-5", selected && "lg:grid-cols-[minmax(0,1fr)_440px]")}>
          <section aria-label="Mesas del local" className={cn(selected && "hidden lg:block")}>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
              {data.tables.map((table) => (
                <li key={table.id}>
                  <button
                    type="button"
                    onClick={() => void choose(table)}
                    disabled={(!table.tab && !isOnline) || opening !== null}
                    aria-pressed={table.id === selectedTableId}
                    className={cn(
                      "flex h-full min-h-28 w-full flex-col justify-between rounded-kova-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                      table.tab ? "border-primary/40 bg-primary/5 hover:bg-primary/10" : "bg-card hover:bg-muted/60",
                      table.id === selectedTableId && "ring-2 ring-primary",
                    )}
                  >
                    <span className="flex items-start justify-between gap-2">
                      <span className="text-lg font-semibold leading-tight">{table.name}</span>
                      {table.tab?.ready_count ? <span className="rounded-full bg-kova-growth/15 px-2 py-0.5 text-xs font-medium text-kova-growth-strong">Listo</span> : null}
                    </span>
                    <span className="mt-3 block">
                      {table.tab ? <span className="block text-xl font-bold tabular-nums">{formatMoney(table.tab.total_amount)}</span> : null}
                      <span className="block text-sm text-muted-foreground">{opening === table.id ? "Abriendo cuenta…" : tableSummary(table, now)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          {selected?.tab ? (
            <TabPanel
              key={selected.tab.id}
              tab={selected.tab}
              tables={data.tables}
              now={now}
              online={isOnline}
              onChange={applyTab}
              onClose={() => select(null)}
            />
          ) : selected ? (
            <Card><CardContent className="space-y-3 p-5 text-sm">
              <p className="font-semibold">{selected.name} está libre.</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={!isOnline || opening !== null} onClick={() => void choose(selected)}>Abrir cuenta</Button>
                <Button variant="outline" onClick={() => select(null)}>Volver a mesas</Button>
              </div>
            </CardContent></Card>
          ) : null}
        </div>
      )}
    </ViewLayout>
  );
}

type PanelProps = {
  tab: OpenTab;
  tables: FloorTable[];
  now: number;
  online: boolean;
  onChange: (tab: OpenTab) => void;
  onClose: () => void;
};

function TabPanel({ tab, tables, now, online, onChange, onClose }: PanelProps) {
  const canVoid = usePermission(ORDER_VOID_PERMISSION);
  const [draft, setDraft] = useState<DraftLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<TabItem | null>(null);
  const [moving, setMoving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // One key per draft: a retry after a lost response never adds the items twice.
  const addKeyRef = useRef<string | null>(null);
  const sections = useMemo(() => itemSections(tab.items), [tab.items]);
  const draftCents = draft.reduce((sum, line) => sum + unitCents(line) * line.quantity, 0);

  const run = async (action: () => Promise<OpenTab>, fallback: string) => {
    if (busy || !online) return false;
    setBusy(true);
    setError(null);
    try {
      onChange(await action());
      return true;
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, fallback)));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeDraft = (next: DraftLine[]) => {
    addKeyRef.current = null;
    setDraft(next.filter((line) => line.quantity > 0));
  };

  const addToDraft = (product: Product, modifiers: SelectedModifier[]) => {
    const key = draftKey(product, modifiers);
    const existing = draft.find((line) => line.key === key);
    changeDraft(existing
      ? draft.map((line) => (line.key === key ? { ...line, quantity: Math.min(999, line.quantity + 1) } : line))
      : [...draft, { key, product, modifiers, quantity: 1 }]);
  };

  const commitDraft = async () => {
    if (!draft.length) return;
    const key = addKeyRef.current ?? crypto.randomUUID();
    addKeyRef.current = key;
    const saved = await run(
      () => addTabItems(tab, draft.map((line) => ({ product_id: line.product.id, quantity: line.quantity, modifier_option_ids: line.modifiers.map((modifier) => modifier.optionId) })), key),
      "No se pudieron agregar los productos. Revisa la cuenta e intenta de nuevo.",
    );
    if (saved) {
      addKeyRef.current = null;
      setDraft([]);
    }
  };

  const freeTables = tables.filter((table) => !table.tab && table.id !== tab.table_id);

  return (
    <section aria-label={`Cuenta de ${tab.table_name}`} className="min-w-0 space-y-4">
      <Card>
        <CardContent className="space-y-4 p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Button variant="ghost" size="sm" className="-ml-2 mb-1 lg:hidden" onClick={onClose}><ArrowLeft className="mr-1 h-4 w-4" /> Mesas</Button>
              <h2 className="text-2xl font-bold leading-tight">{tab.table_name}</h2>
              <p className="text-sm text-muted-foreground">Abierta hace {minutesOpen(tab, now)} min{tab.ready_count ? ` · ${tab.ready_count === 1 ? "1 orden lista" : `${tab.ready_count} órdenes listas`} para llevar` : ""}</p>
            </div>
            <div className="text-right">
              <p className="text-xs text-muted-foreground">Total</p>
              <p className="text-2xl font-bold tabular-nums">{formatMoney(tab.total_amount)}</p>
            </div>
          </div>
          {error ? <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{error}</p> : null}

          {sections.length === 0 ? <p className="rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">La cuenta está vacía. Busca abajo lo que pidió la mesa.</p> : null}
          {sections.map((section) => (
            <div key={section.key}>
              <h3 className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {section.round === null ? <Send className="h-3.5 w-3.5" aria-hidden="true" /> : <ChefHat className="h-3.5 w-3.5" aria-hidden="true" />}{section.title}
              </h3>
              <ul className="divide-y rounded-lg border">
                {section.items.map((item) => {
                  const removable = item.round_number === null || canVoid;
                  return (
                    <li key={item.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 px-3 py-2 text-sm">
                      <span className="font-semibold tabular-nums">{item.quantity}×</span>
                      <span className="min-w-0"><span className="block truncate font-medium">{item.product_name}</span>{itemDetail(item) ? <span className="block truncate text-xs text-muted-foreground">{itemDetail(item)}</span> : null}</span>
                      <span className="tabular-nums">{formatMoney(item.line_total_amount)}</span>
                      {removable ? <Button size="icon" variant="ghost" className="h-8 w-8" disabled={busy || !online} aria-label={`Quitar ${item.product_name}`} onClick={() => (item.round_number === null ? void run(() => removeTabItem(tab, item.id), "No se pudo quitar el producto.") : setRemoving(item))}><X className="h-4 w-4" /></Button> : <span className="w-8" />}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}

          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="outline" disabled={busy || !online || tab.unsent_count === 0} onClick={() => void run(() => sendTabRound(tab), "No se pudo enviar a preparación.")}>
              <Send className="mr-2 h-4 w-4" /> Enviar a preparación{tab.unsent_count ? ` (${tab.unsent_count})` : ""}
            </Button>
            {tab.items.length && online ? (
              <Link to={`/register?tabId=${tab.id}`} className={buttonVariants({ className: "w-full" })}><Banknote className="mr-2 h-4 w-4" /> Cobrar {formatMoney(tab.total_amount)}</Link>
            ) : (
              <Button disabled><Banknote className="mr-2 h-4 w-4" /> Cobrar {formatMoney(tab.total_amount)}</Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2 text-sm">
            <Button size="sm" variant="ghost" disabled={busy || !online || freeTables.length === 0} onClick={() => setMoving(true)}>Cambiar de mesa</Button>
            {tab.items.length === 0 || canVoid ? <Button size="sm" variant="ghost" className="text-destructive" disabled={busy || !online} onClick={() => setCancelling(true)}><Trash2 className="mr-1 h-4 w-4" /> Cancelar cuenta</Button> : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 p-5">
          <h3 className="font-semibold">Agregar a la cuenta</h3>
          <ProductPicker disabled={!online} onPick={addToDraft} />
          {draft.length ? (
            <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
              <ul className="space-y-2 text-sm" aria-label="Por agregar">
                {draft.map((line) => (
                  <li key={line.key} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1"><span className="block truncate font-medium">{line.product.name}</span>{line.modifiers.length ? <span className="block truncate text-xs text-muted-foreground">{line.modifiers.map((modifier) => modifier.optionName).join(" · ")}</span> : null}</span>
                    <Button size="icon" variant="outline" className="h-8 w-8" aria-label={`Una ${line.product.name} menos`} onClick={() => changeDraft(draft.map((candidate) => (candidate.key === line.key ? { ...candidate, quantity: candidate.quantity - 1 } : candidate)))}><Minus className="h-3.5 w-3.5" /></Button>
                    <span className="w-6 text-center font-semibold tabular-nums">{line.quantity}</span>
                    <Button size="icon" variant="outline" className="h-8 w-8" aria-label={`Una ${line.product.name} más`} onClick={() => addToDraft(line.product, line.modifiers)}><Plus className="h-3.5 w-3.5" /></Button>
                  </li>
                ))}
              </ul>
              <Button className="w-full" disabled={busy || !online} onClick={() => void commitDraft()}>Agregar a {tab.table_name} · {formatMoney(centsToMoney(draftCents))}</Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {removing ? <ReasonDialog
        title={`Quitar ${removing.product_name}`}
        body="Ya se envió a preparación. Queda registrado quién lo quitó y por qué."
        confirm="Quitar de la cuenta"
        busy={busy}
        onCancel={() => setRemoving(null)}
        onConfirm={(reason) => void run(() => removeTabItem(tab, removing.id, reason), "No se pudo quitar el producto.").then((done) => { if (done) setRemoving(null); })}
      /> : null}
      {cancelling ? <ReasonDialog
        title={`Cancelar la cuenta de ${tab.table_name}`}
        body={tab.items.length ? "La mesa queda libre sin cobrar. Lo pendiente en Preparación se cancela; registra la merma aparte si se desperdició algo." : "La mesa queda libre."}
        confirm="Cancelar cuenta"
        requireReason={tab.items.length > 0}
        busy={busy}
        onCancel={() => setCancelling(false)}
        onConfirm={(reason) => void run(() => cancelTab(tab, reason), "No se pudo cancelar la cuenta.").then((done) => { if (done) { setCancelling(false); onClose(); } })}
      /> : null}
      {moving ? <MoveDialog
        tab={tab}
        tables={freeTables}
        busy={busy}
        onCancel={() => setMoving(false)}
        onConfirm={(tableId) => void run(() => moveTab(tab, tableId), "No se pudo cambiar de mesa.").then((done) => { if (done) setMoving(false); })}
      /> : null}
    </section>
  );
}

function ProductPicker({ disabled, onPick }: { disabled: boolean; onPick: (product: Product, modifiers: SelectedModifier[]) => void }) {
  const [query, setQuery] = useState("");
  const [modifierTarget, setModifierTarget] = useState<Product | null>(null);
  const { data: products = [], isPending, isError, refetch } = useQuery({ queryKey: PRODUCTS_KEY, queryFn: listProducts, staleTime: 60_000 });
  const sellable = products.filter((product) => product.is_active !== false && product.is_sellable !== false);
  const needle = query.trim().toLowerCase();
  const matches = (needle
    ? sellable.filter((product) => product.name.toLowerCase().includes(needle) || product.sku?.toLowerCase().includes(needle))
    : sellable).slice(0, 24);

  const pick = (product: Product) => {
    if ((product.modifier_groups ?? []).length > 0) setModifierTarget(product);
    else onPick(product, []);
  };

  return (
    <div className="space-y-3">
      <div className="relative">
        <Label htmlFor="tab-product-search" className="sr-only">Buscar producto</Label>
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input id="tab-product-search" className="pl-9" placeholder="Buscar producto o SKU" value={query} disabled={disabled} onChange={(event) => setQuery(event.target.value)} />
      </div>
      {isPending ? <Skeleton className="h-24 w-full" /> : null}
      {isError ? <ViewError message="No pudimos cargar el catálogo." onRetry={() => void refetch()} retryLabel="Reintentar" /> : null}
      {!isPending && !isError && matches.length === 0 ? <p className="text-sm text-muted-foreground">{needle ? "Ningún producto coincide." : "Aún no hay productos para vender."}</p> : null}
      <ul className="grid grid-cols-2 gap-2" aria-label="Productos">
        {matches.map((product) => (
          <li key={product.id} className="grid">
            {/* Same tile as Caja: the photo, or the category-tinted monogram. */}
            <RegisterProductCard
              gridTile
              ariaLabel={`Agregar ${product.name}`}
              name={product.name}
              price={product.price_amount}
              image={product.image_url ? <RegisterProductPhoto product={product} /> : undefined}
              accentSeed={product.category_id ?? null}
              disabled={disabled}
              onAdd={() => pick(product)}
            />
          </li>
        ))}
      </ul>
      {modifierTarget ? (
        <ModifierSelectionModal
          productName={modifierTarget.name}
          modifierGroups={modifierTarget.modifier_groups}
          onCancel={() => setModifierTarget(null)}
          onConfirm={(selected) => { onPick(modifierTarget, selected); setModifierTarget(null); }}
        />
      ) : null}
    </div>
  );
}

function ReasonDialog({ title, body, confirm, requireReason = true, busy, onCancel, onConfirm }: {
  title: string; body: string; confirm: string; requireReason?: boolean; busy: boolean;
  onCancel: () => void; onConfirm: (reason: string | undefined) => void;
}) {
  const [reason, setReason] = useState("");
  const valid = !requireReason || reason.trim().length > 0;
  return (
    <Dialog open onClose={onCancel}>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{body}</DialogDescription></DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); if (valid && !busy) onConfirm(reason.trim() || undefined); }}>
        <Label htmlFor="tab-reason">{requireReason ? "Motivo" : "Motivo (opcional)"}</Label>
        <Input id="tab-reason" value={reason} maxLength={200} onChange={(event) => setReason(event.target.value)} placeholder="Por ejemplo: se equivocó de bebida" />
        <DialogFooter className="mt-4">
          <Button type="button" variant="outline" onClick={onCancel}>Volver</Button>
          <Button type="submit" variant="destructive" disabled={!valid || busy}>{confirm}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function MoveDialog({ tab, tables, busy, onCancel, onConfirm }: {
  tab: OpenTab; tables: FloorTable[]; busy: boolean; onCancel: () => void; onConfirm: (tableId: string) => void;
}) {
  const [tableId, setTableId] = useState(tables[0]?.id ?? "");
  return (
    <Dialog open onClose={onCancel}>
      <DialogHeader><DialogTitle>Cambiar {tab.table_name} de mesa</DialogTitle><DialogDescription>La cuenta y lo enviado a preparación pasan a la mesa que elijas.</DialogDescription></DialogHeader>
      <Label htmlFor="tab-move">Mesa libre</Label>
      <Select id="tab-move" value={tableId} onChange={(event) => setTableId(event.target.value)}>
        {tables.map((table) => <option key={table.id} value={table.id}>{table.name}</option>)}
      </Select>
      <DialogFooter className="mt-4">
        <Button variant="outline" onClick={onCancel}>Volver</Button>
        <Button disabled={!tableId || busy} onClick={() => onConfirm(tableId)}>Cambiar de mesa</Button>
      </DialogFooter>
    </Dialog>
  );
}
