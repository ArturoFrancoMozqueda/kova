import { useId, useState } from "react";
import { Settings2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resolveApiErrorMessage, safeUserMessage } from "@/lib/apiError";
import { createTable, listTables, updateTable, type DiningTable } from "./api";

/** Managers name the tables of this branch; a table with an open tab cannot be removed. */
export function TablesButton({ onChanged, label = "Mesas" }: { onChanged: () => void; label?: string }) {
  const [open, setOpen] = useState(false);
  const [tables, setTables] = useState<DiningTable[] | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameId = useId();

  const load = () => listTables(true).then(setTables).catch((caught) => setError(resolveApiErrorMessage(caught, "No pudimos cargar las mesas.")));

  const run = async (action: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await action();
      await load();
      onChanged();
      return true;
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, safeUserMessage((caught as Error).message, "No pudimos guardar la mesa.")));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button variant="outline" onClick={() => { setOpen(true); setError(null); void load(); }}><Settings2 className="mr-2 h-4 w-4" /> {label}</Button>
      <Dialog open={open} onClose={() => setOpen(false)}>
        <DialogHeader>
          <DialogTitle>Mesas de la sucursal</DialogTitle>
          <DialogDescription>Ponles el nombre con el que las conoce tu equipo, por ejemplo Mesa 1 o Terraza 2.</DialogDescription>
        </DialogHeader>
        {error ? <p role="alert" className="mb-3 text-sm text-destructive">{error}</p> : null}
        {tables === null && !error ? <p role="status" className="text-sm text-muted-foreground">Cargando mesas…</p> : null}
        <ul className="max-h-72 space-y-2 overflow-y-auto text-sm" aria-label="Mesas">
          {(tables ?? []).map((table) => (
            <li key={table.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
              <span className={table.is_active ? "font-medium" : "text-muted-foreground line-through"}>{table.name}</span>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => void run(() => updateTable(table.id, { is_active: !table.is_active }))}>{table.is_active ? "Quitar" : "Volver a usar"}</Button>
            </li>
          ))}
        </ul>
        <form className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(event) => {
          event.preventDefault();
          if (!name.trim() || saving) return;
          void run(() => createTable(name.trim())).then((saved) => { if (saved) setName(""); });
        }}>
          <div><Label htmlFor={nameId}>Nueva mesa</Label><Input id={nameId} value={name} maxLength={40} placeholder="Mesa 1" onChange={(event) => setName(event.target.value)} /></div>
          <Button type="submit" disabled={!name.trim() || saving}>Agregar</Button>
        </form>
        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>Cerrar</Button></DialogFooter>
      </Dialog>
    </>
  );
}
