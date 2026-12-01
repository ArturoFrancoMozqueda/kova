import type { LucideIcon } from "lucide-react";
import { Banknote, Building2, CreditCard, Wallet } from "lucide-react";
import { copy } from "@/i18n/messages";
import { cn } from "@/lib/utils";

// Same icons Caja uses when the cashier picks how the customer pays.
const METHOD_ICONS: Record<string, LucideIcon> = {
  cash: Banknote,
  bank_transfer: Building2,
  manual_card: CreditCard,
};

const METHOD_LABELS: Record<string, string> = copy.refundModal.paymentMethods;

export function paymentMethodLabel(method: string) {
  return METHOD_LABELS[method] ?? copy.orderList.paymentUnknown;
}

/** How a sale was paid, as icons with a text equivalent. Empty when nothing was recorded. */
export function PaymentMethodIcons({ methods, className }: { methods: string[]; className?: string }) {
  if (methods.length === 0) return null;
  const labels = methods.map(paymentMethodLabel);
  return (
    <span role="img" aria-label={`${copy.orderList.payment}: ${labels.join(", ")}`} className={cn("inline-flex items-center gap-1", className)}>
      {methods.map((method, index) => {
        const Icon = METHOD_ICONS[method] ?? Wallet;
        return (
          <span key={method} title={labels[index]} aria-hidden="true"
            className="flex h-7 w-7 items-center justify-center rounded-full bg-kova-mist text-kova-ink">
            <Icon className="h-3.5 w-3.5" />
          </span>
        );
      })}
    </span>
  );
}
