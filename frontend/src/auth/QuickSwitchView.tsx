import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Delete, Lock, UserRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { copy } from "@/i18n/messages";
import { resolveApiErrorMessage, safeUserMessage } from "@/lib/apiError";
import { cn } from "@/lib/utils";
import { AuthLayout } from "./AuthLayout";
import { useAuth } from "./useAuth";
import { pinLogin, QuickSwitchError, type SwitchPeople, type SwitchPerson } from "./quickSwitch";

const ROLE_LABELS: Record<string, string> = {
  owner: copy.settings.roleOwner, manager: copy.settings.roleManager, cashier: copy.settings.roleCashier, staff: "Colaborador",
};
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** "¿Quién vende?": on an enabled counter device each person picks their name and types their PIN. */
export function QuickSwitchView({ device }: { device: SwitchPeople }) {
  const { refresh } = useAuth();
  const navigate = useNavigate();
  const [person, setPerson] = useState<SwitchPerson | null>(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = (next: SwitchPerson | null) => {
    setPerson(next);
    setPin("");
    setError(null);
  };

  const submit = async (value: string) => {
    if (!person || busy || value.length < 4) return;
    setBusy(true);
    setError(null);
    try {
      await pinLogin(person.membership_id, value);
      const next = await refresh();
      const role = next.status === "authenticated" ? next.user.role : "";
      navigate(role === "owner" || role === "manager" ? "/dashboard" : "/register", { replace: true });
    } catch (caught) {
      setPin("");
      const fallback = caught instanceof QuickSwitchError && caught.status === 429
        ? "Este PIN se bloqueó por varios intentos; espera unos minutos o entra con tu contraseña."
        : "No pudimos cambiar de persona. Revisa la conexión e intenta de nuevo.";
      setError(caught instanceof QuickSwitchError && caught.status === 401
        ? "El PIN no es correcto."
        : resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, fallback)));
    } finally {
      setBusy(false);
    }
  };

  const press = (digit: string) => {
    if (busy || pin.length >= 6) return;
    setError(null);
    setPin(pin + digit);
  };

  useEffect(() => {
    if (!person) return;
    const onKey = (event: KeyboardEvent) => {
      if (/^\d$/.test(event.key)) press(event.key);
      else if (event.key === "Backspace") setPin((current) => current.slice(0, -1));
      else if (event.key === "Enter") void submit(pin);
      else if (event.key === "Escape") choose(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <AuthLayout
      title={person ? `Hola, ${person.display_name}` : "¿Quién vende?"}
      subtitle={person ? "Escribe tu PIN para continuar." : `${device.tenant_name} · ${device.device_name}`}
    >
      <div className="space-y-5">
          {!person ? (
            device.people.length ? (
              <ul className="grid grid-cols-2 gap-3" aria-label="Personas">
                {device.people.map((candidate) => (
                  <li key={candidate.membership_id}>
                    <button
                      type="button"
                      onClick={() => choose(candidate)}
                      className="flex w-full flex-col items-center gap-2 rounded-kova-lg border bg-card px-3 py-4 text-center hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary"><UserRound className="h-5 w-5" aria-hidden="true" /></span>
                      <span className="font-semibold">{candidate.display_name}</span>
                      <span className="text-xs text-muted-foreground">{candidate.locked ? "Bloqueado unos minutos" : ROLE_LABELS[candidate.role] ?? ""}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">Nadie tiene PIN todavía. Cada persona lo crea en Configuración después de entrar con su contraseña.</p>
            )
          ) : (
            <form onSubmit={(event) => { event.preventDefault(); void submit(pin); }} className="space-y-4">
              <div className="flex justify-center gap-3" role="status" aria-label={`${pin.length} de 6 números escritos`}>
                {Array.from({ length: 6 }, (_, index) => (
                  <span key={index} className={cn("h-3.5 w-3.5 rounded-full border-2 border-primary/60", index < pin.length && "bg-primary", index >= 4 && index >= pin.length && "opacity-40")} />
                ))}
              </div>
              {error ? <p role="alert" className="text-center text-sm text-destructive">{error}</p> : null}
              <div className="mx-auto grid max-w-64 grid-cols-3 gap-2">
                {KEYS.map((digit) => <PadKey key={digit} label={digit} disabled={busy} onPress={() => press(digit)} />)}
                <Button type="button" variant="ghost" className="h-14" disabled={busy} onClick={() => choose(null)}>Volver</Button>
                <PadKey label="0" disabled={busy} onPress={() => press("0")} />
                <Button type="button" variant="ghost" className="h-14" disabled={busy || !pin} aria-label="Borrar un número" onClick={() => setPin(pin.slice(0, -1))}><Delete className="h-5 w-5" /></Button>
              </div>
              <Button type="submit" className="w-full" size="lg" disabled={busy || pin.length < 4}><Lock className="mr-2 h-4 w-4" /> Entrar</Button>
            </form>
          )}
          <p className="text-center text-sm">
            <Link to="/login?correo=1" className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">Entrar con correo y contraseña</Link>
          </p>
      </div>
    </AuthLayout>
  );
}

function PadKey({ label, disabled, onPress }: { label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button type="button" variant="outline" className="h-14 text-xl font-semibold tabular-nums" disabled={disabled} onClick={onPress}>{label}</Button>
  );
}
