import { copy } from "@/i18n/messages";
import { safeUserMessage } from "@/lib/apiError";

const DEFAULT_FAILURE =
  "No pudimos confirmar la reserva. Vuelve a consultar antes de enviarla otra vez.";
// A diner is not a team member: never suggest asking a manager for access.
export const PUBLIC_FORBIDDEN_MESSAGE =
  "Esta agenda no está disponible en este momento. Comunícate con el negocio para reservar.";

function publicFailureMessage(status: number, detail: unknown): string {
  if (status === 403) return PUBLIC_FORBIDDEN_MESSAGE;
  if (status >= 500) return copy.errors.server;
  return safeUserMessage(detail, DEFAULT_FAILURE);
}

/** Text safe to show on a public booking page for any failure. */
export function bookingErrorMessage(failure: unknown, fallback: string): string {
  return failure instanceof BookingError
    ? safeUserMessage(failure.message, fallback)
    : fallback;
}
export class BookingError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function publicBookingRequest<T>(
  path: string,
  body?: unknown,
  key?: string,
  signal?: AbortSignal,
): Promise<T> {
  try {
    const response = await fetch(`/api/v1/public/bookings${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new BookingError(
        publicFailureMessage(response.status, payload?.detail),
        response.status,
      );
    }
    return (await response.json()) as T;
  } catch (failure) {
    if (failure instanceof BookingError || signal?.aborted) throw failure;
    throw new BookingError(
      "No pudimos conectar con la agenda. Tus datos siguen aquí; vuelve a consultar antes de enviar otra reserva.",
      0,
    );
  }
}
