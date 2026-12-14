import { avatarColorFor } from "@/lib/avatarColor";
import { cn } from "@/lib/utils";

/**
 * Placeholder for a product without a photo: its initials tinted by its
 * category, the same treatment Caja uses (`RegisterPresentation`), so a
 * product reads the same on every surface. `null` (no category) stays neutral.
 */
export function productMonogramLetters(name: string): string {
  const words = name.trim().split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toLocaleUpperCase("es-MX");
}

export function productMonogramAccent(seed: string | null | undefined): string {
  return seed ? avatarColorFor(seed) : "var(--kova-ink)";
}

/** Decorative: the surrounding control or text already names the product. */
export function ProductMonogram({ name, seed, className }: { name: string; seed: string | null | undefined; className?: string }) {
  const accent = productMonogramAccent(seed);
  return (
    <span aria-hidden="true" data-testid="product-monogram"
      // Text a shade darker than the tint so initials keep AA contrast (4.5:1).
      style={{ color: `color-mix(in srgb, ${accent} 70%, black)`, backgroundColor: `color-mix(in srgb, ${accent} 12%, white)` }}
      className={cn("flex shrink-0 select-none items-center justify-center font-semibold tracking-wide", className)}>
      {productMonogramLetters(name)}
    </span>
  );
}
