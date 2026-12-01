import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { copy } from "../i18n/messages";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { listOrders } from "./api";
import type { OrderFilters } from "./api";
import { formatMoney, formatDateTime } from "./format";
import { Card, CardContent } from "@/components/ui/card";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { StatusBadge } from "@/components/ui/status-badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ViewEmpty } from "@/components/ui/view-states";
import { ExternalLink, AlertCircle, Inbox, X, ChevronDown, SlidersHorizontal, Search } from "lucide-react";
import { ORDERS_QUERY_KEY } from "./queryKeys";
import { PaymentMethodIcons } from "./PaymentMethodIcons";

type StatusFilter = "completed" | "voided" | undefined;
type OrderSort = "created_desc" | "created_asc" | "amount_desc" | "amount_asc";
type PeriodPreset = "today" | "week" | "month" | null;
const PAGE_SIZE = 50;

function dateInputValue(date: Date): string {
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60_000).toISOString().slice(0, 10);
}

function presetRange(preset: Exclude<PeriodPreset, null>): { start: string; end: string } {
  const end = new Date();
  const start = new Date(end);
  if (preset === "week") start.setDate(end.getDate() - 6);
  if (preset === "month") start.setDate(end.getDate() - 29);
  return { start: dateInputValue(start), end: dateInputValue(end) };
}

export default function OrderListView() {
  useDocumentTitle(copy.documentTitles.orders);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(undefined);
  const initialPeriod = presetRange("today");
  const [periodPreset, setPeriodPreset] = useState<PeriodPreset>("today");
  const [startDate, setStartDate] = useState(initialPeriod.start);
  const [endDate, setEndDate] = useState(initialPeriod.end);
  const [sortOrder, setSortOrder] = useState<OrderSort>("created_desc");
  const [offset, setOffset] = useState(0);
  // The typed text and the search actually applied (on submit, not per keystroke).
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [searchHint, setSearchHint] = useState("");
  const focusPagination = useRef(false);
  const paginationRef = useRef<HTMLElement>(null);
  // Phones only: the custom range and sort fold behind one toggle so the
  // first sale isn't pushed below the fold by five rows of controls.
  const [showMoreFilters, setShowMoreFilters] = useState(false);

  const hasActiveFilter = statusFilter !== undefined || startDate !== "" || endDate !== "" || search !== "";

  // Cached + deduped via react-query: navigating away and back within the
  // stale window reuses the result instead of re-hitting the backend.
  const filters: OrderFilters = {
    status: statusFilter,
    startDate: startDate || undefined,
    endDate: endDate || undefined,
    sort: sortOrder,
    search: search || undefined,
    limit: PAGE_SIZE,
    offset,
  };
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: [...ORDERS_QUERY_KEY, statusFilter, startDate, endDate, sortOrder, search, offset],
    queryFn: () => listOrders(filters),
  });

  useEffect(() => {
    if (!isPending && !isError && focusPagination.current) {
      paginationRef.current?.focus();
      focusPagination.current = false;
    }
  }, [data, isPending, isError]);

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const term = searchDraft.trim();
    if (term.length === 1) { setSearchHint(copy.orderList.searchTooShort); return; }
    setSearchHint("");
    setOffset(0);
    // A ticket can be from any day: a new search looks across all dates.
    if (term && !search) { setPeriodPreset(null); setStartDate(""); setEndDate(""); }
    setSearch(term);
  };

  const clearSearch = () => {
    setOffset(0);
    setSearch("");
    setSearchDraft("");
    setSearchHint("");
  };

  const clearFilters = () => {
    setOffset(0);
    clearSearch();
    setStatusFilter(undefined);
    setPeriodPreset(null);
    setStartDate("");
    setEndDate("");
  };

  const selectPeriod = (preset: Exclude<PeriodPreset, null>) => {
    setOffset(0);
    const range = presetRange(preset);
    setPeriodPreset(preset);
    setStartDate(range.start);
    setEndDate(range.end);
  };

  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: undefined, label: copy.orderList.allStatuses },
    { value: "completed", label: copy.orderList.filterCompleted },
    { value: "voided", label: copy.orderList.filterVoided },
  ];

  const sortedItems = data?.items ?? [];

  if (isPending) {
    return (
      <ViewLayout width="wide">
        <Skeleton className="h-8 w-48 mb-6" />
        <Skeleton className="h-12 w-full mb-4" />
        <Card>
          <CardContent className="p-6 space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </CardContent>
        </Card>
      </ViewLayout>
    );
  }

  if (isError) {
    return (
      <ViewLayout width="wide">
        <Card className="border-destructive/50">
          <CardContent className="flex items-center gap-4 p-6">
            <AlertCircle className="h-8 w-8 text-destructive shrink-0" />
            <div>
              <p className="font-medium">{copy.orderList.loadError}</p>
              <p className="text-sm text-muted-foreground">{copy.orderList.connectionHint}</p>
            </div>
            <Button
              variant="outline"
              onClick={() => void refetch()}
              className="ml-auto"
            >
              {copy.orderList.retry}
            </Button>
          </CardContent>
        </Card>
      </ViewLayout>
    );
  }

  return (
    <ViewLayout width="wide" className="animate-fade-in">
      <div className="mb-6">
        <ViewHeader
          title={copy.orderList.title}
          meta={copy.orderList.total(data?.total ?? 0)}
        />
      </div>

      <form role="search" onSubmit={submitSearch} className="mb-3 flex flex-col gap-1.5">
        <Label htmlFor="orders-search" className="text-xs">{copy.orderList.searchLabel}</Label>
        <div className="flex gap-2">
          <div className="relative flex-1 sm:max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              id="orders-search"
              type="search"
              inputMode="search"
              autoComplete="off"
              maxLength={80}
              value={searchDraft}
              placeholder={copy.orderList.searchPlaceholder}
              aria-describedby={searchHint ? "orders-search-hint" : undefined}
              onChange={(e) => { setSearchDraft(e.target.value); if (!e.target.value) clearSearch(); }}
              className="h-10 pl-9"
            />
          </div>
          <Button type="submit" variant="outline" className="h-10">{copy.orderList.searchSubmit}</Button>
          {search && (
            <Button type="button" variant="ghost" className="h-10" onClick={clearSearch} aria-label={copy.orderList.searchClear}>
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        </div>
        {searchHint && <p id="orders-search-hint" role="status" className="text-xs text-destructive-strong">{searchHint}</p>}
        {search && !startDate && !endDate && <p role="status" className="text-xs text-muted-foreground">{copy.orderList.searchAllDates}</p>}
      </form>

      {/* Filter bar */}
      <div
        className="mb-5 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end"
        aria-label={copy.orderList.filterLabel}
      >
        <SegmentedControl
          ariaLabel={copy.orderList.periodLabel}
          options={[
            { value: "today", label: "Hoy" },
            { value: "week", label: "7 días" },
            { value: "month", label: "30 días" },
          ] as const}
          value={periodPreset}
          onValueChange={selectPeriod}
          selectionMode="button"
        />
        {/* Status pills */}
        <div className="flex gap-1.5 flex-wrap">
          {statusOptions.map(({ value, label }) => (
            <button
              key={String(value)}
              type="button"
              onClick={() => { setOffset(0); setStatusFilter(value); }}
              className={cn(
                "rounded-full px-3 py-1.5 text-xs font-medium transition-colors duration-quick ease-standard",
                statusFilter === value
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "bg-background border hover:border-primary/40 text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => setShowMoreFilters((open) => !open)}
          aria-expanded={showMoreFilters}
          aria-controls="orders-more-filters"
          className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-kova-md px-1 text-sm font-medium text-kova-blue sm:hidden"
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          {showMoreFilters ? copy.orderList.fewerFilters : copy.orderList.moreFilters}
          <ChevronDown
            className={cn("h-4 w-4 transition-transform duration-quick ease-standard", showMoreFilters && "rotate-180")}
            aria-hidden="true"
          />
        </button>

        <div
          id="orders-more-filters"
          className={cn(
            "flex-col gap-3 sm:contents",
            showMoreFilters ? "flex animate-fade-in" : "hidden",
          )}
        >
        {/* Date range */}
        <div className="flex items-end gap-2 flex-1">
          <div className="space-y-1 flex-1 min-w-0">
            <Label className="text-xs" htmlFor="orders-start-date">{copy.orderList.filterStartDate}</Label>
            <Input
              id="orders-start-date"
              type="date"
              value={startDate}
              max={endDate || undefined}
              onChange={(e) => { setOffset(0); setPeriodPreset(null); setStartDate(e.target.value); }}
              className="h-9 text-sm"
            />
          </div>
          <div className="space-y-1 flex-1 min-w-0">
            <Label className="text-xs" htmlFor="orders-end-date">{copy.orderList.filterEndDate}</Label>
            <Input
              id="orders-end-date"
              type="date"
              value={endDate}
              min={startDate || undefined}
              onChange={(e) => { setOffset(0); setPeriodPreset(null); setEndDate(e.target.value); }}
              className="h-9 text-sm"
            />
          </div>
        </div>

        <div className="space-y-1 sm:w-48">
          <Label className="text-xs" htmlFor="orders-sort">
            {copy.orderList.sortLabel}
          </Label>
          <Select
            id="orders-sort"
            value={sortOrder}
            onChange={(e) => { setOffset(0); setSortOrder(e.target.value as OrderSort); }}
            aria-label={copy.orderList.sortLabel}
            className="h-9 text-sm"
          >
            <option value="created_desc">{copy.orderList.sortNewest}</option>
            <option value="created_asc">{copy.orderList.sortOldest}</option>
            <option value="amount_desc">{copy.orderList.sortAmountDesc}</option>
            <option value="amount_asc">{copy.orderList.sortAmountAsc}</option>
          </Select>
        </div>
        </div>

        {/* Clear */}
        {hasActiveFilter && (
          <Button
            variant="ghost"
            size="sm"
            onClick={clearFilters}
            className="shrink-0 gap-1.5 self-start text-muted-foreground sm:self-auto"
          >
            <X className="h-3.5 w-3.5" />
            {copy.orderList.clearFilters}
          </Button>
        )}
      </div>

      {/* Results */}
      {sortedItems.length === 0 ? (
        hasActiveFilter ? (
          <Card className="overflow-hidden">
            <CardContent className="flex flex-col items-center justify-center py-16 text-center">
              <Inbox className="h-12 w-12 text-muted-foreground/30 mb-3" />
              <p className="text-muted-foreground">{search ? copy.orderList.emptySearch(search) : copy.orderList.emptyFiltered}</p>
              <button
                type="button"
                onClick={clearFilters}
                className="mt-2 text-sm text-primary hover:underline"
              >
                {copy.orderList.clearFilters}
              </button>
            </CardContent>
          </Card>
        ) : (
          <ViewEmpty
            icon={<Inbox className="h-6 w-6" />}
            illustration="receipt"
            title={copy.orderList.empty}
            body={copy.orderList.emptyBody}
            primaryCta={{ label: copy.orderList.emptyCta, to: "/register" }}
          />
        )
      ) : (
        <Card>
          <CardContent className="p-0">
            <div className="grid gap-3 p-3 sm:hidden">
              {sortedItems.map((order) => (
                <Link
                  key={order.id}
                  to={`/orders/${order.id}`}
                  className="rounded-lg border bg-background p-3 transition-colors hover:bg-muted/40"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">
                        {new Intl.DateTimeFormat("es-MX", {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(order.created_at))}
                      </p>
                      {(order.receipt_number || order.customer_name) && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {[order.receipt_number && `${copy.orderList.folio} ${order.receipt_number}`, order.customer_name].filter(Boolean).join(" · ")}
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <StatusBadge domain="sale" value={order.status === "voided" ? "voided" : "completed"} label={order.status === "voided" ? copy.orderList.statusVoided : copy.orderList.statusCompleted} />
                        <PaymentMethodIcons methods={order.payment_methods ?? []} />
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="font-semibold tabular-nums">{formatMoney(order.total_amount)}</p>
                      <p className="mt-2 inline-flex items-center gap-1 text-xs text-primary">
                        {copy.orderList.view}
                        <ExternalLink className="h-3.5 w-3.5" />
                      </p>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-kova-border bg-kova-blue/[0.055]">
                    <th scope="col" className="text-left px-4 py-3 font-semibold">{copy.orderList.date}</th>
                    <th scope="col" className="text-left px-4 py-3 font-semibold">{copy.orderList.folio}</th>
                    <th scope="col" className="text-left px-4 py-3 font-semibold">{copy.orderList.customer}</th>
                    <th scope="col" className="text-left px-4 py-3 font-semibold">{copy.orderList.payment}</th>
                    <th scope="col" className="text-left px-4 py-3 font-semibold">{copy.orderList.status}</th>
                    <th scope="col" className="text-right px-4 py-3 font-semibold">{copy.orderList.amount}</th>
                    <th scope="col" className="px-4 py-3 w-20">
                      <span className="sr-only">Acciones</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedItems.map((order) => (
                    <tr
                      key={order.id}
                      className="border-b border-kova-border/80 transition-colors last:border-0 hover:bg-kova-mist/55"
                    >
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDateTime(order.created_at)}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs tabular-nums">{order.receipt_number ?? ""}</td>
                      <td className="px-4 py-3">{order.customer_name ?? <span className="text-muted-foreground">{copy.orderList.noCustomer}</span>}</td>
                      <td className="px-4 py-3"><PaymentMethodIcons methods={order.payment_methods ?? []} /></td>
                      <td className="px-4 py-3">
                        <StatusBadge domain="sale" value={order.status === "voided" ? "voided" : "completed"} label={order.status === "voided" ? copy.orderList.statusVoided : copy.orderList.statusCompleted} />
                      </td>
                      <td className="px-4 py-3 text-right font-semibold tabular-nums">
                        {formatMoney(order.total_amount)}
                      </td>
                      <td className="px-4 py-3">
                        <Link
                          to={`/orders/${order.id}`}
                          className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          {copy.orderList.view}
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
      {data && data.total > 0 ? (
        <nav ref={paginationRef} tabIndex={-1} aria-label="Páginas de ventas" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-kova-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kova-blue">
          <p className="text-sm text-muted-foreground" role="status">
            {sortedItems.length > 0 ? `${offset + 1}–${offset + sortedItems.length} de ${data.total} ventas` : "No hay ventas en esta página."}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" disabled={offset === 0} onClick={() => { focusPagination.current = true; setOffset(Math.max(0, offset - PAGE_SIZE)); }}>Anteriores</Button>
            <Button variant="outline" disabled={offset + PAGE_SIZE >= data.total} onClick={() => { focusPagination.current = true; setOffset(offset + PAGE_SIZE); }}>Siguientes</Button>
          </div>
        </nav>
      ) : null}
    </ViewLayout>
  );
}
