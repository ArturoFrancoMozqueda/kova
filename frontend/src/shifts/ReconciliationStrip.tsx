import type { Shift } from "./types";
import { formatShiftDateTime, localizeReconciliationStatus } from "./format";
import { formatMoney } from "@/orders/format";
import { cn } from "@/lib/utils";

type Status = NonNullable<Shift["reconciliation_status"]>;

const TONE: Record<Status, string> = {
  balanced: "bg-kova-growth",
  overage: "bg-warning",
  shortage: "bg-destructive",
};

/**
 * One square per recent corte, oldest to newest, colored by how the drawer
 * closed. Lets an owner see at a glance whether cortes usually cuadran.
 * Only the shifts already listed below; the label says how many.
 */
export function ReconciliationStrip({ shifts }: { shifts: Shift[] }) {
  const reconciled = shifts.filter(
    (shift): shift is Shift & { reconciliation_status: Status } => shift.reconciliation_status != null,
  );
  if (reconciled.length === 0) return null;
  const counts = { balanced: 0, overage: 0, shortage: 0 } satisfies Record<Status, number>;
  for (const shift of reconciled) counts[shift.reconciliation_status] += 1;
  const ordered = [...reconciled].reverse();
  const summary = (Object.keys(counts) as Status[])
    .filter(status => counts[status] > 0)
    .map(status => `${localizeReconciliationStatus(status)} ${counts[status]}`)
    .join(", ");
  return (
    <div className="mb-4 rounded-kova-md border border-kova-border bg-kova-mist/40 p-3">
      <p className="text-xs font-medium text-kova-muted">Últimos {reconciled.length} cortes</p>
      <div role="img" aria-label={`Últimos ${reconciled.length} cortes: ${summary}`}
        className="mt-2 flex flex-wrap items-center gap-1.5">
        {ordered.map(shift => (
          <span key={shift.id} aria-hidden="true"
            title={`${formatShiftDateTime(shift.opened_at)} · ${localizeReconciliationStatus(shift.reconciliation_status)}${
              shift.variance_amount != null && Number(shift.variance_amount) !== 0 ? ` ${formatMoney(shift.variance_amount)}` : ""}`}
            className={cn("h-4 w-4 rounded-[4px]", TONE[shift.reconciliation_status])} />
        ))}
      </div>
      <ul aria-hidden="true" className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-kova-muted">
        {(Object.keys(counts) as Status[]).map(status => (
          <li key={status} className="inline-flex items-center gap-1">
            <span className={cn("h-2 w-2 rounded-full", TONE[status])} />
            {localizeReconciliationStatus(status)} <span className="tabular-nums text-kova-ink">{counts[status]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
