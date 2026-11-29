// Mesas: open a tab on a free table, add what it orders, send it to preparation and
// reach its charge screen, without horizontal scroll on a phone or a desktop.
import { expect, test } from "./fixtures";
import { markFirstUseToursSeen } from "./helpers";

type Page = import("@playwright/test").Page;
type Route = import("@playwright/test").Route;

const OUT = process.env.QA_OUT;
const latte = {
  id: "latte", tenant_id: "tenant-1", category_id: null, name: "Latte", sku: "LAT-1", price_amount: "55.00",
  track_inventory: false, is_active: true, is_sellable: true, modifier_groups: [],
};

type Tab = Record<string, unknown> & { id: string; version: number; items: Record<string, unknown>[] };

function mockDining(page: Page) {
  const tables = [
    { id: "t1", name: "Mesa 1", position: 0 },
    { id: "t2", name: "Terraza 2", position: 1 },
  ];
  let tab: Tab | null = null;
  const body = (current: Tab) => {
    const total = current.items.reduce((sum, item) => sum + Number(item.line_total_amount), 0);
    return {
      ...current,
      total_amount: total.toFixed(2),
      unsent_count: current.items.filter((item) => item.round_number === null).length,
    };
  };
  const json = (route: Route, value: unknown, status = 200) => route.fulfill({ status, json: value });
  return Promise.all([
    page.route("**/api/v1/dining-floor", (route) => json(route, {
      tables: tables.map((table) => ({ ...table, tab: tab && tab.table_id === table.id ? body(tab) : null })),
      generated_at: new Date().toISOString(),
    })),
    page.route("**/api/v1/catalog/products", (route) => json(route, [latte])),
    page.route("**/api/v1/open-tabs", (route) => {
      tab = {
        id: "tab-1", table_id: "t1", table_name: "Mesa 1", status: "open", version: 1,
        opened_at: new Date().toISOString(), closed_at: null, sale_order_id: null, items: [],
        preparing_count: 0, ready_count: 0,
      };
      return json(route, body(tab));
    }),
    page.route("**/api/v1/open-tabs/tab-1", (route) => json(route, tab ? body(tab) : null, tab ? 200 : 404)),
    page.route("**/api/v1/open-tabs/tab-1/items", (route) => {
      const request = route.request().postDataJSON() as { items: { quantity: number }[] };
      expect(route.request().headers()["idempotency-key"]).toBeTruthy();
      tab = { ...tab!, version: tab!.version + 1, items: [...tab!.items, ...request.items.map((item, index) => ({
        id: `item-${tab!.items.length + index}`, product_id: "latte", product_name: "Latte", quantity: item.quantity,
        unit_price_amount: "55.00", line_total_amount: (55 * item.quantity).toFixed(2), modifiers: [], note: null,
        round_number: null, added_at: new Date().toISOString(),
      }))] };
      return json(route, body(tab), 201);
    }),
    page.route("**/api/v1/open-tabs/tab-1/send", (route) => {
      tab = { ...tab!, version: tab!.version + 1, preparing_count: 1, items: tab!.items.map((item) => ({ ...item, round_number: 1 })) };
      return json(route, body(tab));
    }),
    page.route("**/api/v1/shifts/current", (route) => json(route, { id: "shift-1", status: "open", opening_cash_amount: "100.00" })),
  ]);
}

async function shell(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await markFirstUseToursSeen(page);
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: {
    authenticated: true, tenant_id: "tenant-1", tenant_name: "Café del Patio",
    user: { id: "u1", email: "caja@example.invalid", role: "cashier", tenant_id: "tenant-1" }, feature_flags: {},
  } }));
  await page.route("**/api/v1/billing/subscription", (route) => route.fulfill({ json: {
    subscription: { status: "active" }, access: { allowed: true, reason: "active", trialing: false },
  } }));
}

const noHorizontalScroll = (page: Page) =>
  expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

for (const width of [390, 1440]) {
  test(`a table orders, sends to preparation and goes to its charge at ${width}px`, async ({ page }) => {
    await shell(page, width);
    await mockDining(page);
    await page.goto("/mesas");
    await expect(page.getByRole("heading", { name: "Mesas" })).toBeVisible();
    await expect(page.getByText("0 de 2 ocupadas.", { exact: false })).toBeVisible();
    await noHorizontalScroll(page);
    if (OUT) await page.screenshot({ path: `${OUT}/mesas-floor-${width}.png`, fullPage: true });

    await page.getByRole("button", { name: /Mesa 1/ }).click();
    const panel = page.getByRole("region", { name: "Cuenta de Mesa 1" });
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: /Latte/ }).click();
    await panel.getByRole("button", { name: "Una Latte más" }).click();
    await panel.getByRole("button", { name: /Agregar a Mesa 1/ }).click();
    await expect(panel.getByText("Por enviar a preparación")).toBeVisible();
    await panel.getByRole("button", { name: /Enviar a preparación \(1\)/ }).click();
    await expect(panel.getByText("Ronda 1")).toBeVisible();
    await noHorizontalScroll(page);
    if (OUT) await page.screenshot({ path: `${OUT}/mesas-tab-${width}.png`, fullPage: true });

    await panel.getByRole("link", { name: /Cobrar/ }).click();
    await expect(page.getByText("Caja · Mesa 1")).toBeVisible();
    await expect(page.getByRole("button", { name: /Cobrar .*110\.00/ })).toBeVisible();
    await noHorizontalScroll(page);
    if (OUT) await page.screenshot({ path: `${OUT}/mesas-checkout-${width}.png`, fullPage: true });
  });
}
