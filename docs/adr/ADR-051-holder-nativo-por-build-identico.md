# ADR-051 — Aceptar cambios de dependencias del holder nativo si su build es idéntico

Estado: aceptada. Reemplaza en parte [ADR-030](ADR-030-independent-native-api-slots.md): solo la
regla que bloquea cambios en `deploy/cloudflare-native/package.json` y `package-lock.json`.
Fecha: 2026-12-04.

## Contexto

ADR-030 guarda en `kova-backend` el SHA revisado del holder privado de settings y límites
(`KOVA_NATIVE_CORE_SOURCE_SHA`). Antes de cada release, `native-blue-green-provider.mjs` compara
contra ese SHA una lista de archivos (`coreFiles`); cualquier diferencia exige una migración de
control plane explícita, porque los releases normales nunca vuelven a desplegar el holder.

La lista incluía el `package.json` y el lockfile del proyecto nativo. El 4 de diciembre de 2026,
[#430](https://github.com/ArturoFrancoMozqueda/kova/pull/430) subió `ws` a 8.23.1 por
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), que el gate de
dependencias ([ADR-050](ADR-050-retiro-correccion-local-picomatch.md)) bloquea sin excepciones.
`ws` solo lo usa miniflare, el simulador local del CLI `cf`. El release se detuvo antes de publicar
y producción no cambió, pero el bloqueo quedaba permanente: revertir el lockfile hacía fallar el
gate de seguridad, y mantenerlo hacía fallar el candado nativo.

Un manifiesto de dependencias llega al holder solo a través de su build: el bundle de esbuild y la
configuración que generan `@cloudflare/config` y `cf`. Si ese build no cambia, el holder en
ejecución sigue siendo exactamente el que el repositorio describe.

## Decisión

- Los archivos fuente del holder (`entry.mjs`, `rate-limit.mjs`, `policy.mjs`, configuración,
  `deploy/*.mjs`, etc.) siguen bloqueando ante cualquier diferencia, sin excepción.
- Si solo cambian `deploy/cloudflare-native/package.json` o `package-lock.json`,
  `native-holder-build.mjs` construye el holder desde el SHA revisado y desde el SHA del release:
  - cada uno en su propio `git worktree`, con `npm ci` limpio (`security/install.mjs`);
  - con la misma identidad de marcador (SHA, imagen e IDs de Hyperdrive ficticios) y sin
    credenciales: el entorno solo lleva `PATH`, `HOME` y `TMPDIR`;
  - sin desplegar nada.
- El release continúa solo si `.cloudflare/output` es idéntico byte a byte en ambos builds y
  contiene bundle, configuración del Worker y configuración raíz. Cualquier diferencia, archivo de
  más o de menos, build vacío o error mantiene el bloqueo y exige la migración de ADR-030.
- El holder instalado no se vuelve a desplegar y `KOVA_NATIVE_CORE_SOURCE_SHA` no cambia.

## Consecuencias

- Las actualizaciones de seguridad de herramientas de desarrollo ya no congelan los releases.
- Un cambio de dependencia que sí altera el holder (esbuild, `@cloudflare/containers`, la salida
  de configuración de `cf`) sigue bloqueando, igual que antes.
- La preparación del release tarda alrededor de un minuto más cuando cambian los manifiestos
  (dos `npm ci` y dos builds); sin ese cambio, el costo es cero.
- Pruebas: `frontend/scripts/native-holder-build.test.mjs` y los casos de manifiestos en
  `native-blue-green-provider.test.mjs`. Comprobado contra commits reales: `32d1735b` → `11a28971`
  (solo `ws`) da build idéntico; `b68d921a^` → `b68d921a` (cambio real del holder) no.
