import React from "react";
import ReactDOM from "react-dom/client";
import { inject as injectAnalytics } from "@vercel/analytics";
import { injectSpeedInsights } from "@vercel/speed-insights";
import { registerSW } from "virtual:pwa-register";
import App, { PRERENDERED_ROUTES } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { isPrivateCustomerPage, redactCardTelemetry } from "./observability/cardPrivacy";
import {
  announcePwaUpdateAvailable,
  forceReload,
  requestPwaReload,
  runPwaUpdateAtSafePoint,
  safelyUpdateServiceWorker,
} from "./pwaUpdate";
// Self-hosted variable fonts. Bundled by Vite and precached by the PWA
// (workbox globPatterns includes woff2), so the brand font works offline too.
import "@fontsource-variable/inter";
import "@fontsource-variable/bricolage-grotesque/wght.css";
import "./styles.css";
import { installThermalPrinting } from "./lib/thermalPrint";

installThermalPrinting(window);

// Independent acquisition and real-user performance sources. The project has
// both products enabled in Vercel; the official packages receive Vercel's
// deployment-specific endpoints at build time and follow SPA navigation. Keep
// local development and tests free of observability traffic. Cloudflare builds
// use the existing zone's Web Analytics beacon instead of Vercel-only endpoints.
if (import.meta.env.PROD && import.meta.env.VITE_HOSTING_PROVIDER !== "cloudflare") {
  const beforeSend = <T extends { url: string }>(event: T) =>
    isPrivateCustomerPage(new URL(event.url, window.location.origin).pathname) ? null : redactCardTelemetry(event);
  injectAnalytics({ framework: "vite", beforeSend });
  injectSpeedInsights({ framework: "vite", beforeSend });
}

// One-shot version probe at boot. Fetches the deploy-time version.json
// (NetworkOnly via the SW runtime route) and compares to the hash baked into
// this bundle. If they differ, the user is running stale JS served by the
// previous SW — unregister it, wipe caches, and reload.
async function checkVersionAndReloadIfStale() {
  try {
    const res = await fetch("/version.json", { cache: "no-store" });
    if (!res.ok) return;
    const data = (await res.json()) as { hash?: string };
    if (!data?.hash || data.hash === __BUILD_HASH__) return;
    runPwaUpdateAtSafePoint(async () => {
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      await forceReload();
    });
  } catch {
    // network errors are non-fatal — we'll just check again next boot
  }
}
void checkVersionAndReloadIfStale();

/* ── Service worker ──────────────────────────────────────────────────────── */

// Marketing/legal/auth pages a first-time visitor lands on. Registering the SW
// there immediately makes every casual visitor precache the entire POS app
// (~1.5 MB of chunks and fonts), competing with the landing's own resources.
// Mirror of vite.config.ts navigateFallbackDenylist + the legal/showcase
// routes: keep the two lists in sync.
const PUBLIC_VISITOR_PATHS = [
  "/login",
  "/signup",
  "/verify-email",
  "/accept-invite",
  "/forgot-password",
  "/reset-password",
  "/privacy",
  "/terms",
  "/seguridad",
  "/cookies",
  "/kova-showcase-video",
  "/lealtad",
  "/seguimiento",
];

function normalizePath(pathname: string): string {
  return pathname !== "/" && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function isPublicVisitorPath(pathname: string): boolean {
  const path = normalizePath(pathname);
  return path === "/" || PUBLIC_VISITOR_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

let swStarted = false;
function startServiceWorker() {
  if (swStarted) return;
  swStarted = true;

  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh: announcePwaUpdateAvailable,
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;
      const checkForUpdate = () => {
        safelyUpdateServiceWorker(() => registration.update());
      };
      checkForUpdate();
      window.setInterval(checkForUpdate, 60 * 60 * 1000);
    },
  });

  window.addEventListener("pos:pwa-apply-update", () => {
    runPwaUpdateAtSafePoint(() => updateSW(true));
  });
}

// App routes register immediately (offline-first POS depends on the SW).
// Public marketing routes defer registration until the visitor interacts or
// the browser goes idle, so the app precache never competes with the landing's
// first paint. Any navigation into the app implies an interaction first, so
// the SW is always registered by the time it matters.
function scheduleServiceWorker() {
  // Public customer pages resolve current data online. Opening a menu or card
  // should not precache the entire merchant POS.
  if (isPrivateCustomerPage(window.location.pathname) || window.location.pathname.startsWith("/catalogo/")) return;
  if (!("serviceWorker" in navigator)) return;
  if (!isPublicVisitorPath(window.location.pathname)) {
    startServiceWorker();
    return;
  }

  const start = () => {
    window.removeEventListener("pointerdown", start);
    window.removeEventListener("keydown", start);
    startServiceWorker();
  };
  window.addEventListener("pointerdown", start, { once: true });
  window.addEventListener("keydown", start, { once: true });
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(start, { timeout: 8000 });
  } else {
    window.setTimeout(start, 8000);
  }
}
scheduleServiceWorker();

// Fallback: if the new SW activates via clientsClaim before we hooked
// updatefound, reload on controller change. Only fire when an existing
// controller is being replaced — not on the first install of a fresh page,
// which would cause an unexpected reload loop in tests and on first visit.
if ("serviceWorker" in navigator) {
  const hadInitialController = navigator.serviceWorker.controller !== null;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadInitialController) return;
    requestPwaReload();
  });
}

/* ── Error reporting ─────────────────────────────────────────────────────── */

// Sentry is deliberately NOT imported statically: @sentry/react adds ~90 KB to
// the eager vendor chunk. Importing the module runs its top-level init; errors
// raised before then are queued by observability/errorReporting.ts (which
// loads the same module on demand).
if (import.meta.env.VITE_SENTRY_DSN) {
  const initSentry = () => void import("./observability/sentry");
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(initSentry, { timeout: 5000 });
  } else {
    window.setTimeout(initSentry, 5000);
  }
}

/* ── React boot: hydrate prerendered HTML, client-render everything else ─── */

const app = (
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

const rootEl = document.getElementById("root")!;
const preloadRoute = PRERENDERED_ROUTES[normalizePath(window.location.pathname)];

if (preloadRoute && rootEl.hasChildNodes()) {
  // scripts/prerender.mjs shipped this page with real HTML. Load the route's
  // chunk first (lazyWithPreload → the route won't suspend), then hydrate, so
  // the prerendered content is adopted in place instead of being wiped and
  // re-rendered through the Suspense fallback.
  preloadRoute().then(
    () => ReactDOM.hydrateRoot(rootEl, app),
    () => ReactDOM.createRoot(rootEl).render(app),
  );
} else {
  ReactDOM.createRoot(rootEl).render(app);
}
