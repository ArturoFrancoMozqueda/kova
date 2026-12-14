import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import LegalPage from "./LegalPage";

function renderLegal(variant: "terms" | "security" | "privacy" | "cookies") {
  return render(
    <MemoryRouter>
      <LegalPage variant={variant} />
    </MemoryRouter>,
  );
}

describe("commercial and security claims", () => {
  it("separates POS payment records and receipts from regulated payment and fiscal services", () => {
    renderLegal("terms");

    expect(screen.getByText(/no es una terminal bancaria ni procesa ese dinero/i)).toBeVisible();
    expect(screen.getByText(/no son facturas ni CFDI/i)).toBeVisible();
    // Servicio general (decisión del dueño, 13-dic-2026): sin lenguaje de beta.
    expect(screen.queryByText(/beta/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/SLA/)).not.toBeInTheDocument();
  });

  it("states the published support channel, hours and maintenance notice without a personal mailbox", () => {
    const { container } = renderLegal("terms");

    expect(screen.getByText("El canal de soporte es soporte@kovasuite.com.")).toBeVisible();
    expect(screen.getByText(/de lunes a viernes, de 9:00 a 19:00, hora de Ciudad de México/i)).toBeVisible();
    expect(screen.getByText(/al menos 24 horas de anticipación, salvo emergencias técnicas/i)).toBeVisible();
    expect(container.textContent).not.toMatch(/gmail|posprojectsupport/i);
  });

  it("summarizes security for the owner and folds the technical detail", () => {
    const { container } = renderLegal("security");

    const summary = screen.getByRole("list", { name: "Resumen" });
    expect(within(summary).getAllByRole("listitem")).toHaveLength(6);
    for (const title of [
      "Tu información, separada",
      "Contraseñas protegidas",
      "Respaldos diarios",
      "Pagos con Stripe",
      "Caja sin internet",
      "Exporta cuando quieras",
    ]) {
      expect(within(summary).getByRole("heading", { name: title })).toBeVisible();
    }
    expect(screen.getByText(/se conserva 7 días en un almacenamiento separado/i)).toBeVisible();

    // El detalle técnico existe, pero plegado.
    const technical = screen.getByText(/verificaron la restauración lógica/i);
    expect(technical).not.toBeVisible();
    fireEvent.click(screen.getByText("Detalle técnico"));
    expect(screen.getByText(/Row-Level Security/)).toBeInTheDocument();

    expect(container.textContent).not.toMatch(/\bbeta\b|tenant|falta completar/i);
    expect(container.textContent).not.toMatch(/\bSLA\b/);
    expect(screen.queryByText(/recibimos alerta inmediata/i)).not.toBeInTheDocument();
  });

  it("describes the existing payment recovery without denying account portability", () => {
    renderLegal("terms");

    expect(screen.getByText(/como máximo 48 horas desde el primer intento fallido/i)).toBeVisible();
    expect(screen.getByText(/la exportación de datos y la solicitud de eliminación de la cuenta permanecen disponibles/i)).toBeVisible();
    expect(screen.queryByText(/180 días|mientras el adeudo permanezca pendiente/i)).not.toBeInTheDocument();
  });

  it("preserves legacy agreements while disclosing monthly prices and recurring consent", () => {
    renderLegal("terms");

    expect(screen.getByText(/Esencial por \$399 MXN al mes o Gestión por \$699 MXN al mes, con impuestos incluidos/i)).toBeVisible();
    expect(screen.getByText(/Los acuerdos Standard anteriores de \$299 MXN al mes conservan/i)).toBeVisible();
    expect(screen.getByText(/Los cobros recurrentes requieren una autorización expresa e informada al contratar/i)).toBeVisible();
    expect(screen.getByText(/La prueba no se convierte en un cobro automático/i)).toBeVisible();
    expect(screen.getByText(/al menos cinco días naturales de anticipación/i)).toBeVisible();
  });

  it("separates renewal cancellation, account deletion and restoration of billing", () => {
    renderLegal("terms");

    expect(screen.getByText(/Cancelar la renovación no elimina la cuenta/i)).toBeVisible();
    expect(screen.getByText(/Cancelar esa solicitud no equivale a reactivar la renovación/i)).toBeVisible();
    expect(screen.getByText(/plazo reversible de al menos 30 días, que se extiende si el periodo ya pagado termina después/i)).toBeVisible();
    expect(screen.getByText(/hasta 7 días adicionales después de la purga/i)).toBeVisible();
    expect(screen.queryByText(/terminar la cuenta.*no paga/i)).not.toBeInTheDocument();
  });

  it("does not substitute continued use for express consent or waive mandatory rights", () => {
    renderLegal("terms");

    expect(screen.getByText(/El uso posterior del servicio no sustituye un consentimiento expreso/i)).toBeVisible();
    expect(screen.getByText(/No se exige renunciar a ellos para utilizar Kova/i)).toBeVisible();
    expect(screen.queryByText(/renunciando.*fuero/i)).not.toBeInTheDocument();
  });

  it("aligns the privacy trade name and retention with the account lifecycle", () => {
    renderLegal("privacy");

    expect(screen.getByText(/nombre comercial Kovasuite/i)).toBeVisible();
    expect(screen.getByText(/Los respaldos pueden conservar una copia hasta 7 días adicionales/i)).toBeVisible();
    expect(screen.getByText(/no sustituye los mecanismos ni los plazos legales para ejercer derechos/i)).toBeVisible();
    expect(screen.queryByText(/hasta 5 años/i)).not.toBeInTheDocument();
  });

  it("numbers the privacy notice consistently and avoids foreign-law references", () => {
    const { container } = renderLegal("privacy");

    expect(screen.getByText("3.1 Datos de identificación y contacto:")).toBeVisible();
    expect(screen.getByText(/^4\.2 Finalidades secundarias/)).toBeVisible();
    expect(container.textContent).not.toMatch(/GDPR|analytics|\b2\.1 /);
  });

  it("lists what the browser actually stores instead of promising a future banner", () => {
    renderLegal("cookies");

    const table = screen.getByRole("table", { name: /cookies y datos que kova guarda/i });
    expect(within(table).getByRole("rowheader", { name: /access_token/ })).toBeVisible();
    expect(within(table).getByRole("rowheader", { name: /kova:funnel/ })).toBeVisible();
    expect(screen.queryByText(/cuando dicha opción esté disponible/i)).not.toBeInTheDocument();
    expect(screen.getByText(/No usamos cookies de publicidad ni herramientas de análisis de terceros/i)).toBeVisible();
  });

  it("shares one version and date across the legal documents", () => {
    for (const variant of ["privacy", "terms", "cookies"] as const) {
      const { unmount } = renderLegal(variant);
      expect(screen.getByText("Legal · Versión 1.4")).toBeVisible();
      expect(screen.getByText("Última actualización: 13 de diciembre de 2026")).toBeVisible();
      unmount();
    }
  });
});
