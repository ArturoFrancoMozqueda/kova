import { Landmark } from "lucide-react";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { ViewEmpty } from "@/components/ui/view-states";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { copy } from "@/i18n/messages";

/**
 * Deposit reconciliation stays out of the product until it reads a real bank
 * statement format. Old links land here instead of on the Kova-only CSV form;
 * the API and its data are untouched.
 */
export default function ReconciliationUnavailable() {
  useDocumentTitle(copy.nav.reconciliation);
  return (
    <ViewLayout width="focused" className="space-y-5">
      <ViewHeader title={copy.nav.reconciliation} />
      <ViewEmpty
        icon={<Landmark />}
        title="Todavía no disponible"
        body="Estamos preparando la conciliación para que lea los estados de cuenta de tu banco. Mientras tanto, revisa tus cobros en Ventas y el efectivo de cada turno en Turnos."
        primaryCta={{ label: "Ver ventas", to: "/orders" }}
        secondaryCta={{ label: "Ver turnos", to: "/shifts" }}
      />
    </ViewLayout>
  );
}
