import type { ReactNode } from "react";
import { BILLING_VIEW_PERMISSION, usePermission } from "@/auth/permissions";
import { SUPPORT_EMAIL } from "@/lib/support";

// Interim while Gestión has no self-service upgrade (G-02): the Subscription page
// has no plan-change action, so the notice routes the owner to support instead.
const PLAN_UPGRADE_MAILTO = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Quiero cambiar a Plan Gestión")}`;

export function PlanFeatureNotice({ children }: { children?: ReactNode }) {
  const canViewBilling = usePermission(BILLING_VIEW_PERMISSION);
  return <aside className="rounded-kova-md border border-kova-blue/20 bg-kova-blue/5 p-4 text-sm" aria-label="Funciones del plan">
    <p>{children ?? "Tu historial se conserva. Para iniciar nuevas operaciones de este módulo necesitas el Plan Gestión."}</p>
    {canViewBilling
      ? <a className="mt-2 inline-flex min-h-11 items-center font-medium text-kova-blue underline" href={PLAN_UPGRADE_MAILTO}>Escríbenos y lo cambiamos hoy</a>
      : <p className="mt-2 text-muted-foreground">El propietario del negocio puede solicitar el cambio de plan.</p>}
  </aside>;
}
