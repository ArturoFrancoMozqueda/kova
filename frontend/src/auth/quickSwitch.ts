import { csrfHeaders } from "@/lib/csrf";
import { announceSessionChange, clearLogoutPending } from "./sessionCoordination";

export type SwitchPerson = { membership_id: string; display_name: string; role: string; locked: boolean };
export type SwitchPeople = { tenant_name: string; device_name: string; people: SwitchPerson[] };
export type PinStatus = { has_pin: boolean; display_name: string | null };
export type PosDevice = { id: string; name: string; created_at: string; last_used_at: string | null };

/** Minutes without use before an enabled counter device locks itself. */
export const QUICK_SWITCH_IDLE_MINUTES = 15;

export class QuickSwitchError extends Error {
  constructor(message: string, public readonly status: number, public readonly reason?: string) { super(message); }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...csrfHeaders(init?.method), ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    const detail = body?.detail;
    if (detail && typeof detail === "object") {
      const { message, reason } = detail as { message?: string; reason?: string };
      throw new QuickSwitchError(message ?? "", response.status, reason);
    }
    throw new QuickSwitchError(typeof detail === "string" ? detail : "", response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** Who can switch in here; fails (401) when this browser is not an enabled device. */
export const getSwitchPeople = () => request<SwitchPeople>("/api/v1/auth/pin/people");

export async function pinLogin(membershipId: string, pin: string): Promise<void> {
  await request("/api/v1/auth/pin/login", { method: "POST", body: JSON.stringify({ membership_id: membershipId, pin }) });
  // Same identity hand-off as a password login: drop the previous person's local access
  // and tell other open tabs to re-check the session before they write.
  await import("@/offline/offlineAccess").then(({ clearOfflineAccess }) => clearOfflineAccess()).catch(() => undefined);
  clearLogoutPending();
  announceSessionChange();
}

export const getMyPin = () => request<PinStatus>("/api/v1/auth/pin");
export const setMyPin = (pin: string, displayName: string) =>
  request<PinStatus>("/api/v1/auth/pin", { method: "PUT", body: JSON.stringify({ pin, display_name: displayName }) });
export const clearMyPin = () => request<void>("/api/v1/auth/pin", { method: "DELETE" });

export const enableThisDevice = (name: string) =>
  request<PosDevice>("/api/v1/auth/pin-devices", { method: "POST", body: JSON.stringify({ name }) });
export const listDevices = () => request<PosDevice[]>("/api/v1/auth/pin-devices");
export const revokeDevice = (id: string) => request<void>(`/api/v1/auth/pin-devices/${id}/revoke`, { method: "POST" });

export const membersWithPin = () => request<string[]>("/api/v1/employees/pins");
export const clearMemberPin = (membershipId: string) =>
  request<void>(`/api/v1/employees/${membershipId}/pin`, { method: "DELETE" });

/** 4 to 6 digits, not all the same and not a plain run like 1234 or 9876. */
export function pinProblem(pin: string): string | null {
  if (!/^\d{4,6}$/.test(pin)) return "El PIN debe tener de 4 a 6 números.";
  const digits = [...pin].map(Number);
  const steps = new Set(digits.slice(1).map((digit, index) => digit - digits[index]));
  if (new Set(digits).size === 1 || (steps.size === 1 && (steps.has(1) || steps.has(-1)))) {
    return "Elige un PIN menos obvio que números repetidos o seguidos.";
  }
  return null;
}
