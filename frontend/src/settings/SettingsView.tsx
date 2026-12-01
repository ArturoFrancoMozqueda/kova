import { BranchesSettings } from "@/branches/BranchesSettings";
import { DrawerSettings } from "@/hardware/DrawerSettings";
import { FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Globe, Landmark, MapPin, Receipt, Store, Users, type LucideIcon } from "lucide-react";
import { useAuth } from "@/auth/useAuth";
import { RoleAccessPreview } from "./RoleAccessPreview";
import { StatusBadge } from "@/components/ui/status-badge";
import { InitialsAvatar } from "@/components/visual";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FiscalGlobalDraftsPanel } from "@/fiscal/FiscalGlobalDraftsPanel";
import { useToast } from "@/components/ui/toast";
import { copy } from "@/i18n/messages";
import { ReceiptTemplate } from "@/orders/ReceiptTemplate";
import { TicketPaper } from "@/components/ui/ticket";
import { LogoUploadField } from "./LogoUploadField";
import {
  cancelAccountDeletion,
  deactivateEmployee,
  downloadAccountExport,
  getAccountDeletionStatus,
  getBusinessProfile,
  getReceiptSettings,
  inviteEmployee,
  listEmployees,
  listInvitations,
  resendInvitation,
  revokeInvitation,
  saveBusinessProfile,
  saveReceiptSettings,
  scheduleAccountDeletion,
  updateEmployeeRole,
  type Employee,
  type Invitation,
  type AccountDeletionStatus,
} from "./api";
import { cn } from "@/lib/utils";
import { clearMemberPin, membersWithPin } from "@/auth/quickSwitch";
import {
  cacheReceiptPaperWidth,
  normalizeReceiptPaperWidth,
  type ReceiptPaperWidth,
} from "@/lib/receiptPaper";

type LoadState = "loading" | "ready" | "error";
type Role = "owner" | "manager" | "cashier";
type SettingsTab = "profile" | "receipt" | "employees" | "fiscal" | "advanced" | "branches";

const roleOptions: { value: Role; label: string; description: string }[] = [
  {
    value: "owner",
    label: copy.settings.roleOwner,
    description: copy.settings.roleOwnerDescription,
  },
  {
    value: "manager",
    label: copy.settings.roleManager,
    description: copy.settings.roleManagerDescription,
  },
  {
    value: "cashier",
    label: copy.settings.roleCashier,
    description: copy.settings.roleCashierDescription,
  },
];

const localeOptions = [
  { value: "es-MX", label: "Español (México)" },
];

const currencyOptions = [
  { value: "MXN", label: "MXN — Peso mexicano" },
  { value: "USD", label: "USD — Dólar estadounidense" },
];

const timezoneOptions = [
  { value: "America/Mexico_City", label: "Ciudad de México (CDMX)" },
  { value: "America/Tijuana", label: "Tijuana (Baja California)" },
  { value: "America/Hermosillo", label: "Hermosillo (Sonora)" },
  { value: "America/Mazatlan", label: "Mazatlán (Sinaloa, Nayarit)" },
  { value: "America/Monterrey", label: "Monterrey (Nuevo León)" },
  { value: "America/Merida", label: "Mérida (Yucatán)" },
  { value: "America/Cancun", label: "Cancún (Quintana Roo)" },
  { value: "America/Chihuahua", label: "Chihuahua" },
  { value: "America/Ojinaga", label: "Ojinaga" },
  { value: "America/Matamoros", label: "Matamoros" },
  { value: "America/Bahia_Banderas", label: "Bahía de Banderas (Nayarit)" },
];

const settingsTabs: { id: SettingsTab; label: string; to: string; icon: LucideIcon }[] = [
  { id: "profile", label: copy.settings.tabProfile, to: "/settings/business-profile", icon: Store },
  { id: "branches", label: "Sucursales", to: "/settings/branches", icon: MapPin },
  { id: "receipt", label: copy.settings.tabReceipt, to: "/settings/receipt", icon: Receipt },
  { id: "employees", label: copy.settings.tabEmployees, to: "/settings/employees", icon: Users },
  { id: "fiscal", label: copy.settings.tabFiscal, to: "/settings/fiscal", icon: Landmark },
  { id: "advanced", label: copy.settings.tabAdvanced, to: "/settings/advanced", icon: Globe },
];

function tabFromPath(pathname: string): SettingsTab {
  if (pathname.endsWith("/branches")) return "branches";
  if (pathname.endsWith("/receipt")) return "receipt";
  if (pathname.endsWith("/employees")) return "employees";
  if (pathname.endsWith("/fiscal")) return "fiscal";
  if (pathname.endsWith("/advanced")) return "advanced";
  return "profile";
}

function roleLabel(role: Role | string): string {
  if (role === "staff") return "Colaborador";
  return roleOptions.find((option) => option.value === role)?.label ?? "Integrante del equipo";
}

function roleDescription(role: Role | string): string {
  return roleOptions.find((option) => option.value === role)?.description ?? "";
}

function invitationStatusLabel(status: string): string {
  switch (status) {
    case "pending":
      return copy.settings.inviteStatusPending;
    case "revoked":
      return copy.settings.inviteStatusRevoked;
    case "accepted":
      return copy.settings.inviteStatusAccepted;
    case "expired":
      return copy.settings.inviteStatusExpired;
    default:
      return status;
  }
}

export default function SettingsView() {
  useDocumentTitle(copy.documentTitles.settings);
  const location = useLocation();
  const { state, refresh, logout } = useAuth();
  const { toast } = useToast();
  const tenantName = state.status === "authenticated" ? state.tenantName : "";
  const tenantId = state.status === "authenticated" ? state.tenantId : "";
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const loadGenerationRef = useRef(0);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [business, setBusiness] = useState({
    public_name: tenantName,
    support_email: "",
    support_phone: "",
    timezone: "America/Mexico_City",
    locale: "es-MX",
    currency: "MXN",
  });
  const [defaultTaxRate, setDefaultTaxRate] = useState("0.00");
  const [receipt, setReceipt] = useState({
    receipt_business_name: tenantName,
    footer: "",
    tax_contact_text: "",
    logo_url: "",
    paper_width_mm: 80 as ReceiptPaperWidth,
  });
  const [invite, setInvite] = useState<{ email: string; role: Role }>({
    email: "",
    role: "cashier",
  });
  const [pendingAction, setPendingAction] = useState<{
    title: string;
    body: string;
    confirmLabel: string;
    run: () => Promise<void>;
  } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const actionBusyRef = useRef(false);
  const [formBusy, setFormBusy] = useState(false);
  const formBusyRef = useRef(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [deletionStatus, setDeletionStatus] = useState<AccountDeletionStatus | null>(null);
  const [deletionConfirmation, setDeletionConfirmation] = useState({
    tenantName: "",
    password: "",
  });
  const navigate = useNavigate();
  const activeTab = tabFromPath(location.pathname);
  const isOwner = state.status === "authenticated" && state.user.role === "owner";
  const commercialBlocked = state.status === "authenticated" && state.commercialAccess?.allowed === false;
  const userRole = state.status === "authenticated" ? state.user.role : "";
  const canViewFiscal =
    state.status === "authenticated" &&
    state.featureFlags.fiscal_global_drafts &&
    (userRole === "owner" || userRole === "manager");
  const visibleSettingsTabs = settingsTabs.filter((tab) =>
    (!commercialBlocked || tab.id === "advanced") && (tab.id !== "fiscal" || canViewFiscal) && (tab.id !== "employees" || isOwner),
  );
  const visibleActiveTab = (activeTab === "fiscal" && !canViewFiscal) ||
    (activeTab === "employees" && !isOwner) ? "profile" : activeTab;
  const independentSection = visibleActiveTab === "branches" || visibleActiveTab === "fiscal"
    || (visibleActiveTab === "advanced" && state.status === "authenticated" && state.commercialAccess?.allowed === false);
  const loadScope = `${tenantId}:${isOwner}:${visibleActiveTab}`;
  const loadScopeRef = useRef(loadScope);
  useEffect(() => {
    loadScopeRef.current = loadScope;
    setPendingAction(null);
    actionBusyRef.current = false;
    setActionBusy(false);
  }, [loadScope]);

  const runPendingAction = useCallback(async () => {
    if (!pendingAction || actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    const scope = loadScope;
    try {
      await pendingAction.run();
      if (loadScopeRef.current === scope) setPendingAction(null);
    } catch {
      if (loadScopeRef.current === scope) toast(copy.settings.saveError, "error");
    } finally {
      if (loadScopeRef.current === scope) {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    }
  }, [loadScope, pendingAction, toast]);

  // Quick cashier switch: who has a PIN, so the owner can clear a forgotten one.
  const [pinMembers, setPinMembers] = useState<Set<string>>(new Set());
  const loadPins = useCallback(() => membersWithPin()
    .then((ids) => setPinMembers(new Set(ids)))
    .catch(() => setPinMembers(new Set())), []);

  useEffect(() => {
    if (visibleActiveTab === "employees" && isOwner) void loadPins();
  }, [visibleActiveTab, isOwner, loadPins]);

  const load = useCallback(async () => {
    // A save started in another business must not launch its old loader after
    // the user changes the shared session while that save is still pending.
    if (loadScopeRef.current !== loadScope) return;
    const generation = ++loadGenerationRef.current;
    setLoadedScope(loadScope);
    setLoadState("loading");
    try {
      // Sucursales and fiscal own their data loaders. Unrelated settings reads
      // must not block them; editable settings still require confirmed data.
      const [profile, receiptSettings, employeeRows, invitationRows] = await Promise.all([
        independentSection ? Promise.resolve(null) : getBusinessProfile(),
        independentSection ? Promise.resolve(null) : getReceiptSettings(),
        isOwner && !independentSection ? listEmployees() : Promise.resolve([]),
        isOwner && !independentSection ? listInvitations() : Promise.resolve([]),
      ]);
      if (generation !== loadGenerationRef.current || loadScopeRef.current !== loadScope) return;
      if (profile) {
        setBusiness({
          public_name: profile.public_name,
          support_email: profile.support_email ?? "",
          support_phone: profile.support_phone ?? "",
          timezone: profile.timezone,
          locale: profile.locale,
          currency: profile.currency,
        });
      }
      if (receiptSettings) {
        setDefaultTaxRate(receiptSettings.default_tax_rate ?? "0.00");
        setReceipt({
          receipt_business_name: receiptSettings.receipt_business_name,
          footer: receiptSettings.footer ?? "",
          tax_contact_text: receiptSettings.tax_contact_text ?? "",
          logo_url: receiptSettings.logo_url ?? "",
          paper_width_mm: normalizeReceiptPaperWidth(receiptSettings.paper_width_mm),
        });
        cacheReceiptPaperWidth(
          tenantId,
          normalizeReceiptPaperWidth(receiptSettings.paper_width_mm),
        );
      }
      setEmployees(employeeRows);
      setInvitations(invitationRows);
      setLoadState("ready");
    } catch {
      if (generation === loadGenerationRef.current && loadScopeRef.current === loadScope) setLoadState("error");
    }
  }, [independentSection, isOwner, loadScope, tenantId]);

  useEffect(() => {
    const requests = loadGenerationRef;
    void load();
    return () => { ++requests.current; };
  }, [load]);

  useEffect(() => {
    if (!isOwner) return;
    void getAccountDeletionStatus().then(setDeletionStatus).catch(() => null);
  }, [isOwner]);

  async function exportAccount() {
    setLifecycleBusy(true);
    try {
      await downloadAccountExport();
      toast(copy.settings.accountExportReady, "success");
    } catch {
      toast(copy.settings.accountLifecycleError, "error");
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function submitDeletion(event: FormEvent) {
    event.preventDefault();
    setLifecycleBusy(true);
    try {
      const status = await scheduleAccountDeletion({
        password: deletionConfirmation.password,
        tenant_name: deletionConfirmation.tenantName,
      });
      setDeletionStatus(status);
      setDeletionConfirmation({ tenantName: "", password: "" });
      toast(copy.settings.accountDeletionScheduled, "success");
    } catch {
      toast(copy.settings.accountDeletionConfirmError, "error");
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function undoDeletion() {
    setLifecycleBusy(true);
    try {
      await cancelAccountDeletion();
      setDeletionStatus({ status: "none", requested_at: null, purge_after: null });
      toast(copy.settings.accountDeletionCanceled, "success");
    } catch {
      toast(copy.settings.accountLifecycleError, "error");
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function submitBusiness(event: FormEvent) {
    event.preventDefault();
    if (formBusyRef.current || loadState !== "ready" || loadedScope !== loadScope) return;
    formBusyRef.current = true;
    setFormBusy(true);
    try {
      await saveBusinessProfile({
        ...business,
        support_email: business.support_email || null,
        support_phone: business.support_phone || null,
      });
      toast(copy.settings.saved, "success");
      void load();
      void refresh();
    } catch {
      toast(copy.settings.saveError, "error");
    } finally {
      formBusyRef.current = false;
      setFormBusy(false);
    }
  }

  async function submitReceipt(event: FormEvent) {
    event.preventDefault();
    if (formBusyRef.current || loadState !== "ready" || loadedScope !== loadScope) return;
    formBusyRef.current = true;
    setFormBusy(true);
    try {
      const saved = await saveReceiptSettings({
        ...receipt,
        default_tax_rate: defaultTaxRate,
        footer: receipt.footer || null,
        tax_contact_text: receipt.tax_contact_text || null,
        logo_url: receipt.logo_url || null,
      });
      cacheReceiptPaperWidth(tenantId, normalizeReceiptPaperWidth(saved.paper_width_mm));
      toast(copy.settings.saved, "success");
      void load();
    } catch {
      toast(copy.settings.saveError, "error");
    } finally {
      formBusyRef.current = false;
      setFormBusy(false);
    }
  }

  async function submitInvite(event: FormEvent) {
    event.preventDefault();
    if (formBusyRef.current || loadState !== "ready" || loadedScope !== loadScope || !isOwner) return;
    formBusyRef.current = true;
    setFormBusy(true);
    try {
      await inviteEmployee(invite);
      setInvite({ email: "", role: "cashier" });
      toast(copy.settings.inviteSent, "success");
      void load();
    } catch {
      toast(copy.settings.saveError, "error");
    } finally {
      formBusyRef.current = false;
      setFormBusy(false);
    }
  }

  async function resendEmployeeInvitation(invitation: Invitation) {
    if (formBusyRef.current || loadState !== "ready" || loadedScope !== loadScope || !isOwner) return;
    formBusyRef.current = true;
    setFormBusy(true);
    try {
      await resendInvitation(invitation);
      toast(copy.settings.resendInviteSuccess, "success");
      void load();
    } catch {
      toast(copy.settings.saveError, "error");
    } finally {
      formBusyRef.current = false;
      setFormBusy(false);
    }
  }

  if (loadState === "loading" || loadedScope !== loadScope) {
    return (
      <ViewLayout width="standard" className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </ViewLayout>
    );
  }

  if (loadState === "error") {
    return (
      <ViewLayout width="standard">
        <Card>
          <CardContent className="p-6">
            <p role="alert" className="font-medium">{copy.settings.loadError}</p>
            <Button className="mt-4" onClick={() => void load()}>{copy.dashboard.retry}</Button>
          </CardContent>
        </Card>
      </ViewLayout>
    );
  }

  if (state.status === "authenticated" && state.authMethod === "pin") {
    // A quick cashier PIN session never reaches administration (ADR-048).
    return (
      <ViewLayout width="focused">
        <Card>
          <CardContent className="space-y-3 p-6">
            <h1 className="text-xl font-semibold">Configuración pide tu contraseña</h1>
            <p className="text-sm text-muted-foreground">Entraste con PIN de mostrador. Para cambiar datos del negocio, empleados o la suscripción, entra con tu correo y contraseña.</p>
            <Button onClick={() => void logout().then(() => navigate("/login?correo=1"))}>Entrar con contraseña</Button>
          </CardContent>
        </Card>
      </ViewLayout>
    );
  }

  return (
    <ViewLayout width="standard" className="space-y-6">
      <ViewHeader title={commercialBlocked ? copy.settings.accountDataTitle : copy.settings.title} meta={commercialBlocked ? undefined : copy.settings.subtitle} />

      <div className="grid items-start gap-5 lg:grid-cols-[220px_minmax(0,1fr)]">
      <nav
        aria-label={copy.settings.tabsLabel}
        className="flex gap-1 overflow-x-auto rounded-kova-lg border border-kova-border bg-white p-1.5 shadow-kova-card lg:sticky lg:top-4 lg:flex-col"
      >
        {visibleSettingsTabs.map((tab) => (
          <Link
            key={tab.id}
            to={tab.to}
            className={cn(
              "inline-flex shrink-0 items-center gap-2.5 rounded-kova-sm px-3 py-2.5 text-sm font-medium transition-colors",
              visibleActiveTab === tab.id
                ? "bg-kova-ink text-white"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <tab.icon aria-hidden="true" className="h-4 w-4 shrink-0" />
            {commercialBlocked ? copy.settings.accountDataTitle : tab.label}
          </Link>
        ))}
      </nav>
      <section className="min-w-0 space-y-6">

      {visibleActiveTab === "receipt" && (userRole === "owner" || userRole === "manager") ? <DrawerSettings key={tenantId} /> : null}

      {visibleActiveTab === "profile" && (
      <Card>
        <CardHeader><h2 className="text-lg font-semibold leading-none tracking-tight">{copy.settings.businessProfile}</h2></CardHeader>
        <CardContent>
          <form className="grid gap-4 sm:grid-cols-2" onSubmit={submitBusiness}>
            <fieldset disabled={formBusy} className="contents">
            <Field label={copy.settings.publicName} value={business.public_name} onChange={(value) => setBusiness((x) => ({ ...x, public_name: value }))} required />
            <Field label={copy.settings.supportEmail} value={business.support_email} onChange={(value) => setBusiness((x) => ({ ...x, support_email: value }))} />
            <Field label={copy.settings.supportPhone} value={business.support_phone} onChange={(value) => setBusiness((x) => ({ ...x, support_phone: value }))} />
            <LogoUploadField logoUrl={receipt.logo_url} businessName={business.public_name} setReceipt={setReceipt} />
            <Button className="sm:col-span-2 justify-self-start" type="submit">{copy.settings.saveBusiness}</Button>
            </fieldset>
          </form>
        </CardContent>
      </Card>
      )}

      {visibleActiveTab === "branches" && <BranchesSettings />}
      {visibleActiveTab === "receipt" && (
      <Card>
        <CardHeader><h2 className="text-lg font-semibold leading-none tracking-tight">{copy.settings.receiptSettings}</h2></CardHeader>
        <CardContent>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,320px)]">
            <form className="grid gap-4 sm:grid-cols-2" onSubmit={submitReceipt}>
              <fieldset disabled={formBusy} className="contents">
              <Field label={copy.settings.receiptName} value={receipt.receipt_business_name} onChange={(value) => setReceipt((x) => ({ ...x, receipt_business_name: value }))} required />
              <Field label={copy.settings.receiptFooter} value={receipt.footer} onChange={(value) => setReceipt((x) => ({ ...x, footer: value }))} />
              <Field label="Impuesto adicional predeterminado (%)" value={defaultTaxRate} onChange={setDefaultTaxRate} />
              <p className="text-xs text-muted-foreground">Se suma al precio después del descuento. Usa 0% si los precios ya incluyen impuestos.</p>
              <Field label={copy.settings.taxContact} value={receipt.tax_contact_text} onChange={(value) => setReceipt((x) => ({ ...x, tax_contact_text: value }))} />
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="receipt-paper-width">{copy.settings.receiptPaperWidth}</Label>
                <Select
                  id="receipt-paper-width"
                  value={String(receipt.paper_width_mm)}
                  onChange={(event) => setReceipt((current) => ({
                    ...current,
                    paper_width_mm: normalizeReceiptPaperWidth(event.target.value),
                  }))}
                >
                  <option value="80">{copy.settings.receiptPaper80}</option>
                  <option value="58">{copy.settings.receiptPaper58}</option>
                </Select>
                <p className="text-xs leading-5 text-muted-foreground">
                  {copy.settings.receiptPaperHint}
                </p>
              </div>
              <Button className="sm:col-span-2 justify-self-start" type="submit">{copy.settings.saveReceipt}</Button>
              </fieldset>
            </form>
            <ReceiptPreview receipt={receipt} taxRate={defaultTaxRate} />
          </div>
        </CardContent>
      </Card>
      )}

      {visibleActiveTab === "employees" && (
      <Card>
        <CardHeader>
          <h2 className="text-lg font-semibold leading-none tracking-tight">{copy.settings.employees}</h2>
          <p className="text-sm text-muted-foreground">{copy.settings.inviteHelp}</p>
          <p className="text-sm text-muted-foreground">Para el mostrador compartido, cada persona crea su PIN en <Link to="/cambio-rapido" className="font-medium text-foreground underline-offset-4 hover:underline">Cambio rápido de cajero</Link>.</p>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
          <div className="min-w-0 space-y-5">
          <div className="grid gap-3 md:grid-cols-3">
            {roleOptions.map((option) => (
              <div key={option.value} className="rounded-kova-md border border-kova-border bg-kova-mist p-3">
                <p className="text-sm font-medium">{option.label}</p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">{option.description}</p>
              </div>
            ))}
          </div>

          <form className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px_auto] sm:items-start" onSubmit={submitInvite}>
            <fieldset disabled={formBusy} className="contents">
            <div className="flex-1">
              <Label htmlFor="employee-invite-email">{copy.settings.employeeEmail}</Label>
              <Input id="employee-invite-email" type="email" value={invite.email} onChange={(e) => setInvite((x) => ({ ...x, email: e.target.value }))} required />
            </div>
            <div>
              <Label htmlFor="employee-invite-role">{copy.settings.role}</Label>
              <Select id="employee-invite-role" value={invite.role} onChange={(e) => setInvite((x) => ({ ...x, role: e.target.value as Role }))}>
                {roleOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {roleDescription(invite.role)}
              </p>
            </div>
            <Button className="sm:mt-6" type="submit">{copy.settings.invite}</Button>
            </fieldset>
          </form>
          </div>
          <RoleAccessPreview role={invite.role} roleLabel={roleLabel(invite.role)} />
          </div>

          <div className="space-y-2">
            {employees.map((employee) => (
              <div key={employee.membership_id} className="flex flex-col gap-3 rounded-kova-md border border-kova-border p-3 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 break-all font-medium"><InitialsAvatar name={employee.email} size="sm" className={employee.is_active ? undefined : "opacity-50"} />{employee.email}<StatusBadge domain="role" value={employee.role} label={roleLabel(employee.role)} /></p>
                  <p className="text-xs text-muted-foreground">
                    {employee.is_active ? copy.settings.active : copy.settings.inactive}
                    {pinMembers.has(employee.membership_id) ? " · Tiene PIN de mostrador" : ""}
                  </p>
                  {pinMembers.has(employee.membership_id) ? (
                    <Button
                      variant="link"
                      size="sm"
                      className="h-auto px-0 text-xs"
                      onClick={() => setPendingAction({
                        title: "Borrar PIN de mostrador",
                        body: `${employee.email} tendrá que crear un PIN nuevo para usar el cambio rápido de cajero.`,
                        confirmLabel: "Borrar PIN",
                        run: () => clearMemberPin(employee.membership_id).then(() => loadPins()),
                      })}
                    >
                      Borrar PIN
                    </Button>
                  ) : null}
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {roleDescription(employee.role)}
                  </p>
                </div>
                <Select
                  className="sm:w-44"
                  aria-label={copy.settings.employeeRoleLabel(employee.email)}
                  value={employee.role}
                  disabled={!employee.is_active}
                  onChange={(e) => {
                    const newRole = e.target.value as Role;
                    if (newRole === employee.role) return;
                    setPendingAction({
                      title: copy.settings.roleChangeConfirmTitle,
                      body: copy.settings.roleChangeConfirmBody(
                        employee.email,
                        roleLabel(employee.role),
                        roleLabel(newRole),
                      ),
                      confirmLabel: copy.settings.roleChangeConfirmAction,
                      run: () => updateEmployeeRole(employee.membership_id, newRole).then(load),
                    });
                  }}
                >
                  {roleOptions.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </Select>
                <Button
                  variant="outline"
                  disabled={!employee.is_active}
                  onClick={() =>
                    setPendingAction({
                      title: copy.settings.deactivateConfirmTitle,
                      body: copy.settings.deactivateConfirmBody(employee.email),
                      confirmLabel: copy.settings.deactivateConfirmAction,
                      run: () => deactivateEmployee(employee.membership_id).then(load),
                    })
                  }
                >
                  {copy.settings.deactivate}
                </Button>
              </div>
            ))}
          </div>

          {invitations.length > 0 && (
            <div className="rounded-kova-lg bg-kova-mist/70 p-3">
              <p className="mb-2 text-sm font-medium">{copy.settings.pendingInvites}</p>
              <div className="space-y-2">
                {invitations.map((row) => {
                  const isPending = row.status === "pending";
                  return (
                    <div
                      key={row.id}
                      className="flex flex-col gap-2 rounded-kova-md border border-kova-border bg-white p-3 sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{row.email}</p>
                        <p className="text-xs text-muted-foreground">{roleLabel(row.role)}</p>
                      </div>
                      <Badge variant={isPending ? "warning" : "secondary"} className="shrink-0">
                        {invitationStatusLabel(row.status)}
                      </Badge>
                      {isPending && (
                        <div className="flex shrink-0 gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={formBusy}
                            onClick={() => void resendEmployeeInvitation(row)}
                          >
                            {copy.settings.resendInvite}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setPendingAction({
                                title: copy.settings.revokeInviteConfirmTitle,
                                body: copy.settings.revokeInviteConfirmBody(row.email),
                                confirmLabel: copy.settings.revokeInviteConfirmAction,
                                run: () => revokeInvitation(row.id).then(load),
                              })
                            }
                          >
                            {copy.settings.revokeInvite}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      )}

      {visibleActiveTab === "fiscal" && canViewFiscal && (
        <FiscalGlobalDraftsPanel role={userRole} tenantName={tenantName} />
      )}

      {visibleActiveTab === "advanced" && (
        <>
        {!(state.status === "authenticated" && state.commercialAccess?.allowed === false) && (
        <Card>
          <CardHeader>
            <h2 className="text-lg font-semibold leading-none tracking-tight">{copy.settings.advanced}</h2>
          </CardHeader>
          <CardContent>
            <form className="grid gap-4 sm:grid-cols-2" onSubmit={submitBusiness}>
              <fieldset disabled={formBusy} className="contents">
              <SelectField
                label={copy.settings.timezone}
                value={business.timezone}
                options={timezoneOptions}
                onChange={(value) => setBusiness((x) => ({ ...x, timezone: value }))}
              />
              <SelectField
                label={copy.settings.locale}
                value={business.locale}
                options={localeOptions}
                onChange={(value) => setBusiness((x) => ({ ...x, locale: value }))}
              />
              <SelectField
                label={copy.settings.currency}
                value={business.currency}
                options={currencyOptions}
                onChange={(value) => setBusiness((x) => ({ ...x, currency: value }))}
              />
              <p className="text-sm leading-6 text-muted-foreground sm:col-span-2">
                {copy.settings.advancedHint}
              </p>
              <Button className="sm:col-span-2 justify-self-start" type="submit">{copy.settings.saveBusiness}</Button>
              </fieldset>
            </form>
          </CardContent>
        </Card>
        )}
        {isOwner && (
          <Card>
            <CardHeader>
              <h2 className="text-lg font-semibold leading-none tracking-tight">{copy.settings.accountDataTitle}</h2>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex flex-col gap-3 rounded-kova-md border border-kova-border p-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="font-medium">{copy.settings.accountExportTitle}</p>
                  <p className="mt-1 text-sm leading-6 text-muted-foreground">
                    {copy.settings.accountExportHint}
                  </p>
                </div>
                <Button variant="outline" disabled={lifecycleBusy} onClick={() => void exportAccount()}>
                  {copy.settings.accountExportAction}
                </Button>
              </div>

              <div className="rounded-kova-md border border-destructive/30 bg-destructive/10 p-4">
                <p className="font-medium text-destructive-strong">{copy.settings.accountDeletionTitle}</p>
                {deletionStatus?.status === "pending" ? (
                  <div className="mt-2 space-y-3">
                    <p className="text-sm leading-6 text-destructive-strong">
                      {copy.settings.accountDeletionPending(
                        deletionStatus.purge_after
                          ? new Intl.DateTimeFormat("es-MX", { dateStyle: "long" }).format(
                              new Date(deletionStatus.purge_after),
                            )
                          : "",
                      )}
                    </p>
                    <Button variant="outline" disabled={lifecycleBusy} onClick={() => void undoDeletion()}>
                      {copy.settings.accountDeletionCancel}
                    </Button>
                  </div>
                ) : (
                  <form className="mt-2 grid max-w-xl gap-4" onSubmit={submitDeletion}>
                    <p className="text-sm leading-6 text-destructive-strong">
                      {copy.settings.accountDeletionHint}
                    </p>
                    <Field
                      label={copy.settings.accountDeletionNameLabel(tenantName)}
                      value={deletionConfirmation.tenantName}
                      onChange={(value) =>
                        setDeletionConfirmation((current) => ({ ...current, tenantName: value }))
                      }
                      required
                    />
                    <div className="space-y-1">
                      <Label htmlFor="account-deletion-password">
                        {copy.settings.accountDeletionPassword}
                      </Label>
                      <Input
                        id="account-deletion-password"
                        type="password"
                        autoComplete="current-password"
                        value={deletionConfirmation.password}
                        onChange={(event) =>
                          setDeletionConfirmation((current) => ({
                            ...current,
                            password: event.target.value,
                          }))
                        }
                        required
                      />
                    </div>
                    <Button
                      className="justify-self-start"
                      variant="destructive"
                      disabled={
                        lifecycleBusy || deletionConfirmation.tenantName !== tenantName
                      }
                      type="submit"
                    >
                      {copy.settings.accountDeletionAction}
                    </Button>
                  </form>
                )}
              </div>
            </CardContent>
          </Card>
        )}
        </>
      )}
      </section>
      </div>

      <ConfirmDialog
        open={pendingAction !== null}
        title={pendingAction?.title ?? ""}
        description={pendingAction?.body}
        confirmLabel={pendingAction?.confirmLabel}
        busy={actionBusy}
        onConfirm={() => void runPendingAction()}
        onCancel={() => setPendingAction(null)}
      />
    </ViewLayout>
  );
}

function Field({
  label,
  value,
  onChange,
  required,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} onChange={(event) => onChange(event.target.value)} required={required} />
    </div>
  );
}

type ReceiptDraft = {
  receipt_business_name: string;
  footer: string;
  tax_contact_text: string;
  logo_url: string;
  paper_width_mm: ReceiptPaperWidth;
};

function ReceiptPreview({ receipt, taxRate }: { receipt: ReceiptDraft; taxRate: string }) {
  const name = receipt.receipt_business_name.trim() || copy.settings.receiptPreviewPlaceholderName;
  // Same rule as checkout (pricing/calculator.py): tax on the sample subtotal,
  // rounded half up to centavos. Invalid or out-of-range rates show no tax.
  const rate = Number(taxRate);
  const subtotalCents = 12000;
  const taxCents = Number.isFinite(rate) && rate > 0 && rate <= 100 ? Math.round(subtotalCents * rate / 100) : 0;
  const amount = (cents: number) => (cents / 100).toFixed(2);
  const total = amount(subtotalCents + taxCents);

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">
        {copy.settings.receiptPreviewTitle}
      </p>
      <TicketPaper
        className="max-w-xs transition-[width] duration-quick ease-standard"
        style={{ width: receipt.paper_width_mm === 58 ? "218px" : "302px" }}
      >
        <ReceiptTemplate
          aria-label={copy.settings.receiptPreviewTitle}
          businessName={name}
          logoUrl={receipt.logo_url.trim() || undefined}
          taxContactText={receipt.tax_contact_text.trim() || undefined}
          footer={receipt.footer.trim() || undefined}
          createdAt={new Date()}
          paperWidthMm={receipt.paper_width_mm}
          items={[
            {
              product_name: copy.settings.receiptPreviewItem,
              quantity: 1,
              unit_price_amount: "120.00",
              line_total_amount: "120.00",
              modifiers: [],
            },
          ]}
          subtotalAmount={amount(subtotalCents)}
          taxRate={taxCents > 0 ? taxRate : undefined}
          taxAmount={taxCents > 0 ? amount(taxCents) : undefined}
          totalAmount={total}
          payments={[{ method: "cash", amount_amount: total }]}
        />
      </TicketPaper>
    </div>
  );
}
function SelectField({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const known = options.some((option) => option.value === value);
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {!known && value ? <option value={value}>{value}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </div>
  );
}
