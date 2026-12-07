# Revisión de OpenSSL sin QUIC en la API nativa

Expediente de las renovaciones de la decisión de [ADR-039](../adr/ADR-039-openssl-nativo-sin-quic.md)
bajo [ADR-049](../adr/ADR-049-renovacion-semanal-openssl-sin-quic.md). Cada renovación dura como
máximo siete días y registra la evidencia que la justifica.

## Cierre del 7 de diciembre de 2026

Debian publicó la revisión `3.5.10-1~deb13u1` en trixie-security. El aviso confirma la
corrección de los dos hallazgos que originaron la compilación local. La imagen toma el paquete
firmado mediante `apt`, exige como mínimo esa revisión y conserva el inventario del paquete para
Trivy. [Aviso de Debian](https://security-tracker.debian.org/tracker/DSA-6682-1) · [ADR-052](../adr/ADR-052-openssl-firmado-debian.md)

## Revisión del 30 de noviembre de 2026

- **Paquete compilado:** sin cambios: `libssl3t64` `3.5.9-1~deb13u1` con `no-quic`, fuente fijada
  por SHA-256 en `scripts/native_openssl.py`.
- **Estado en Debian** según su
  [security tracker](https://security-tracker.debian.org/tracker/CVE-2026-107494), consultado el
  30-nov a las 18:50 UTC, para
  [CVE-2026-107494](https://security-tracker.debian.org/tracker/CVE-2026-107494) y
  [CVE-2026-124709](https://security-tracker.debian.org/tracker/CVE-2026-124709):
  - trixie (`3.5.9-1~deb13u1`) y trixie-security (`3.5.7-1~deb13u3`): vulnerables;
  - trixie: `<postponed>` ("Fix along with future update");
  - unstable: sin corregir.
  - No existe un paquete firmado que incorporar.
- **Exposición:** sin cambios. La API recibe HTTP por un puerto TCP privado y no usa QUIC.
- **Verificación:** la decisión de CI sigue comprobando que el proceso aislado cargue la
  biblioteca compilada con sus bytes exactos en la misma imagen escaneada. Cualquier otro hallazgo,
  error del escáner o versión diferente bloquea. El build y el escaneo de la imagen corren en CI
  con este cambio.
- **Vigencia:** de `2026-11-30T18:50:00Z` a `2026-12-07T18:50:00Z`.

Salida: cuando Debian publique el paquete corregido para ambos avisos, incorporar el paquete
firmado, retirar la compilación local y cerrar este expediente.
