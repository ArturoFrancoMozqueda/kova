// Quick cashier switch: on an enabled counter device sign-in starts with "¿Quién vende?",
// a person enters with their PIN and lands in Caja; "Tu PIN" lets each person set their own.
import { expect, test } from "./fixtures";
import { markFirstUseToursSeen } from "./helpers";

type Page = import("@playwright/test").Page;

const OUT = process.env.QA_OUT;
const people = {
  tenant_name: "Café del Patio", device_name: "Caja mostrador",
  people: [
    { membership_id: "m-ana", display_name: "Ana", role: "cashier", locked: false },
    { membership_id: "m-lupita", display_name: "Lupita", role: "owner", locked: false },
  ],
};

async function device(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await markFirstUseToursSeen(page);
  let signedIn = false;
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: signedIn ? {
    authenticated: true, tenant_id: "tenant-1", tenant_name: "Café del Patio",
    user: { id: "u-ana", email: "ana@example.invalid", role: "cashier", tenant_id: "tenant-1" }, feature_flags: {},
    auth_method: "pin", quick_switch_device: { id: "d1", name: "Caja mostrador" },
  } : { authenticated: false } }));
  await page.route("**/api/v1/auth/pin/people", (route) => route.fulfill({ json: people }));
  await page.route("**/api/v1/auth/pin/login", (route) => {
    const body = route.request().postDataJSON() as { membership_id: string; pin: string };
    if (body.pin !== "2580") return route.fulfill({ status: 401, json: { detail: "El PIN no es correcto." } });
    signedIn = true;
    return route.fulfill({ json: { message: "Logged in." } });
  });
  await page.route("**/api/v1/billing/subscription", (route) => route.fulfill({ json: {
    subscription: { status: "active" }, access: { allowed: true, reason: "active", trialing: false },
  } }));
  await page.route("**/api/v1/catalog/products", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/catalog/categories", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/inventory/stock", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/shifts/current", (route) => route.fulfill({ json: null }));
  await page.route("**/api/v1/auth/pin", (route) => route.fulfill({ json: { has_pin: true, display_name: "Ana" } }));
}

const noHorizontalScroll = (page: Page) =>
  expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

for (const width of [390, 1440]) {
  test(`a person enters with their PIN on the counter device at ${width}px`, async ({ page }) => {
    await device(page, width);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "¿Quién vende?" })).toBeVisible();
    await noHorizontalScroll(page);
    if (OUT) await page.screenshot({ path: `${OUT}/quick-switch-people-${width}.png`, fullPage: true });

    await page.getByRole("button", { name: /Ana/ }).click();
    await expect(page.getByRole("heading", { name: "Hola, Ana" })).toBeVisible();
    for (const digit of ["1", "1", "1", "2"]) await page.getByRole("button", { name: digit, exact: true }).click();
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page.getByText("El PIN no es correcto.")).toBeVisible();
    if (OUT) await page.screenshot({ path: `${OUT}/quick-switch-pin-${width}.png`, fullPage: true });

    await page.keyboard.type("2580");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/register/);
    await page.goto("/cambio-rapido");
    await expect(page.getByText(/Entraste con PIN/)).toBeVisible();
    await noHorizontalScroll(page);
    if (OUT) await page.screenshot({ path: `${OUT}/quick-switch-settings-${width}.png`, fullPage: true });
  });
}
