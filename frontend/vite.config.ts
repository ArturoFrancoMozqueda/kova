/// <reference types="vitest/config" />
import path from "path";
import fs from "fs";
import crypto from "crypto";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { frontendSentryDefines } from "./sentry-config";

// Build hash used by the runtime version-check in main.tsx to detect stale
// bundles. Prefers the CI-provided commit SHA so all assets of a given deploy
// share the same hash; falls back to a random value for local builds.
const BUILD_HASH =
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
  process.env.GITHUB_SHA?.slice(0, 12) ||
  process.env.COMMIT_SHA?.slice(0, 12) ||
  crypto.randomBytes(6).toString("hex");

// Writes dist/version.json after the bundle finishes, so the running client
// can fetch it (cache: no-store) and compare to its embedded __BUILD_HASH__.
function versionFilePlugin(): Plugin {
  return {
    name: "kova-version-file",
    apply: "build",
    closeBundle() {
      const outDir = path.resolve(__dirname, "dist");
      if (!fs.existsSync(outDir)) return;
      fs.writeFileSync(
        path.join(outDir, "version.json"),
        JSON.stringify({ hash: BUILD_HASH }) + "\n",
      );
    },
  };
}

// `vite preview` normally falls every client-side route back to dist/index.html.
// Kova deliberately prerenders that file as the public landing, while Vercel
// routes authenticated paths to the separate, empty app shell. Reproduce that
// routing locally so preview E2E exercises the artifact that production serves
// instead of hydrating landing markup at /dashboard, /orders, etc.
function productionPreviewRoutesPlugin(): Plugin {
  const prerenderedRoutes = new Map([
    ["/", "/index.html"],
    ["/privacy", "/privacy/index.html"],
    ["/terms", "/terms/index.html"],
    ["/seguridad", "/seguridad/index.html"],
    ["/cookies", "/cookies/index.html"],
  ]);

  return {
    name: "kova-production-preview-routes",
    configurePreviewServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.method !== "GET" && request.method !== "HEAD") return next();
        const current = new URL(request.url ?? "/", "http://kova.local");
        const pathname = current.pathname.length > 1
          ? current.pathname.replace(/\/$/, "")
          : current.pathname;
        const prerendered = prerenderedRoutes.get(pathname);
        if (prerendered) {
          request.url = `${prerendered}${current.search}`;
          return next();
        }
        if (
          pathname.startsWith("/api/") ||
          pathname.startsWith("/_vercel/") ||
          path.posix.extname(pathname)
        ) {
          return next();
        }
        request.url = `/app-shell.html${current.search}`;
        return next();
      });
    },
  };
}

export default defineConfig({
  define: {
    __BUILD_HASH__: JSON.stringify(BUILD_HASH),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  plugins: [
    {
      name: "kova-sentry-config",
      config(_config, { mode }) {
        return { define: frontendSentryDefines(loadEnv(mode, __dirname, "VITE_SENTRY_")) };
      },
    },
    react(),
    versionFilePlugin(),
    productionPreviewRoutesPlugin(),
    VitePWA({
      registerType: "prompt",
      devOptions: { enabled: false },
      manifest: {
        name: "Kova",
        short_name: "Kova",
        description: "Caja, inventario y análisis para tu negocio",
        lang: "es-MX",
        theme_color: "#0F1117",
        background_color: "#F5F6FA",
        display: "standalone",
        start_url: "/register",
        // PNG generados desde pwa-512.svg con scripts/generate-pwa-icons.mjs.
        icons: [
          { src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          { src: "/icons/pwa-512.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
        ],
        shortcuts: [
          { name: "Caja", short_name: "Caja", url: "/register", icons: [{ src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png" }] },
          { name: "Ventas", short_name: "Ventas", url: "/orders", icons: [{ src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png" }] },
          { name: "Panel", short_name: "Panel", url: "/dashboard", icons: [{ src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png" }] },
        ],
        screenshots: [
          { src: "/showcase/current/register.jpg", sizes: "2160x1350", type: "image/jpeg", form_factor: "wide", label: "Caja de Kova en computadora" },
          { src: "/showcase/current/mobile/register.jpg", sizes: "585x1266", type: "image/jpeg", form_factor: "narrow", label: "Caja de Kova en celular" },
        ],
      },
      workbox: {
        // App shell (HTML + hashed assets) is precached so authenticated POS
        // routes work offline-first. Marketing/auth routes are excluded from the
        // navigation fallback below — they always hit the network, so pricing
        // and landing copy can never be served stale.
        globPatterns: ["**/*.{js,css,html,ico,png,svg,woff2}"],
        // Kova's audience is es-MX: the latin(-ext) subsets cover all real
        // usage (unicode-range still lets a browser fetch the rest over the
        // network in the rare case it needs them). OG images only matter to
        // social crawlers, never to the app. Keeping these out of the precache
        // saves ~360 KB per install.
        globIgnores: [
          "**/*cyrillic*.woff2",
          "**/*greek*.woff2",
          "**/*vietnamese*.woff2",
          "**/og-image*.png",
          // Landing-only screenshots and demo product photos do not support
          // offline POS. Avoid downloading them on every app install/update.
          "**/showcase/**",
        ],
        // The SPA navigation fallback is the EMPTY app-shell, not the
        // prerendered index.html (which is now the landing). app-shell.html is
        // written by scripts/prerender.mjs after this build, so add it to the
        // precache manifest explicitly (globPatterns ran before it existed).
        navigateFallback: "app-shell.html",
        additionalManifestEntries: [{ url: "app-shell.html", revision: BUILD_HASH }],
        navigateFallbackDenylist: [
          /^\/$/,
          /^\/login/,
          /^\/signup/,
          /^\/verify-email/,
          /^\/accept-invite/,
          /^\/forgot-password/,
          /^\/reset-password/,
          /^\/billing/,
          /^\/seguridad/,
          /^\/privacy/,
          /^\/terms/,
          /^\/cookies/,
          /^\/reservar\//,
          /^\/lealtad(?:[/?]|$)/,
          /^\/seguimiento(?:[/?]|$)/,
          /^\/catalogo\//,
          /^\/api\//,
        ],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: false,
        runtimeCaching: [
          {
            urlPattern: /^\/api\//,
            handler: "NetworkOnly",
          },
          {
            // Version probe must always hit the network so we can detect stale
            // bundles after a deploy.
            urlPattern: /\/version\.json$/,
            handler: "NetworkOnly",
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    host: true,
    proxy: {
      "/api": {
        // Defaults to localhost for native `npm run dev`; docker-compose.yml
        // overrides this to the "backend" service name for container-to-
        // container networking (localhost inside the frontend container is
        // the container itself, not the backend service).
        target: process.env.VITE_API_BASE_URL || "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {
      "/api": {
        target: process.env.VITE_API_BASE_URL || "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  build: {
    // Emit dist/.vite/manifest.json so scripts/prerender.mjs can resolve each
    // prerendered route's hashed chunks and inject modulepreload links.
    manifest: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          // The global companion must not pull the response parser into every
          // app/landing load. Match Markdown and its parser dependencies before
          // the generic React/vendor rules; AnswerContent imports this lazily.
          if (/node_modules\/(?:react-markdown|remark-[^/]+|rehype-[^/]+|micromark[^/]*|mdast-[^/]+|hast-[^/]+|unist-[^/]+|vfile[^/]*|unified|bail|ccount|character-[^/]+|comma-separated-tokens|decode-named-character-reference|devlop|html-url-attributes|longest-streak|markdown-table|parse-entities|property-information|space-separated-tokens|stringify-entities|style-to-js|style-to-object|trim-lines|trough|zwitch)\//.test(id)) {
            return "vendor-assistant-markdown";
          }
          // Recharts and its transitive deps (react-redux, react-is, d3-*, ...) must be
          // matched before the generic "react" rule below, otherwise the substring match
          // pulls them into the eager vendor-react chunk and they load on every route.
          // This chunk is only imported by the lazy /reports route, so it loads on demand.
          if (
            /recharts|victory-vendor|d3-|react-smooth|react-redux|@reduxjs|reselect|immer|use-sync-external-store|es-toolkit|decimal\.js-light|eventemitter3|react-is/.test(
              id,
            )
          ) {
            return "vendor-charts";
          }
          // Sentry is only reached via dynamic import (observability/
          // errorReporting.ts + idle init in main.tsx). Must be matched before
          // the generic "react" rule below: "@sentry/react" contains "react",
          // and landing in the eager vendor-react chunk would drag the whole
          // Sentry graph back into every first load.
          if (id.includes("@sentry")) return "vendor-observability";
          if (id.includes("react") || id.includes("react-router-dom")) return "vendor-react";
          if (id.includes("dexie")) return "vendor-offline";
          if (id.includes("lucide-react")) return "vendor-icons";
          if (
            id.includes("class-variance-authority") ||
            id.includes("clsx") ||
            id.includes("tailwind-merge")
          ) {
            return "vendor-ui";
          }
          return "vendor";
        },
      },
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    fileParallelism: false,
    exclude: ["node_modules", "dist", "e2e", "scripts/**/*.test.mjs"],
  },
});
