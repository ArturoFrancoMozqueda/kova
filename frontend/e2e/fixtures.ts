import { expect, test as base, type Page } from "@playwright/test";

type GuardFixtures = {
  apiRequestGuard: void;
};

const SHARED_BACKGROUND_ALLOWLIST = [
  // Legacy-backend compatibility scenarios exercise the existing individual
  // reads. The overview's normal path has its own explicit browser scenario.
  { method: "GET", path: /^\/api\/v1\/reports\/dashboard$/, status: 404 },
  { method: "POST", path: /^\/api\/v1\/auth\/refresh$/, status: 401 },
  { method: "POST", path: /^\/api\/v1\/telemetry\/events\/anonymous\/session$/, status: 202 },
  { method: "POST", path: /^\/api\/v1\/telemetry\/events$/, status: 202 },
  { method: "GET", path: /^\/api\/v1\/settings\/(receipt|business-profile)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/billing\/subscription$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/catalog\/(products|categories|modifier-groups)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/reports\/(sales-by-hour|sales-summary|business-story|branches)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/customers$/, status: 503 },
  // Reward discovery is an optional read added to client-aware register and
  // loyalty screens. Existing scenarios exercise its unavailable state; reward
  // stories override it explicitly. Mutating endpoints remain strictly mocked.
  { method: "GET", path: /^\/api\/v1\/loyalty\/rewards(?:\/offer)?$/, status: 503 },
  // Public enrollment has its own owner opt-in. Legacy loyalty stories verify
  // unavailable settings; enrollment stories supply their explicit policy.
  { method: "GET", path: /^\/api\/v1\/loyalty\/enrollment-policy$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/branches\/transfers$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/inventory\/(stock|low-stock)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/inventory\/(velocity|movements)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/(onboarding\/state|employees|shifts)$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/shifts\/current$/, status: 503 },
  { method: "GET", path: /^\/api\/v1\/orders\/[^/]+\/receipt$/, status: 503 },
] as const;

/**
 * Mocked browser scenarios must declare every API request with page.route().
 * Playwright resolves routes in reverse registration order, so scenario mocks
 * registered by a test take precedence over this fallback. Anything that
 * reaches the fallback is an accidental call to Vite's local API proxy and
 * must fail the test instead of disappearing as a swallowed ECONNREFUSED.
 */
export const test = base.extend<GuardFixtures>({
  apiRequestGuard: [
    async ({ page }, use) => {
      const unexpected: string[] = [];
      const guardEnabled =
        process.env.PLAYWRIGHT_SUITE !== "production-smoke" &&
        process.env.KOVA_INTEGRATION !== "1";

      if (guardEnabled) {
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const pathname = new URL(request.url()).pathname;
          // Existing stories keep the explicitly confirmed Standard offer. Tiered
          // stories override this public endpoint with their authoritative catalog.
          if (request.method() === "GET" && pathname === "/api/v1/billing/plans") {
            await route.fulfill({ json: { tiered_pricing_enabled: false, available_plans: [{
              code: "standard", name: "Plan Standard", amount_minor_units: 29900, currency: "MXN", interval: "month",
              tax_inclusive: null, features: ["pos", "inventory", "sales_reports", "public_catalog", "purchasing", "advanced_reports", "loyalty", "customer_orders", "quotes"], limits: { product_image_bytes: null },
            }] } });
            return;
          }
          // Branch discovery is shared by every authenticated screen. Scenarios
          // that exercise it override this typed, empty background response.
          if (request.method() === "GET" && pathname === "/api/v1/branches") {
            await route.fulfill({ json: [] });
            return;
          }
          // The product form discovers preparation stations (Barra, Cocina). Queue
          // scenarios override this route; others keep a business without stations.
          if (request.method() === "GET" && pathname === "/api/v1/prep-stations") {
            await route.fulfill({ json: [] });
            return;
          }
          // Quick cashier switch (ADR-048): by default this browser is not an enabled
          // counter device and nobody has a PIN. Quick-switch scenarios override these.
          if (request.method() === "GET" && pathname === "/api/v1/auth/pin/people") {
            await route.fulfill({ status: 401, json: { detail: "Este dispositivo no tiene activado el cambio rápido de cajero." } });
            return;
          }
          if (request.method() === "GET" && pathname === "/api/v1/employees/pins") {
            await route.fulfill({ json: [] });
            return;
          }
          // Register/settings discover an optional drawer. Hardware scenarios
          // override this exact route; other stories exercise the disabled default.
          if (request.method() === "GET" && pathname === "/api/v1/hardware/drawer") {
            await route.fulfill({ json: { configured: false, online: false, auto_open: false } });
            return;
          }
          // The shell now discovers the server-controlled assistant cohort.
          // Other scenarios keep the production default (all capabilities off);
          // assistant scenarios override this exact route with explicit gates.
          if (request.method() === "GET" && pathname === "/api/v1/assistant/capabilities") {
            await route.fulfill({ json: {
              enabled: false, inference_ready: false, configuration: false,
              documents: false, email: false, role: "owner",
            } });
            return;
          }
          // The sidebar looks up channel availability for administrators. WhatsApp
          // scenarios override this exact read with their own eligible branch.
          if (request.method() === "GET" && pathname === "/api/v1/messaging/readiness") {
            await route.fulfill({ json: {
              provider: "whatsapp_cloud_api", status: "not_connected", setup_status: "setup_required",
              account_mode: "not_verified", business_app_implies_cloud_api: false,
              send_enabled: false, webhook_enabled: false, tenant_mapping_verified: false,
              signup_available: false, supported_message_types: ["text", "template"], checklist: [],
            } });
            return;
          }
          // The sidebar names the fiscal destination after the CFDI connection
          // ("Solicitudes de factura" only when connected). Fiscal scenarios override it.
          if (request.method() === "GET" && pathname === "/api/v1/integrations/readiness") {
            await route.fulfill({ json: {
              cfdi_status: "not_connected", terminal_status: "not_connected", can_issue_cfdi: false,
              can_charge_terminal: false, issuer: null, validation_scope: "format_only",
            } });
            return;
          }
          if (request.method() === "GET" && pathname === "/api/v1/loyalty/program") {
            await route.fulfill({ json: { business_name: "Negocio de prueba", policy: { enabled: false, spend_amount: null, points_per_step: null, version: 0 }, reward: null, enrollment: { enabled: false, version: 0 }, appearance: { color: "#0F1117", use_business_logo: true, version: 0, logo_url: null } } }); return;
          }
          if (request.method() === "GET" && ["/api/v1/appointments/calendar", "/api/v1/appointments/services"].includes(pathname)) {
            await route.fulfill({ json: { items: [], has_more: false } }); return;
          }
          if (request.method() === "GET" && pathname === "/api/v1/appointments/booking-page") {
            await route.fulfill({ json: { enabled: false, version: 0, horizon_days: 30, notice_minutes: 120, slot_minutes: 15, manage_cutoff_hours: 24, share_path: null } }); return;
          }
          const sharedBackground = SHARED_BACKGROUND_ALLOWLIST.find(
            (entry) => entry.method === request.method() && entry.path.test(pathname),
          );
          if (sharedBackground) {
            await route.fulfill({ status: sharedBackground.status });
            return;
          }
          unexpected.push(`${request.method()} ${request.url()}`);
          await route.fulfill({
            status: 599,
            contentType: "application/json",
            body: JSON.stringify({ detail: "Unexpected API request in mocked E2E scenario" }),
          });
        });
      }

      await use();

      expect(
        unexpected,
        `Unexpected API requests were not mocked:\n${unexpected.join("\n")}`,
      ).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
export type { Page };
