import { afterEach, describe, expect, it, vi } from "vitest";

import {
  apiErrorDetailText,
  apiErrorReference,
  resolveApiErrorMessage,
  resolveUserFacingError,
  safeUserMessage,
} from "./apiError";
import { copy } from "@/i18n/messages";

class FakeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

const FALLBACK = "FALLBACK_MESSAGE";

describe("resolveApiErrorMessage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the network message when fetch rejects with a TypeError", () => {
    expect(resolveApiErrorMessage(new TypeError("Failed to fetch"), FALLBACK)).toBe(
      copy.errors.network,
    );
  });

  it("returns the network message when the browser reports offline", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(resolveApiErrorMessage(new FakeApiError("nope", 500), FALLBACK)).toBe(
      copy.errors.network,
    );
  });

  it("returns the permission message for a 403", () => {
    expect(resolveApiErrorMessage(new FakeApiError("forbidden", 403), FALLBACK)).toBe(
      copy.errors.permission,
    );
  });

  it("returns the server message for 5xx", () => {
    expect(resolveApiErrorMessage(new FakeApiError("boom", 503), FALLBACK)).toBe(
      copy.errors.server,
    );
  });

  it("keeps the module fallback for other statuses (e.g. 422)", () => {
    expect(resolveApiErrorMessage(new FakeApiError("invalid", 422), FALLBACK)).toBe(FALLBACK);
  });

  it("adds the backend support reference to 5xx copy when present", () => {
    const body = JSON.stringify({ detail: "Tuvimos un problema de nuestro lado.", reference: "3F2A9C1E" });
    expect(resolveApiErrorMessage(new FakeApiError(body, 500), FALLBACK)).toBe(
      copy.errors.serverWithReference("3F2A9C1E"),
    );
    expect(copy.errors.serverWithReference("3F2A9C1E")).toContain("referencia 3F2A9C1E");
  });

  it.each([
    JSON.stringify({ reference: "<script>" }),
    JSON.stringify({ reference: "3f2a9c1e-0000" }),
    JSON.stringify({ detail: "Database error" }),
    "<html>Internal server error</html>",
  ])("ignores missing or malformed references on 5xx: %s", body => {
    expect(apiErrorReference(new FakeApiError(body, 500))).toBeNull();
    expect(resolveApiErrorMessage(new FakeApiError(body, 500), FALLBACK)).toBe(copy.errors.server);
  });

  it("shows the backend's Spanish guidance for 4xx errors", () => {
    const shift = JSON.stringify({ detail: "Ya hay un turno abierto. Continúa con ese turno o ciérralo antes de abrir uno nuevo." });
    expect(resolveApiErrorMessage(new FakeApiError(shift, 400), FALLBACK)).toBe(
      "Ya hay un turno abierto. Continúa con ese turno o ciérralo antes de abrir uno nuevo.",
    );
    const payments = JSON.stringify({ detail: "Los pagos suman $90.00 y el total de la venta es $100.00. Ajusta los montos para que coincidan." });
    expect(resolveApiErrorMessage(new FakeApiError(payments, 400), FALLBACK)).toContain("Los pagos suman $90.00");
    const session = JSON.stringify({ detail: "Tu sesión venció. Inicia sesión de nuevo." });
    expect(resolveApiErrorMessage(new FakeApiError(session, 401), FALLBACK)).toBe("Tu sesión venció. Inicia sesión de nuevo.");
  });

  it("reads the message of a structured { code, message } detail without exposing the code", () => {
    const body = JSON.stringify({
      detail: { code: "OUT_OF_STOCK", available: 0, message: "No hay stock suficiente para vender este producto. Actualiza inventario antes de cobrar." },
    });
    expect(resolveApiErrorMessage(new FakeApiError(body, 422), FALLBACK)).toBe(
      "No hay stock suficiente para vender este producto. Actualiza inventario antes de cobrar.",
    );
  });

  it.each([
    JSON.stringify({ detail: "A shift is already open for this tenant" }),
    JSON.stringify({ detail: "Category name already exists" }),
    JSON.stringify({ detail: "No se pudo verificar la conexión: provider_authentication_failed" }),
    JSON.stringify({ detail: [{ loc: ["body", "price"], msg: "Field required", type: "missing" }] }),
    JSON.stringify({ detail: { code: "OUT_OF_STOCK" } }),
    JSON.stringify({ detail: "El cliente 11111111-1111-4111-8111-111111111111 no existe" }),
    "Not Found",
  ])("keeps the module fallback for English, technical or unstructured 4xx bodies: %s", body => {
    expect(resolveApiErrorMessage(new FakeApiError(body, 400), FALLBACK)).toBe(FALLBACK);
  });

  it("keeps the module fallback for unknown errors", () => {
    expect(resolveApiErrorMessage(new Error("???"), FALLBACK)).toBe(FALLBACK);
  });

  it("reads an actionable FastAPI string detail without returning other fields", () => {
    const error = new FakeApiError(
      JSON.stringify({ detail: "Faltan columnas: precio", internal: "do-not-show" }),
      400,
    );
    expect(apiErrorDetailText(error)).toBe("Faltan columnas: precio");
  });
});

describe("product-ready error guidance", () => {
  it.each([
    'No se pudo guardar: {"detail":"SQL"}',
    "El cliente 11111111-1111-4111-8111-111111111111 no existe",
    "No se pudo confirmar: OUT_OF_STOCK",
    "El error SQLAlchemy constraint falló",
    "Revisa https://internal.example/debug",
    "Unexpected token '<', invalid JSON", "Failed to fetch", "<h1>Error</h1>",
  ])("keeps technical messages out of the product: %s", message => {
    expect(safeUserMessage(message, FALLBACK)).toBe(FALLBACK);
  });
  it.each([
    "No hay existencias suficientes para completar la venta.",
    "Faltan columnas: precio", "El lote está vencido.",
    "Selecciona el cliente antes de confirmar.", "La devolución supera la cantidad disponible.",
    "RFC del receptor no válido.",
  ])("preserves actionable business guidance: %s", message => {
    expect(safeUserMessage(message, FALLBACK)).toBe(message);
  });
  it("keeps typed server/permission failures generic and verified validation useful", () => {
    expect(resolveUserFacingError(new FakeApiError('{"detail":"Faltan columnas: precio"}', 400), FALLBACK)).toBe("Faltan columnas: precio");
    expect(resolveUserFacingError(new FakeApiError("No hay existencias", 500), FALLBACK)).toBe(copy.errors.server);
    expect(resolveUserFacingError(new TypeError("Failed to fetch"), FALLBACK)).toBe(copy.errors.network);
    expect(resolveUserFacingError(new Error("SQLAlchemy statement failed"), FALLBACK)).toBe(FALLBACK);
  });
});
