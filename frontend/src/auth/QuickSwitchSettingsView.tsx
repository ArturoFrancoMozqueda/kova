import { useEffect, useId, useState } from "react";
import { KeyRound, MonitorSmartphone } from "lucide-react";

import { useAuth } from "@/auth/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { resolveApiErrorMessage, safeUserMessage } from "@/lib/apiError";
import { formatDateTime } from "@/orders/format";
import {
  clearMyPin, enableThisDevice, getMyPin, listDevices, pinProblem, revokeDevice, setMyPin,
  QUICK_SWITCH_IDLE_MINUTES, type PinStatus, type PosDevice,
} from "./quickSwitch";

/** Your own PIN for the quick cashier switch, and the counter devices that allow it. */
export default function QuickSwitchSettingsView() {
  useDocumentTitle("Cambio rápido de cajero");
  const { state, refresh } = useAuth();
  const pinSession = state.status === "authenticated" && state.authMethod === "pin";
  const thisDevice = state.status === "authenticated" ? state.quickSwitchDevice ?? null : null;
  // Enabling counter devices is business configuration: owner or manager (the server checks settings.manage).
  const role = state.status === "authenticated" ? state.user.role : "";
  const canManageDevices = role === "owner" || role === "manager";

  return (
    <ViewLayout width="focused" className="animate-fade-in">
      <ViewHeader
        title="Cambio rápido de cajero"
        meta={`En un dispositivo de mostrador activado, cada persona elige su nombre y escribe su PIN; la venta y el turno quedan a su nombre. Se bloquea solo tras ${QUICK_SWITCH_IDLE_MINUTES} minutos sin uso.`}
      />
      {pinSession ? (
        <p role="status" className="mt-5 rounded-kova-md border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-foreground">
          Entraste con PIN. Para cambiar tu PIN o los dispositivos, entra con tu correo y contraseña.
        </p>
      ) : (
        <div className="mt-5 space-y-5">
          <MyPinCard />
          {canManageDevices ? <DevicesCard thisDevice={thisDevice} onChanged={() => void refresh()} /> : null}
        </div>
      )}
    </ViewLayout>
  );
}

function MyPinCard() {
  const [status, setStatus] = useState<PinStatus | null>(null);
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const nameId = useId();
  const pinId = useId();
  const confirmId = useId();

  useEffect(() => {
    void getMyPin().then((current) => { setStatus(current); setName(current.display_name ?? ""); })
      .catch((caught) => setError(resolveApiErrorMessage(caught, "No pudimos cargar tu PIN.")));
  }, []);

  const problem = pin ? pinProblem(pin) : null;
  const mismatch = confirm.length > 0 && confirm !== pin;
  const valid = name.trim().length > 0 && pin.length > 0 && !problem && confirm === pin;

  const run = async (action: () => Promise<PinStatus | void>, message: string) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const next = await action();
      setStatus(next ?? { has_pin: false, display_name: null });
      setPin("");
      setConfirm("");
      setSaved(message);
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, "No pudimos guardar tu PIN.")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5" aria-hidden="true" /> Tu PIN</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {status?.has_pin ? `Tienes PIN como “${status.display_name}”. Puedes cambiarlo cuando quieras.` : "Crea tu PIN para entrar rápido en los dispositivos de mostrador. Nadie más lo conoce."}
        </p>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {saved ? <p role="status" className="text-sm text-kova-growth-strong">{saved}</p> : null}
        <form className="grid gap-3 sm:grid-cols-3" onSubmit={(event) => {
          event.preventDefault();
          if (valid && !busy) void run(() => setMyPin(pin, name.trim()), "Tu PIN quedó guardado.");
        }}>
          <div><Label htmlFor={nameId}>Nombre en el mostrador</Label><Input id={nameId} value={name} maxLength={30} placeholder="Ana" onChange={(event) => setName(event.target.value)} /></div>
          <div><Label htmlFor={pinId}>PIN (4 a 6 números)</Label><Input id={pinId} type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))} aria-invalid={Boolean(problem)} /></div>
          <div><Label htmlFor={confirmId}>Repite el PIN</Label><Input id={confirmId} type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={confirm} onChange={(event) => setConfirm(event.target.value.replace(/\D/g, ""))} aria-invalid={mismatch} /></div>
          {problem || mismatch ? <p className="text-sm text-destructive sm:col-span-3">{problem ?? "Los dos PIN no coinciden."}</p> : null}
          <div className="flex flex-wrap gap-2 sm:col-span-3">
            <Button type="submit" disabled={!valid || busy}>{status?.has_pin ? "Cambiar PIN" : "Crear PIN"}</Button>
            {status?.has_pin ? <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(async () => { await clearMyPin(); }, "Borraste tu PIN.")}>Borrar mi PIN</Button> : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function DevicesCard({ thisDevice, onChanged }: { thisDevice: { id: string; name: string } | null; onChanged: () => void }) {
  const [devices, setDevices] = useState<PosDevice[] | null>(null);
  const [name, setName] = useState("Caja mostrador");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();

  const load = () => listDevices().then(setDevices).catch((caught) => setError(resolveApiErrorMessage(caught, "No pudimos cargar los dispositivos.")));
  useEffect(() => { void load(); }, []);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
      onChanged();
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, "No pudimos guardar el cambio.")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2"><MonitorSmartphone className="h-5 w-5" aria-hidden="true" /> Dispositivos de mostrador</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {thisDevice ? (
          <p className="rounded-lg bg-kova-growth/10 p-3 text-sm text-kova-growth-strong">Este dispositivo tiene activado el cambio rápido como “{thisDevice.name}”.</p>
        ) : (
          <form className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !busy) void run(() => enableThisDevice(name.trim()));
          }}>
            <div><Label htmlFor={nameId}>Nombre de este dispositivo</Label><Input id={nameId} value={name} maxLength={60} onChange={(event) => setName(event.target.value)} /></div>
            <Button type="submit" disabled={!name.trim() || busy}>Activar en este dispositivo</Button>
            <p className="text-xs text-muted-foreground sm:col-span-2">Actívalo solo en la tableta o computadora del mostrador, no en tu teléfono personal.</p>
          </form>
        )}
        {devices === null && !error ? <p role="status" className="text-sm text-muted-foreground">Cargando dispositivos…</p> : null}
        {devices && devices.length === 0 ? <p className="text-sm text-muted-foreground">Ningún dispositivo tiene activado el cambio rápido.</p> : null}
        <ul className="space-y-2 text-sm" aria-label="Dispositivos activados">
          {(devices ?? []).map((device) => (
            <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
              <span>
                <span className="font-medium">{device.name}</span>{device.id === thisDevice?.id ? <span className="ml-2 text-xs text-muted-foreground">(este dispositivo)</span> : null}
                <span className="block text-xs text-muted-foreground">{device.last_used_at ? `Último uso ${formatDateTime(device.last_used_at)}` : "Sin uso todavía"}</span>
              </span>
              <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => void run(() => revokeDevice(device.id))}>Desactivar</Button>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
