import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Relative to the Vitest root (frontend/); see motion.test.ts for why not `?raw`.
const css = readFileSync("src/styles.css", "utf8");

const hexTokens = new Map(
  [...css.matchAll(/--kova-([a-z-]+): #([0-9A-Fa-f]{6});/g)].map(match => [match[1]!, match[2]!]),
);
const rgbTokens = new Map(
  [...css.matchAll(/--kova-([a-z-]+)-rgb: (\d+) (\d+) (\d+);/g)]
    .map(match => [match[1]!, [match[2], match[3], match[4]].map(Number)]),
);
const tailwindConfig = readFileSync("tailwind.config.js", "utf8");
const kovaBlock = tailwindConfig.match(/kova: \{([^}]*)\}/)?.[1] ?? "";
const tailwindKova = Object.fromEntries(
  [...kovaBlock.matchAll(/"?([a-z-]+)"?: "([^"]+)"/g)].map(match => [match[1]!, match[2]!]),
);

it("keeps every Kova color's RGB channels equal to its hex token", () => {
  expect(rgbTokens.size).toBeGreaterThan(0);
  for (const [name, channels] of rgbTokens) {
    const hex = hexTokens.get(name);
    expect(hex, `--kova-${name} hex token`).toBeDefined();
    expect(channels).toEqual([0, 2, 4].map(offset => parseInt(hex!.slice(offset, offset + 2), 16)));
  }
});

it("lets Tailwind opacity modifiers work on every Kova color", () => {
  // `bg-kova-blue/10` only produces CSS when the color accepts <alpha-value>;
  // a bare var(--kova-blue) silently drops every such class.
  expect(Object.keys(tailwindKova).length).toBeGreaterThan(0);
  for (const [name, value] of Object.entries(tailwindKova)) {
    expect(value, name).toBe(`rgb(var(--kova-${name}-rgb) / <alpha-value>)`);
    expect(rgbTokens.has(name), `--kova-${name}-rgb`).toBe(true);
  }
});
