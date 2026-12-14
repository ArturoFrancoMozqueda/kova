import type { ReactNode } from "react";

/**
 * Standard header for a top-level view: optional uppercase-ish eyebrow, a
 * tight-tracked h1, an optional right-aligned actions slot (filters, buttons,
 * a whole form), and an optional small meta line below (e.g. timezone).
 *
 * Extracted from Reportes so every tab leads with the same anatomy. `actions`
 * is rendered as-is (no wrapper) so callers keep full control of its layout —
 * the row aligns items to the baseline and pushes actions to the right on `sm+`.
 */
export function ViewHeader({
  eyebrow,
  title,
  actions,
  meta,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          {eyebrow ? (
            <p className="mb-1 text-sm font-medium text-kova-blue">{eyebrow}</p>
          ) : null}
          <h1 className="font-display text-3xl font-semibold leading-tight tracking-tight text-kova-ink lg:text-[2rem]">{title}</h1>
        </div>
        {actions}
      </div>
      {meta ? <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{meta}</p> : null}
    </div>
  );
}
