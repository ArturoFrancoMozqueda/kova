# ADR-050 — Retiro de la corrección local de picomatch

Estado: aceptada. Reemplaza [ADR-038](ADR-038-verificacion-local-picomatch.md).
Fecha: 2026-11-30.

## Contexto

ADR-038 (17-nov-2026) admitió una corrección local de `lib/parse.js` para picomatch 2.3.2, 4.0.4
y 4.0.7 por [GHSA-fc5q-39xc-vjpf / CVE-2026-112366](https://github.com/advisories/GHSA-fc5q-39xc-vjpf),
un ReDoS de severidad alta sin versión oficial corregida. La corrección exigía instalador
protegido, hashes, regresiones aisladas, comparación del catálogo de GitHub y una revisión que
vencía cada siete días; si nadie la renovaba, CI bloqueaba todas las publicaciones.

Lo que cambió:

- GitHub **retiró** el aviso el 18 de noviembre (`withdrawn_at` `2026-11-18T15:38:56Z`). El 30 de
  noviembre `npm audit` ya no reporta HIGH en ninguno de los cuatro lockfiles sin necesidad del
  parche.
- picomatch **no llega a producción**:
  - Solo lo usan herramientas de compilación y pruebas: vite, tailwindcss, vitest, chokidar,
    readdirp, anymatch, micromatch, tinyglobby, fdir, `@rollup/pluginutils` y vite-plugin-pwa.
  - `npm ls picomatch --omit=dev` está vacío en el frontend y en el gateway.
  - El bundle publicado no contiene su código.
  - El ReDoS solo se activa con patrones de archivo controlados por un atacante durante nuestra
    compilación, y eso no ocurre.
- npm sigue sin publicar una versión corregida (`latest` 4.0.7). Esperarla mantenía una renovación
  semanal sin reducir un riesgo que ya no aplica.

## Decisión

- Se retira la corrección local:
  - la receta y las fuentes (`frontend/scripts/security/picomatch/`);
  - el verificador, las regresiones y el gate de auditoría (`picomatch.mjs`,
    `picomatch-regressions.mjs`, `scripts/npm_backport.py`);
  - los guardas `pre*` de los `package.json`.
- `frontend/scripts/security/install.mjs` sigue siendo el único punto de instalación de CI,
  release, Docker y el entorno local, ahora con un `npm ci` normal.
- La auditoría de npm queda en su regla general: **cualquier** HIGH o CRITICAL bloquea, en todas
  las dependencias, incluidas las de compilación. No hay excepción ni lista de exclusión para
  picomatch: si GitHub reactiva el aviso o aparece otro HIGH, CI vuelve a bloquear sin que nadie
  tenga que recordarlo.

## Consecuencias

- Las herramientas de compilación usan picomatch oficial sin el parche: un riesgo teórico de
  lentitud solo con patrones propios. Se acepta.
- Desaparece la tarea semanal de renovar esta revisión. La de OpenSSL sin QUIC (ADR-049) sigue,
  porque esa biblioteca sí corre en producción.
- El expediente `docs/audits/PICOMATCH-2026-11-17.md` se retira; su historia queda en git.
