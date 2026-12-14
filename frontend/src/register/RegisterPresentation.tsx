import type { KeyboardEventHandler, ReactNode } from "react";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatMoney } from "@/orders/format";
import { avatarColorFor } from "@/lib/avatarColor";

export type RegisterProductCardProps = {
  name: string;
  price: string | number;
  image?: ReactNode;
  /**
   * Without a photo, a monogram block the size of the photo, tinted by this
   * seed (the category), keeps the grid even and lets a cashier spot a group
   * at a glance. `null` means no category: neutral ink.
   */
  accentSeed?: string | null;
  status?: { label: string; tone: "muted" | "warning" };
  quantity?: number;
  disabled?: boolean;
  onAdd?: () => void;
  onDisabledSelect?: () => void;
  ariaLabel: string;
  compact?: boolean;
  gridTile?: boolean;
};

function monogramLetters(name: string) {
  const words = name.trim().split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toLocaleUpperCase("es-MX");
}

/**
 * Decorative: the button's accessible name already carries the product name.
 * Same footprint as `RegisterProductPhoto` (80 px tall, full width) so a tile
 * without a photo lines up with its photographed neighbours instead of
 * collapsing the grid. Tinted with the category color, so a cashier still
 * spots a group at a glance; `null` (no category) stays neutral ink.
 */
function ProductMonogram({ name, seed, layout }: { name: string; seed: string | null; layout: "tile" | "row" | "responsive" }) {
  const accent = seed ? avatarColorFor(seed) : "var(--kova-ink)";
  return (
    <span aria-hidden="true" data-testid="product-monogram"
      style={{ color: accent, backgroundColor: `color-mix(in srgb, ${accent} 12%, white)` }}
      className={cn(
        "flex shrink-0 select-none items-center justify-center rounded-lg font-semibold tracking-wide",
        layout === "tile" && "h-20 w-full text-2xl",
        layout === "row" && "h-12 w-12 text-sm",
        layout === "responsive" && "h-12 w-12 text-sm sm:h-20 sm:w-full sm:text-2xl",
      )}>
      {monogramLetters(name)}
    </span>
  );
}

/** Product tile shared by the live register and the public local demo. */
export function RegisterProductCard({
  name,
  price,
  image,
  accentSeed,
  status,
  quantity,
  disabled = false,
  onAdd,
  onDisabledSelect,
  ariaLabel,
  compact = false,
  gridTile = false,
}: RegisterProductCardProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      onClick={(event) => {
        if (disabled) {
          onDisabledSelect?.();
          return;
        }
        // Safari does not focus buttons on pointer activation. Remember the
        // actual tile before a modifier dialog or sale summary takes focus.
        event.currentTarget.focus();
        onAdd?.();
      }}
      className={cn(
        // The most-tapped element in the product (~450 taps/day), so
        // duration-press: the tile must acknowledge instantly and get out of the
        // way. Properties named explicitly — transition-all here also animated
        // box-shadow spread and border-width on every hover.
        "group relative flex items-stretch gap-3 rounded-xl border bg-card p-2.5 text-left shadow-kova-card transition-[border-color,box-shadow,transform] duration-press ease-standard hover:border-primary/40 hover:shadow-kova-card-hover active:scale-[0.97]",
        gridTile && "flex-col justify-between gap-2",
        !compact && !gridTile && "sm:flex-col sm:justify-between sm:gap-0 sm:p-3",
        disabled && "cursor-not-allowed opacity-60 hover:border-border hover:shadow-kova-card active:scale-100",
      )}
    >
      <div className={cn("flex flex-1 min-w-0 items-center gap-3", gridTile && "flex-col items-stretch gap-2", !compact && !gridTile && "sm:block sm:space-y-2")}>
        {image ?? (accentSeed !== undefined
          ? <ProductMonogram name={name} seed={accentSeed} layout={gridTile ? "tile" : compact ? "row" : "responsive"} />
          : null)}
        <div className="flex min-w-0 flex-1 items-start justify-between gap-1">
          <p className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-snug transition-colors group-hover:text-primary">
            {name}
          </p>
          {status ? (
            <span className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
              status.tone === "warning" ? "bg-warning/15 text-warning-foreground" : "bg-muted text-muted-foreground",
            )}>
              {status.label}
            </span>
          ) : null}
        </div>
      </div>
      <div className={cn("flex shrink-0 items-center gap-2", gridTile && "flex-wrap justify-between", !compact && !gridTile && "sm:mt-3 sm:justify-between")}>
        <span className="tabular-nums text-base font-bold text-primary">{formatMoney(price)}</span>
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-primary opacity-70 transition-opacity lg:opacity-0 lg:group-hover:opacity-100">
          <Plus className="h-3.5 w-3.5" />
        </span>
      </div>
      {quantity ? (
        // key={quantity} restarts kv-count-pop on every increment — this is the
        // only feedback a cashier gets when re-adding a product already in the
        // cart, since that path just bumps a number.
        <span
          key={quantity}
          className="kv-count-pop absolute right-2 top-2 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-primary-foreground tabular-nums"
        >
          {quantity}
        </span>
      ) : null}
    </button>
  );
}

export type RegisterPaymentOption<T extends string> = {
  value: T;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onDisabledSelect?: () => void;
};

export function RegisterPaymentMethodSelector<T extends string>({
  value,
  options,
  onChange,
  label,
  compact = false,
  labelledBy,
  onKeyDown,
}: {
  value: T;
  options: readonly RegisterPaymentOption<T>[];
  onChange: (value: T) => void;
  label: string;
  compact?: boolean;
  labelledBy?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}) {
  return (
    <div
      className="grid grid-cols-3 gap-2"
      role="radiogroup"
      tabIndex={-1}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            data-radio-value={option.value}
            tabIndex={selected ? 0 : -1}
            aria-checked={selected}
            aria-disabled={option.disabled || undefined}
            onClick={() => option.disabled ? option.onDisabledSelect?.() : onChange(option.value)}
            className={cn(
              // The selected state adds shadow-sm, and transition-all was
              // animating it alongside border-width — so picking a payment method
              // visibly smeared. Naming the properties makes it read faster.
              "flex flex-col items-center justify-center gap-1.5 rounded-xl border-2 px-2 text-xs font-medium transition-[border-color,background-color,color,box-shadow] duration-quick ease-standard",
              compact ? "min-h-10 py-1.5" : "min-h-[60px] py-3",
              option.disabled
                ? "cursor-not-allowed border-kova-border bg-muted/40 text-muted-foreground/50"
                : selected
                  ? "border-kova-blue bg-kova-blue/5 text-kova-blue shadow-sm"
                  : "border-kova-border text-kova-muted hover:border-kova-blue/40 hover:text-kova-ink",
            )}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
