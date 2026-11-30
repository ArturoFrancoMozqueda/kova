import { getActiveBranchId } from "@/branches/activeBranch";
import { CSRF_HEADER, csrfHeaders } from "@/lib/csrf";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { getReceiptSettings } from "@/settings/api";
import {
  clearErrorReportingIdentity,
  setErrorReportingIdentity,
} from "@/observability/errorReporting";
import { ApiError, getSession, logout as apiLogout, refreshSession } from "./api";
import { normalizeFeatureFlags, type FeatureFlags } from "./featureFlags";
import { setActiveOfflineTenant } from "@/offline/activeTenant";
import { captureApiRequestId, clearLatestRequestId } from "@/lib/supportContext";
import { queryClient } from "@/lib/queryClient";
import { OFFLINE_ACCESS_MAX_AGE_MS } from "@/offline/accessPolicy";
import type { CommercialAccess } from "./types";
import { setReportsCacheIdentity } from "@/reports/api";
import { setBillingCacheIdentity } from "@/billing/api";
import { commercialPlanIdentity } from "@/billing/entitlements";
import {
  announceSessionChange,
  clearLogoutPending,
  hasLogoutPending,
  markLogoutPending,
  onSessionChange,
} from "./sessionCoordination";

export type AuthUser = {
  id: string;
  email: string;
  tenant_id: string;
  role: string;
  /** Unverified accounts can sign in and operate the register, but cannot start
   * a subscription. Optional so a session probe served by an older backend
   * reads as verified instead of nagging a confirmed account. */
  email_verified?: boolean;
};

export type AuthState =
  | { status: "loading" }
  | { status: "unauthenticated" }
  | {
      status: "unavailable";
      reason:
        | "network"
        | "offline_access_expired"
        | "offline_not_prepared"
        | "offline_logout_storage";
    }
  | {
      status: "authenticated";
      user: AuthUser;
      tenantId: string;
      tenantName: string;
      tenantLogoUrl: string | null;
      featureFlags: FeatureFlags;
      sessionMode: "online" | "offline";
      commercialAccess?: CommercialAccess;
      /** "pin": a quick cashier PIN session; administration asks for the password. */
      authMethod?: "password" | "pin";
      /** Set when this browser is enabled for the quick cashier switch. */
      quickSwitchDevice?: { id: string; name: string } | null;
    };

type AuthContextValue = {
  state: AuthState;
  logout: () => Promise<void>;
  refresh: () => Promise<AuthState>;
  setTenantLogoUrl: (logoUrl: string | null) => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

async function clearLocalIdentityData(): Promise<void> {
  const [{ clearCatalogCache }, { clearCustomerOrderCache }, { clearOfflineAccess }] =
    await Promise.all([
      import("../offline/catalogCache"),
      import("../customerOrders/cache"),
      import("../offline/offlineAccess"),
    ]);
  // Start every erasure before awaiting the aggregate so a failure in one
  // store does not prevent best-effort cleanup of the others.
  await Promise.all([
    clearCatalogCache(),
    clearCustomerOrderCache(),
    clearOfflineAccess(),
  ]);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const stateRef = useRef<AuthState>(state);
  const mounted = useRef(true);
  const refreshEpoch = useRef(0);
  const refreshPromise = useRef<Promise<boolean> | null>(null);
  const initialProbeStarted = useRef(false);
  const identityChangePending = useRef(false);
  // A prepared offline identity can ring local sales, but cannot synchronize
  // until the server has revalidated its session. Publishing the tenant only
  // then also wakes the worker after a cold-offline reload and reconnect.
  const syncTenantId = state.status === "authenticated" && state.sessionMode === "online"
    && state.commercialAccess?.allowed !== false ? state.tenantId : null;

  const applyState = useCallback((next: AuthState) => {
    const cacheIdentity = next.status === "authenticated" && next.sessionMode === "online"
      ? { tenantId: next.tenantId, userId: next.user.id, role: next.user.role,
        ...(commercialPlanIdentity(next.commercialAccess) ? { commercialPlan: commercialPlanIdentity(next.commercialAccess) } : {}) }
      : null;
    setReportsCacheIdentity(next.status === "authenticated" && next.commercialAccess?.allowed === false ? null : cacheIdentity);
    const previous = stateRef.current;
    if (previous.status === "authenticated" && next.status === "authenticated"
      && previous.commercialAccess?.allowed !== next.commercialAccess?.allowed) {
      setBillingCacheIdentity(null);
    }
    setBillingCacheIdentity(cacheIdentity);
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      refreshEpoch.current += 1;
      initialProbeStarted.current = false;
      setReportsCacheIdentity(null);
      setBillingCacheIdentity(null);
    };
  }, []);

  useEffect(() => {
    setActiveOfflineTenant(syncTenantId);
    clearLatestRequestId();
    return () => {
      setActiveOfflineTenant(null);
      clearLatestRequestId();
    };
  }, [syncTenantId]);

  // Session probes and API retries must share the same single-use cookie
  // rotation. Separate flights can log out a tab whose other request won.
  const refreshSessionOnce = useCallback(() => {
    if (!refreshPromise.current) {
      const pending = refreshSession().finally(() => {
        if (refreshPromise.current === pending) refreshPromise.current = null;
      });
      refreshPromise.current = pending;
    }
    return refreshPromise.current;
  }, []);

  const refreshInternal = useCallback(async (
    allowOfflineFallback: boolean,
    preserveCurrentOnUnavailable = false,
  ): Promise<AuthState> => {
    const epoch = ++refreshEpoch.current;
    const isCurrent = () => mounted.current && refreshEpoch.current === epoch;
    const commit = (next: AuthState) => {
      if (isCurrent()) {
        identityChangePending.current = false;
        applyState(next);
      }
      return stateRef.current;
    };
    if (!isCurrent()) return stateRef.current;
    if (hasLogoutPending()) {
      let serverSessionCleared = false;
      try {
        await apiLogout();
        serverSessionCleared = true;
      } catch {
        // Keep local access closed. The marker retries revocation after the
        // next successful login/network opportunity.
      }
      if (!isCurrent()) return stateRef.current;
      try {
        await clearLocalIdentityData();
      } catch {
        // The durable logout marker remains set. Do not read the cached
        // identity again until its stores can be erased successfully.
        if (!isCurrent()) return stateRef.current;
        clearErrorReportingIdentity();
        return commit({ status: "unavailable", reason: "offline_logout_storage" });
      }
      if (!isCurrent()) return stateRef.current;
      if (serverSessionCleared) clearLogoutPending();
      clearErrorReportingIdentity();
      return commit({ status: "unauthenticated" });
    }
    const unavailable = async (error: unknown): Promise<AuthState> => {
      if (!isCurrent()) return stateRef.current;
      if (preserveCurrentOnUnavailable && stateRef.current.status === "authenticated") {
        return stateRef.current;
      }
      const networkUnavailable = !(error instanceof ApiError);
      if (allowOfflineFallback && networkUnavailable) {
        const { readPreparedOfflineAccess } = await import("../offline/offlineAccess");
        if (!isCurrent()) return stateRef.current;
        const cached = await readPreparedOfflineAccess().catch(() => ({ status: "missing" as const }));
        if (!isCurrent()) return stateRef.current;
        if (cached.status === "ready") {
          const next: AuthState = {
            status: "authenticated",
            user: { ...cached.snapshot.user, email: "" },
            tenantId: cached.snapshot.tenant_id,
            tenantName: cached.snapshot.tenant_name,
            tenantLogoUrl: null,
            featureFlags: normalizeFeatureFlags(cached.snapshot.feature_flags),
            sessionMode: "offline",
            commercialAccess: cached.snapshot.commercial_access ? {
              ...cached.snapshot.commercial_access,
              valid_until: cached.snapshot.expires_at,
            } : undefined,
          };
          clearErrorReportingIdentity();
          return commit(next);
        }
        return commit({
          status: "unavailable",
          reason: cached.status === "expired"
            ? "offline_access_expired"
            : cached.status === "not_prepared"
              ? "offline_not_prepared"
              : "network",
        });
      }
      clearErrorReportingIdentity();
      return commit({ status: "unavailable", reason: "network" });
    };

    let session;
    try {
      session = await getSession();
    } catch (error) {
      return unavailable(error);
    }
    if (!isCurrent()) return stateRef.current;
    // The access_token JWT has a short TTL (15 min). If it has expired
    // mid-session, /auth/session returns { authenticated: false } but the
    // refresh_token cookie is still valid. Try a single refresh before
    // declaring the user logged out — fixes BUG-005 (session loss between
    // /reports and /settings after a few minutes of activity).
    if (session && !session.authenticated) {
      let refreshed: boolean;
      try {
        refreshed = await refreshSessionOnce();
      } catch (error) {
        return unavailable(error);
      }
      if (!isCurrent()) return stateRef.current;
      if (refreshed) {
        try {
          session = await getSession();
        } catch (error) {
          return unavailable(error);
        }
        if (!isCurrent()) return stateRef.current;
      }
    }

    if (!session.authenticated) {
      await import("../offline/offlineAccess")
        .then(({ clearOfflineAccess }) => isCurrent() ? clearOfflineAccess() : undefined)
        .catch(() => undefined);
      if (!isCurrent()) return stateRef.current;
      clearErrorReportingIdentity();
      const next: AuthState = { status: "unauthenticated" };
      return commit(next);
    }
    setErrorReportingIdentity(session.user);
    const access = session.commercial_access;
    const serverDeadline = Date.parse(access?.valid_until ?? "");
    const commercialAccess = access?.allowed
      ? Number.isFinite(serverDeadline) && serverDeadline > Date.now()
        ? { ...access, valid_until: new Date(Math.min(serverDeadline, Date.now() + OFFLINE_ACCESS_MAX_AGE_MS)).toISOString() }
        : { allowed: false, reason: "verification_required", valid_until: null }
      : access;
    const next: AuthState = {
      status: "authenticated",
      user: session.user,
      tenantId: session.tenant_id,
      tenantName: session.tenant_name,
      tenantLogoUrl: null,
      featureFlags: normalizeFeatureFlags(session.feature_flags),
      sessionMode: "online",
      commercialAccess,
      authMethod: session.auth_method === "pin" ? "pin" : "password",
      quickSwitchDevice: session.quick_switch_device ?? null,
    };
    const previous = stateRef.current;
    if (
      previous.status === "authenticated" &&
      (previous.tenantId !== session.tenant_id || previous.user.id !== session.user.id || previous.user.role !== session.user.role
        || (previous.authMethod ?? "password") !== (session.auth_method === "pin" ? "pin" : "password")
        || commercialAccess?.allowed === false
        || commercialPlanIdentity(previous.commercialAccess) !== commercialPlanIdentity(commercialAccess))
    ) {
      queryClient.clear();
    }
    await import("../offline/offlineAccess")
      .then(({ cacheVerifiedOfflineAccess }) => isCurrent() ? cacheVerifiedOfflineAccess({
        tenant_id: session.tenant_id,
        tenant_name: session.tenant_name,
        user: session.user,
        feature_flags: session.feature_flags,
        commercial_access: session.commercial_access,
      }) : undefined)
      .catch(() => undefined);
    if (!isCurrent()) return stateRef.current;
    commit(next);

    // Branding should not delay the authenticated shell. Load it after the
    // session is ready and only apply it if this is still the active tenant.
    if (commercialAccess?.allowed !== false) void getReceiptSettings()
      .then((settings) => {
        const current = stateRef.current;
        if (!isCurrent() || current.status !== "authenticated"
          || current.tenantId !== session.tenant_id || current.user.id !== session.user.id
          || current.user.role !== session.user.role) return;
        const branded = { ...current, tenantLogoUrl: settings.logo_url };
        stateRef.current = branded;
        setState(branded);
      })
      .catch(() => undefined);
    return next;
  }, [applyState, refreshSessionOnce]);

  const refresh = useCallback(() => refreshInternal(true), [refreshInternal]);

  // An already-open register must stop at its server-granted billing deadline,
  // including when the device loses connectivity without a focus event.
  useEffect(() => {
    if (state.status !== "authenticated" || !state.commercialAccess?.allowed) return;
    const deadline = Date.parse(state.commercialAccess.valid_until ?? "");
    const delay = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
    const timer = window.setTimeout(() => {
      const current = stateRef.current;
      if (current.status !== "authenticated") return;
      applyState({ ...current, commercialAccess: { allowed: false, reason: "verification_required", valid_until: null } });
      queryClient.clear();
      void import("../offline/offlineAccess").then(({ clearOfflineAccess }) => clearOfflineAccess()).catch(() => undefined);
      void refreshInternal(true);
    }, Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [state, applyState, refreshInternal]);

  const setTenantLogoUrl = useCallback((logoUrl: string | null) => {
    const current = stateRef.current;
    if (!mounted.current || current.status !== "authenticated") return;
    const next = { ...current, tenantLogoUrl: logoUrl };
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    if (state.status === "authenticated") return;
    const publicAuthRoutes = new Set(["/login", "/signup", "/verify-email"]);
    if (publicAuthRoutes.has(location.pathname)) {
      if (state.status !== "unauthenticated") applyState({ status: "unauthenticated" });
      return;
    }
    if (state.status === "loading" && !initialProbeStarted.current) {
      initialProbeStarted.current = true;
      void refresh();
    }
  }, [applyState, location.pathname, refresh, state.status]);

  // Login/logout cookies are shared by every tab. Suspend this tab's old
  // tenant immediately, then accept only a fresh server probe. The offline
  // fallback is deliberately disabled for this path: another tab just told us
  // the shared cookie identity may have changed.
  useEffect(() => onSessionChange(() => {
    if (stateRef.current.status !== "authenticated") return;
    identityChangePending.current = true;
    refreshEpoch.current += 1;
    applyState({ status: "loading" });
    setActiveOfflineTenant(null);
    queryClient.clear();
    void refreshInternal(false);
  }), [applyState, refreshInternal]);

  useEffect(() => {
    let pending: { epoch: number; request: Promise<AuthState> } | null = null;
    const revalidate = () => {
      if (stateRef.current.status !== "authenticated") return;
      // Browsers commonly emit focus, visibilitychange and online together.
      // Share that verification while it is current; explicit refresh/logout
      // or a cross-tab identity change still supersedes it through the epoch.
      if (pending?.epoch === refreshEpoch.current) return;
      // Keep the current form mounted while the probe is pending. Every
      // mutation still carries its expected identity, so the server blocks a
      // stale tab even during this small focus/reconnect window.
      const request = refreshInternal(false, true);
      const verification = { epoch: refreshEpoch.current, request };
      pending = verification;
      const completed = () => {
        if (pending === verification) pending = null;
      };
      void request.then(completed, completed);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") revalidate();
    };
    window.addEventListener("online", revalidate);
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", revalidate);
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshInternal]);

  // Global 401 interceptor: when an API call comes back unauthorized,
  // try to refresh the session once and retry the original request.
  // Skipped for auth endpoints themselves to avoid recursive loops.
  useEffect(() => {
    const originalFetch = window.fetch.bind(window);

    const authPaths = new Set([
      "/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/logout",
      "/api/v1/auth/session", "/api/v1/auth/signup",
    ]);

    window.fetch = async (input, init) => {
      const rawUrl = input instanceof Request ? input.url : input.toString();
      const url = new URL(rawUrl, document.baseURI);
      const isApiRequest = url.origin === window.location.origin && url.pathname.startsWith("/api/");
      const skipAuth = authPaths.has(url.pathname.replace(/\/+$/, ""));
      // An explicit stream override cannot be reused after fetch consumes it.
      // Preserve its unauthorized response for the caller instead of replaying
      // an exhausted stream. Normal JSON/Request bodies remain replayable.
      const oneShotBody = typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream;
      const canRetry = isApiRequest && !skipAuth && !oneShotBody;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const unsafeApiRequest = isApiRequest && ["POST", "PUT", "PATCH", "DELETE"].includes(method) && !skipAuth;
      let requestInit = init;
      if (unsafeApiRequest) {
        if (identityChangePending.current) {
          throw new TypeError("La sesión cambió. Kova está verificando el negocio activo.");
        }
        const identity = stateRef.current;
        if (identity.status === "authenticated" && identity.sessionMode === "offline") {
          throw new TypeError("La sesión debe validarse en línea antes de enviar cambios.");
        }
        if (identity.status === "authenticated") {
          const headers = new Headers(input instanceof Request ? input.headers : undefined);
          new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
          // A view may have captured its identity before a session change. Keep
          // that expectation so the server rejects the stale request with 409.
          if (!headers.has("X-Kova-Expected-Tenant")) headers.set("X-Kova-Expected-Tenant", identity.tenantId);
          if (!headers.has("X-Kova-Expected-User")) headers.set("X-Kova-Expected-User", identity.user.id);
          requestInit = { ...init, headers };
        }
      }

      const activeIdentity = stateRef.current;
      if (isApiRequest && url.pathname.startsWith("/api/v1/") && !url.pathname.startsWith("/api/v1/auth/") && activeIdentity.status === "authenticated") {
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(requestInit?.headers).forEach((value, key) => headers.set(key, value));
        if (!headers.has("X-Kova-Branch")) {
          headers.set("X-Kova-Branch", getActiveBranchId(activeIdentity.tenantId, activeIdentity.user.id));
        }
        requestInit = { ...requestInit, headers };
      }
      // fetch consumes a Request's body. Retain a fresh stream for the single
      // unauthorized retry instead of submitting an already consumed Request.
      // clone() keeps the original abort signal's propagation semantics.
      const retryInput = canRetry && input instanceof Request ? input.clone() : input;
      const response = await originalFetch(input, requestInit);
      captureApiRequestId(input, response);
      const revokeCommercialAccess = (result: Response) => {
        if (!isApiRequest || result.status !== 402 || skipAuth
          || url.pathname.startsWith("/api/v1/billing/")) return;
        const current = stateRef.current;
        if (current.status === "authenticated" && activeIdentity.status === "authenticated"
          && current.tenantId === activeIdentity.tenantId && current.user.id === activeIdentity.user.id
          && current.user.role === activeIdentity.user.role && current.commercialAccess?.allowed !== false
          && current.commercialAccess === activeIdentity.commercialAccess) {
          refreshEpoch.current += 1;
          applyState({ ...current, commercialAccess: { allowed: false, reason: "payment_required", valid_until: null } });
          queryClient.clear();
          void import("../offline/offlineAccess").then(({ clearOfflineAccess }) => clearOfflineAccess()).catch(() => undefined);
        }
      };
      revokeCommercialAccess(response);
      if (isApiRequest && response.headers.get("X-Kova-Identity-Mismatch") === "true") {
        identityChangePending.current = true;
        refreshEpoch.current += 1;
        applyState({ status: "loading" });
        setActiveOfflineTenant(null);
        queryClient.clear();
        void refreshInternal(false);
        throw new TypeError("La sesión cambió. Kova está verificando el negocio activo.");
      }
      if (response.status !== 401) return response;
      if (!canRetry) return response;

      const ok = await refreshSessionOnce();
      if (!ok) return response;
      const currentIdentity = stateRef.current;
      // A rotation that finishes after logout or an identity change must not
      // replay the previous identity's request.
      if (!mounted.current || identityChangePending.current || hasLogoutPending()
        || (activeIdentity.status === "authenticated" && (
          currentIdentity.status !== "authenticated"
          || currentIdentity.tenantId !== activeIdentity.tenantId
          || currentIdentity.user.id !== activeIdentity.user.id
          || currentIdentity.user.role !== activeIdentity.user.role
        ))) return response;
      // Refresh rotates the readable CSRF cookie as well as the HttpOnly
      // credentials. Keep the original payload/identity/idempotency, but echo
      // the current cookie so a renewed write does not fail CSRF validation.
      let retryInit = requestInit;
      if (unsafeApiRequest) {
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(requestInit?.headers).forEach((value, key) => headers.set(key, value));
        headers.delete(CSRF_HEADER);
        new Headers(csrfHeaders(method)).forEach((value, key) => headers.set(key, value));
        retryInit = { ...requestInit, headers };
      }
      const retriedResponse = await originalFetch(retryInput, retryInit);
      captureApiRequestId(input, retriedResponse);
      revokeCommercialAccess(retriedResponse);
      return retriedResponse;
    };

    return () => {
      window.fetch = originalFetch;
    };
  }, [applyState, refreshInternal, refreshSessionOnce]);

  const logout = useCallback(async () => {
    refreshEpoch.current += 1;
    identityChangePending.current = true;
    markLogoutPending();
    try {
      await clearLocalIdentityData();
    } catch (error) {
      // Never claim logout on a shared device while a verified identity can
      // still be reopened from durable storage. The current tab stays in its
      // existing state and the operator gets an explicit retry message.
      identityChangePending.current = false;
      throw error;
    }
    try {
      await apiLogout();
      clearLogoutPending();
    } catch {
      // Offline logout must still remove locally cached access on a shared
      // device. The marker prevents a later reload from trusting old cookies
      // and retries server revocation when the network is available.
    }
    clearLatestRequestId();
    clearErrorReportingIdentity();
    queryClient.clear();
    identityChangePending.current = false;
    applyState({ status: "unauthenticated" });
    announceSessionChange();
  }, [applyState]);

  return (
    <AuthContext.Provider value={{ state, logout, refresh, setTenantLogoUrl }}>
      {/* Discard view snapshots and drafts between identities/permission roles.
          Connectivity and branding updates keep the same identity's work. */}
      <Fragment key={state.status === "authenticated"
        ? JSON.stringify([state.tenantId, state.user.id, state.user.role, state.authMethod ?? "password"])
        : "anonymous"}>
        {children}
      </Fragment>
    </AuthContext.Provider>
  );
}

export function useAuthContext(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuthContext must be used within AuthProvider");
  return ctx;
}

/** Auth state when it happens to be available, `null` otherwise.
 *
 * For views that only *decorate* with identity — showing a verification notice,
 * disabling a paid CTA — rather than depending on it. Those should degrade, not
 * crash, when rendered outside a provider (isolated tests, storybook-style
 * previews). Anything that gates access must keep using `useAuthContext`. */
export function useOptionalAuthContext(): AuthContextValue | null {
  return useContext(AuthContext);
}
