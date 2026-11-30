# ADR-049 — Renovación semanal de OpenSSL sin QUIC

Estado: aceptada. Reemplaza la sección "Vigencia y salida" de
[ADR-039](ADR-039-openssl-nativo-sin-quic.md); el resto de ADR-039 sigue vigente.
Fecha: 2026-11-30.

## Contexto

ADR-039 fijó una sola fecha de vencimiento (`2026-12-02T03:50:00Z`) para acreditar los avisos de
QUIC de OpenSSL en la API nativa. Al acercarse esa fecha, Debian seguía sin corrección para trixie
(`<postponed>`). Dejarla vencer bloquearía todas las publicaciones sin reducir el riesgo, porque
la imagen ya no incluye QUIC.

## Decisión

- La acreditación se renueva por periodos de **siete días como máximo**, igual que la corrección
  local de picomatch (ADR-038). Nunca se renueva sola.
- Cada renovación registra en [el expediente](../audits/OPENSSL-QUIC.md):
  - el estado consultado en el security tracker de Debian;
  - la versión compilada;
  - la exposición;
  - la nueva vigencia.
- La fecha vive en `scripts/native_openssl.py` (`REVIEW_EXPIRES`).
- Todo lo demás de ADR-039 sigue igual: compilación con `no-quic`, comprobación de la biblioteca
  cargada en la imagen escaneada y bloqueo ante cualquier otro hallazgo.
- Salida: cuando Debian publique el paquete corregido, se incorpora el paquete firmado y se
  retira la compilación y esta excepción.

## Consecuencias

- Mientras Debian no corrija, hay una tarea semanal con fecha: si nadie revisa, CI bloquea las
  publicaciones al vencer.
- La revisión vigente es del 30 de noviembre al 7 de diciembre de 2026.
