import { lazy, Suspense } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider } from "./auth/AuthContext";
import RequireAuth from "./auth/RequireAuth";
import { ToastProvider } from "./components/ui/toast";
import { RouteFallback } from "./components/ui/route-fallback";
import PWAUpdatePrompt from "./components/PWAUpdatePrompt";
import { lazyWithPreload } from "./lib/lazyWithPreload";
import { queryClient } from "./lib/queryClient";
import RouteIndexing from "./seo/RouteIndexing";

const AuthView = lazy(() => import("./auth/AuthView"));
const LoginEntry = lazy(() => import("./auth/LoginEntry"));
const ForgotPasswordView = lazy(() => import("./auth/ForgotPasswordView"));
const ResetPasswordView = lazy(() => import("./auth/ResetPasswordView"));
const VerifyEmailView = lazy(() => import("./auth/VerifyEmailView"));
const AcceptInviteView = lazy(() => import("./auth/AcceptInviteView"));
const BillingView = lazy(() => import("./billing/BillingView"));
const CustomersView = lazy(() => import("./customers/CustomersView").then(module => ({ default: module.CustomersView })));
const AutomationsView = lazy(() => import("./automations/AutomationsView"));
const CrmView = lazy(() => import("./crm/CrmView"));
const QuotesView = lazy(() => import("./quotes/QuotesView"));
const ReconciliationView = lazy(() => import("./reconciliation/ReconciliationUnavailable"));
const ReplenishmentView = lazy(() => import("./replenishment/ReplenishmentView"));
const StorefrontView = lazy(() => import("./storefront/StorefrontView"));
const CatalogPublishView = lazy(() => import("./storefront/CatalogPublishView"));
const InboxView = lazy(() => import("./messaging/InboxView"));
const CommercialRequestsView = lazy(() => import("./crm/CommercialRequestsView"));
const FollowupsView = lazy(() => import("./crm/FollowupsView"));
const ChannelsView = lazy(() => import("./messaging/ChannelsView"));
const PurchasingView = lazy(() => import("./purchasing/PurchasingView"));
const IntegrationsView = lazy(() => import("./integrations/IntegrationsPage").then(module => ({ default: module.IntegrationsPage })));
const CatalogView = lazy(() => import("./catalog/CatalogView"));
const DashboardView = lazy(() => import("./dashboard/DashboardView"));
const InventoryView = lazy(() => import("./inventory/InventoryView"));
const ExpensesView = lazy(() => import("./expenses/ExpensesView"));
const CustomerOrderDetailView = lazy(() => import("./customerOrders/CustomerOrderDetailView"));
const CustomerOrderFormView = lazy(() => import("./customerOrders/CustomerOrderFormView"));
const CustomerOrderListView = lazy(() => import("./customerOrders/CustomerOrderListView"));
const PrepQueueView = lazy(() => import("./prep/PrepQueueView"));
const TablesView = lazy(() => import("./dining/TablesView"));
const QuickSwitchSettingsView = lazy(() => import("./auth/QuickSwitchSettingsView"));
const CouponsView = lazy(() => import("./coupons/CouponsView"));
const OrderDetail = lazy(() => import("./orders/OrderDetail"));
const OrderListView = lazy(() => import("./orders/OrderListView"));
const SyncQueueView = lazy(() => import("./offline/SyncQueueView"));
const RegisterView = lazy(() => import("./register/RegisterView"));
const ReportsView = lazy(() => import("./reports/ReportsView"));
const AssistantView = lazy(() => import("./assistant/AssistantView"));
const SettingsView = lazy(() => import("./settings/SettingsView"));
const ShiftView = lazy(() => import("./shifts/ShiftView"));
const AppointmentsView = lazy(() => import("./appointments/AppointmentsView"));
const LoyaltyView = lazy(() => import("./loyalty/LoyaltyView"));
const PublicBookingView = lazy(() => import("./bookings/PublicBookingView"));
const ManageBookingView = lazy(() => import("./bookings/ManageBookingView"));
const ManageTableView = lazy(() => import("./bookings/ManageTableView"));
const LoyaltyCardView = lazy(() => import("./loyaltyCard/LoyaltyCardView"));
const OrderTrackingView = lazy(() => import("./orderTracking/OrderTrackingView"));
const ServiceCasesView = lazy(() => import("./serviceCases/ServiceCasesView"));
const OperationsQueueView = lazy(() => import("./operationsQueue/OperationsQueueView"));
const AppShell = lazy(() => import("./layout/AppShell"));
// Prerendered routes use lazyWithPreload: after preload() their first render
// never suspends, which hydrateRoot (main.tsx) and renderToString
// (entry-prerender.tsx) both require to emit/adopt real content instead of the
// Suspense fallback.
const Home = lazyWithPreload(() => import("./routes/Home"));
const LegalPage = lazyWithPreload(() => import("./routes/LegalPage"));
const KovaShowcaseVideo = lazy(() => import("./routes/KovaShowcaseVideo"));
const LogoPreview = lazy(() => import("./routes/LogoPreview"));
const ComponentsPreview = lazy(() => import("./routes/ComponentsPreview"));
const IntroPreview = lazy(() => import("./routes/dev/IntroPreview"));
const InternalOpsRoot = lazy(() => import("./internal-ops/InternalOpsRoot"));
const NotFound = lazy(() => import("./routes/NotFound"));

// Routes that scripts/prerender.mjs writes as static HTML. main.tsx hydrates
// them (after preloading the matching chunk) instead of client-rendering from
// scratch; entry-prerender.tsx awaits the same preload before renderToString.
export const PRERENDERED_ROUTES: Record<string, () => Promise<void>> = {
  "/": () => Home.preload(),
  "/privacy": () => LegalPage.preload(),
  "/terms": () => LegalPage.preload(),
  "/seguridad": () => LegalPage.preload(),
  "/cookies": () => LegalPage.preload(),
};

/**
 * Everything inside the router. Shared verbatim between the client app
 * (BrowserRouter, below) and the build-time prerender (StaticRouter in
 * entry-prerender.tsx) so the server HTML and the hydrating client render the
 * exact same tree — including the Suspense boundary markers.
 */
export function AppRoutes() {
  return (
    <>
    <RouteIndexing />
    {/* The update belongs to this device, so it survives identity remounts. */}
    <PWAUpdatePrompt />
    <AuthProvider>
      <ToastProvider>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            {/* Public */}
            <Route path="/login" element={<LoginEntry />} />
            <Route path="/signup" element={<AuthView mode="signup" />} />
            <Route path="/forgot-password" element={<ForgotPasswordView />} />
            <Route path="/reset-password" element={<ResetPasswordView />} />
            <Route path="/verify-email" element={<VerifyEmailView />} />
            <Route path="/accept-invite" element={<AcceptInviteView />} />

            <Route path="/" element={<Home />} />
            <Route path="/catalogo/:token" element={<StorefrontView />} />
            <Route path="/reservar/gestionar" element={<ManageBookingView />} />
            <Route path="/reservar/mesa" element={<ManageTableView />} />
            <Route path="/reservar/:token" element={<PublicBookingView />} />
            <Route path="/lealtad" element={<LoyaltyCardView />} />
            <Route path="/seguimiento" element={<OrderTrackingView />} />
            {/* Marketing showcase for local video export only; never published. */}
            {import.meta.env.DEV ? (
              <Route path="/kova-showcase-video" element={<KovaShowcaseVideo />} />
            ) : null}
            <Route path="/privacy" element={<LegalPage variant="privacy" />} />
            <Route path="/terms" element={<LegalPage variant="terms" />} />
            <Route path="/seguridad" element={<LegalPage variant="security" />} />
            <Route path="/cookies" element={<LegalPage variant="cookies" />} />

            {import.meta.env.DEV ? (
              <Route path="/dev/logo-preview" element={<LogoPreview />} />
            ) : null}
            {import.meta.env.DEV ? (
              <Route path="/dev/components-preview" element={<ComponentsPreview />} />
            ) : null}
            {import.meta.env.DEV ? (
              <Route path="/dev/intro-preview" element={<IntroPreview />} />
            ) : null}

            {/* Protected */}
            <Route
              element={
                <Suspense fallback={<RouteFallback />}>
                  <RequireAuth>
                    <AppShell />
                  </RequireAuth>
                </Suspense>
              }
            >
              <Route path="/dashboard" element={<DashboardView />} />
              <Route path="/register" element={<RegisterView />} />
              <Route path="/catalog" element={<CatalogView />} />
              <Route path="/customers" element={<CustomersView />} />
              <Route path="/automations" element={<AutomationsView />} />
              <Route path="/crm" element={<CrmView />} />
              <Route path="/inbox" element={<InboxView />} />
              <Route path="/commercial-requests" element={<CommercialRequestsView />} />
              <Route path="/followups" element={<FollowupsView />} />
              <Route path="/service-cases" element={<ServiceCasesView />} />
              <Route path="/operations-queue" element={<OperationsQueueView />} />
              <Route path="/appointments" element={<AppointmentsView />} />
              <Route path="/loyalty" element={<LoyaltyView />} />
              <Route path="/quotes" element={<QuotesView />} />
              <Route path="/reconciliation" element={<ReconciliationView />} />
              <Route path="/replenishment" element={<ReplenishmentView />} />
              <Route path="/settings/public-catalog" element={<CatalogPublishView />} />
              <Route path="/settings/channels" element={<ChannelsView />} />
              <Route path="/purchasing" element={<PurchasingView />} />
              <Route path="/settings/integrations" element={<IntegrationsView />} />
              <Route path="/inventory" element={<InventoryView />} />
              <Route path="/expenses" element={<ExpensesView />} />
              <Route path="/preparacion" element={<PrepQueueView />} />
              <Route path="/mesas" element={<TablesView />} />
              <Route path="/cambio-rapido" element={<QuickSwitchSettingsView />} />
              <Route path="/cupones" element={<CouponsView />} />
              <Route path="/pedidos" element={<CustomerOrderListView />} />
              <Route path="/pedidos/nuevo" element={<CustomerOrderFormView />} />
              <Route path="/pedidos/:orderId" element={<CustomerOrderDetailView />} />
              <Route path="/pedidos/:orderId/editar" element={<CustomerOrderFormView />} />
              <Route path="/orders" element={<OrderListView />} />
              <Route path="/orders/:orderId" element={<OrderDetail />} />
              <Route path="/assistant" element={<AssistantView />} />
              <Route path="/reports" element={<ReportsView />} />
              <Route path="/shifts" element={<ShiftView />} />
              <Route path="/billing" element={<Navigate to="/settings/billing" replace />} />
              <Route path="/settings/billing" element={<BillingView />} />
              <Route path="/settings/billing/:returnState" element={<BillingView />} />
              <Route path="/settings/business-profile" element={<SettingsView />} />
              <Route path="/settings/branches" element={<SettingsView />} />
              <Route path="/settings/receipt" element={<SettingsView />} />
              <Route path="/settings/employees" element={<SettingsView />} />
              <Route path="/settings/fiscal" element={<SettingsView />} />
              <Route path="/settings/advanced" element={<SettingsView />} />
              <Route path="/settings" element={<SettingsView />} />
              <Route path="/sync-queue" element={<SyncQueueView />} />
              {/* Spanish slug aliases */}
              <Route path="/caja" element={<Navigate to="/register" replace />} />
              <Route path="/ordenes" element={<Navigate to="/orders" replace />} />
              <Route path="/ventas" element={<Navigate to="/orders" replace />} />
              <Route path="/inventario" element={<Navigate to="/inventory" replace />} />
              <Route path="/gastos" element={<Navigate to="/expenses" replace />} />
              <Route path="/configuracion" element={<Navigate to="/settings" replace />} />
              <Route path="/reportes" element={<Navigate to="/reports" replace />} />
              <Route path="/catalogo" element={<Navigate to="/catalog" replace />} />
              <Route path="/turnos" element={<Navigate to="/shifts" replace />} />
              <Route path="/panel" element={<Navigate to="/dashboard" replace />} />
            </Route>

            {/* Private cross-tenant operations area. It intentionally lives
                outside the tenant AppShell; the backend allowlist remains the
                authoritative authorization gate. */}
            <Route path="/internal/ops/*" element={<InternalOpsRoot />} />

            {/* Catch-all 404 (after all real routes) */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </ToastProvider>
    </AuthProvider>
    </>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
