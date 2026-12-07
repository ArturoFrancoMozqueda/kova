# ADR-052 — OpenSSL firmado de Debian en la API nativa

Fecha: 2026-12-07. Reemplaza [ADR-039](ADR-039-openssl-nativo-sin-quic.md) y
[ADR-049](ADR-049-renovacion-semanal-openssl-sin-quic.md).

## Contexto

Debian corrigió ambos avisos de QUIC en `3.5.10-1~deb13u1`. La actualización de seguridad del
builder ya instalaba esa versión y el control de coincidencia con la compilación local anterior
detuvo el build. [Aviso de Debian](https://security-tracker.debian.org/tracker/DSA-6682-1)

## Decisión

Copiar `libssl` y `libcrypto` del paquete instalado desde los repositorios firmados de Debian 13
con la versión mínima corregida. El runtime conserva metadatos y huellas de los archivos de ese
paquete. Se retiran la compilación local y la excepción de Trivy.

## Validación

La publicación exige la aceptación nativa AMD64, la verificación de TLS 1.2 y 1.3, y el reporte de
Trivy sin hallazgos HIGH ni CRITICAL. El flujo de publicación conserva su recuperación habitual.
