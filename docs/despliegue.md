# Despliegue, rollback y operación

Escrito desde el código el 2026-10-27. Las fuentes de verdad son `.github/workflows/ci.yml`,
`frontend/scripts/release.mjs`, `frontend/scripts/release-recovery.mjs` y `deploy/*/`.

## Cómo llega un cambio a producción

No hay deploy manual. **Cada push a `main` con cambios de código publica a producción** si pasa
`CI required`. Los cambios que solo tocan Markdown en `docs/`, `README.md` o `CHANGELOG.md` no
publican.

```text
PR ──► CI (suites aplicables) ──► CI required ──► merge a main
                                                     │
                       main ──► CI required ──► job "publish and verify release"
                                                     (environment: production)
```

Un push a `main` reutiliza el resultado del PR si el árbol de archivos es idéntico
(`scripts/ci_policy.py`). Los releases se serializan; nunca se cancelan entre sí.

La optimización de [ADR-029](adr/ADR-029-frontend-release-without-backend-rollout.md) está publicada
mediante [PR #335](https://github.com/ArturoFrancoMozqueda/kova/pull/335). Su retención de API y
recuperación por componente siguen pendientes de ensayo productivo; los casos automatizados sí
aprobaron. Conserva la API cuando el diff completo desde su SHA publicado sólo afecta
frontend admitido, su Worker de assets, documentación o pruebas/política de CI admitidas.
Los workflows, los proveedores de backend/Container dentro de `frontend/scripts/` y scripts
desconocidos exigen publicación completa. La comparación falla hacia publicación
completa ante historia/rutas desconocidas. Un dispatch manual sigue siendo completo.
La lista cerrada admite `frontend/scripts/capture-landing.mjs` (capturas aisladas contra
loopback, sin configuración de backend) y `specs/marketing/landing_metrics.md` (copy e
ilustraciones públicas). Sus cambios junto con la landing conservan la API publicada;
otros scripts y specs desconocidos siguen exigiendo publicación completa.
Frontend y API conservan identidades exactas independientes; el artefacto de recuperación añade
`frontendSha` y `releaseSha` sigue siendo el SHA del backend. La verificación exige cada identidad,
salud/base/proxy y oferta comercial antes y después. Un fallo del frontend no restaura un backend
que este intento no modificó. Los cambios reales de backend siguen usando la ruta completa de abajo.

### Uso de minutos de Actions

- Un cambio limitado a workflows, `scripts/ci_policy.py`, sus pruebas de costo/política y Markdown
  de documentación valida CI pero no publica otra imagen de la aplicación. Mezclar código o
  tooling desconocido conserva la publicación; un dispatch explícito sin diff ejecuta el flujo
  completo. Los cambios de CI siguen exigiendo todas las suites antes del merge.
- Markdown conserva el análisis de secretos y contratos del repositorio; omite instalar y auditar
  dependencias que no cambian. El mantenimiento semanal conserva las auditorías actualizadas.
- El parser y antivirus se construyen cuando cambia su código, configuración, dependencias o
  infraestructura. Un merge de código ajeno al parser no lo reconstruye sólo por llegar a `main`.
- Cuando CI llama al mantenimiento para comprobar reproducibilidad/SBOM, omite los tres jobs de
  auditoría que el mismo CI ya exige: dependencias e imágenes nativa/parser. La ejecución semanal
  o manual del mantenimiento conserva esos jobs y no relaja umbrales de vulnerabilidades.
- Stripe sandbox, restauración y mantenimiento de fotos siguen siendo manuales; aceptación del
  backend también sirve como workflow reutilizable. No ejecutar nuevamente los drills sin un
  cambio que afecte su alcance o una necesidad de recuperación verificable.
- Respaldos, purga de cuentas, avisos de trial y preparación fiscal conservan su programación.
  Los workflows históricos sin archivo `Prepare Café Cortés demo` y `Production verification`
  quedaron deshabilitados en GitHub. Su historial se conserva; deshabilitarlos no recupera minutos
  consumidos. La verificación de publicación vigente forma parte de `CI and release`.

El número de ejecuciones no equivale a minutos facturados. La revisión del 9 de noviembre encontró
153 ejecuciones desde el 3 de noviembre: 74 CI, 31 drills manuales de Stripe y 8 restauraciones,
además de los jobs operativos. No atribuir un porcentaje de ahorro sin medir el consumo posterior.

## Pasos del job de release

1. **Capturar producción actual.** Lee `release_sha` de `https://api.kovasuite.com/health`,
   verifica las identidades exactas e independientes del sitio/API, base y proxy, y guarda
   el rollback original antes de la preparación y `release-rollback-<sha>-attempt-<n>` después
   (7 días). Cada intento conserva su captura sin sobrescribir la anterior:
   - el deployment de Vercel que está sirviendo,
   - la versión exacta del Worker `kova-frontend`,
   - las versiones de `kova-backend-jobs`, `kova-backend` y `kova-backend-gateway`,
   - la imagen del Container nativo.
   - los slots independientes, sus versiones/imágenes, SHA/proceso activo y fuente del holder,
     cuando se usa [ADR-030](adr/ADR-030-independent-native-api-slots.md).

   Si algo falta o es incoherente, el release se detiene. Si desde el holder revisado solo cambiaron
   `package.json` o `package-lock.json` de `deploy/cloudflare-native`, el release construye el holder
   desde ambos commits y continúa solo si el resultado es idéntico byte a byte
   ([ADR-051](adr/ADR-051-holder-nativo-por-build-identico.md)). La preparación inicial de ADR-030
   añade sólo entrypoints privados y conserva la imagen/proceso legado; se captura su estado
   estable antes de publicar una API candidata. El ensayo productivo y sus límites están
   registrados en [continuidad observada](#continuidad-observada-y-pendiente).
2. **Candidato.** Construye el frontend en Vercel como deployment inmutable (`*.vercel.app`) sin
   asignar dominios.
3. **Backend** (fase `candidate`):
   1. `alembic upgrade head` con `SUPABASE_DB_URL`.
   2. Publica jobs y elige el slot inactivo blue/green. Antes de reutilizarlo, exige su lease
      de cinco minutos y cero respuestas abiertas, sin cambiar la instancia que atiende.
   3. Construye la imagen nativa (linux/amd64) y publica sólo el Worker/aplicación de ese slot.
      El gateway conserva la ruta anterior mientras su sonda fija comprueba arranque, SHA,
      base y oferta comercial. No se transmiten credenciales/cookies de callers a la sonda.
      Si el slot reutilizado ya tenía el mismo SHA (reintento del mismo commit), antes de publicar
      se registra el proceso que lo atiende; ese proceso nunca cuenta como preparado, sólo uno que
      aparezca después de la imagen nueva. Si no responde en 60 segundos, se registra
      `native_same_sha_slot_process_unidentified` y la aceptación estricta sigue siendo la defensa.
   4. Comprueba que la API anterior conserva versión y proceso; cambia sólo el binding del
      gateway. La aceptación directa/proxy exige el proceso preparado, incluso si ambos slots
      llevan el mismo SHA. Ante fallo, la recuperación vuelve al slot anterior sin rollout
      de su imagen/controlador y lo prepara antes de mover tráfico si estaba apagado. El
      slot anterior se conserva treinta minutos y después puede apagarse sin afectar al activo.
      ADR-024–ADR-027 permanecen para la recuperación histórica.
4. **Verificar el candidato** contra el backend nuevo. El ejecutable de release también compara
   `/api/v1/billing/plans` por API directa y proxy del candidato con la oferta revisada en
   `frontend/scripts/release-billing-offer.mjs`: revisión coincidente, planes exactos, importe,
   MXN, mensualidad, capacidades, límites y tratamiento inclusivo de los precios nuevos.
   La revisión se ancla al catálogo del backend aprobado. Se vuelve a comprobar después
   de la aceptación pública. Un sitio sano con una oferta incorrecta no se promueve.
5. **Promoción** (fase `promotion`): publica los mismos archivos estáticos al Worker
   `kova-frontend` y promueve Vercel.
6. **Aceptación** (fase `acceptance`): espera que `kovasuite.com` y `api.kovasuite.com` sirvan el
   SHA nuevo y corre la verificación pública completa.

El job tiene un timeout de 90 minutos.

La publicación y la recuperación comparten la misma instancia del proveedor de backend para
conservar el proceso esperado después de restaurar el gateway. Un proveedor de recuperación
independiente dejaría al verificador esperando el proceso candidato que acaba de retirarse.

Después de la primera sonda, la aceptación nativa (`scripts/check_native_resident.py`) exige que
el proceso objetivo se sostenga cuando hay un cambio de proceso:

- **Barridos de estabilidad:** sólo `/health` y `/health/db`, ocho lecturas cada uno y cada tres
  segundos.
- **Ventana:** al menos 45 segundos y cuatro barridos seguidos sólo del proceso objetivo.
- **Proceso anterior:** si aparece exactamente el capturado, cuya salud debe acreditar SHA y
  controlador anteriores, la ventana vuelve a empezar.
- **Barrido final:** después de la ventana corren los 25 contratos, el presupuesto de latencia y
  una sola sonda POST inválida de login. Si ahí aparece el proceso anterior, la ventana reinicia.
- **Presupuesto:** 300 segundos en total, con cada request limitado por el tiempo restante.

Un barrido limpio no basta: el 30 de noviembre de 2026 el gateway anterior siguió respondiendo
unos 30 segundos después de uno. Procesos ajenos, SHA inesperados, errores de contrato, transporte
o latencia siguen fallando de inmediato, aunque el mismo barrido también vea el proceso anterior.
Sin cambio de proceso, basta un barrido completo como antes.

### Llamadas a la API de Cloudflare

Captura, preparación, publicación y recuperación usan el CLI `cf` fijado en `1.0.0-beta.18`
(`deploy/cloudflare*/package.json`). Es una beta que construye su cliente de API sin reintentos
(`maxRetries: 0`). Según la revisión del 30 de noviembre, `1.0.0-rc.7` tampoco reintenta y renombra
opciones, así que actualizarlo no lo resuelve. Por eso
`runProviderCommand` (`frontend/scripts/release-recovery.mjs`) repite los comandos `cf` según
`frontend/scripts/cloudflare-cli-retry.mjs`:

- **Clasificación:** el stderr de `cf` se sigue mostrando completo en el log del job. Sólo se
  conserva en memoria la cola necesaria para clasificar el fallo; nunca se guarda ni se incluye en
  el error. Las clases son:
  - `throttle`: código 971 o HTTP 429;
  - `server`: código 10500, HTTP 5xx o "internal server error";
  - `network`: reset, timeout o socket.
- **Lecturas** (`list`, `get` y cualquier `--dry-run`): se repiten ante cualquier clase.
- **Mutaciones** (todo lo demás, incluidos comandos no reconocidos): se repiten sólo ante
  `throttle`, porque Cloudflare rechazó la solicitud sin aplicarla. Un 5xx o un fallo de red en una
  mutación puede haberse aplicado, así que falla hacia la recuperación por fase.
- **Límites:** hasta 5 intentos dentro de 2 minutos, con espera exponencial de 3, 6, 12 y 24
  segundos y jitter (entre la mitad y el total de cada paso). Si el error reporta una espera, se
  respeta. Cada reintento registra `cloudflare_cli_retry` con clase, intento y espera.
- **Identidad:** un reintento repite exactamente el mismo comando. Los llamadores conservan todas
  sus comprobaciones de versión, SHA y proceso.

El sondeo de metadatos del bootstrap de ADR-030 consulta cada 3 segundos en lugar de cada uno.

El [release 46490679620](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/46490679620)
(30 de noviembre) falló dos veces antes de cambiar producción por errores transitorios de un solo
intento: 971/429 al capturar `kova-frontend` y 10500/500 al inspeccionar `kova-api-green` en la
preparación. Producción siguió en `e6d83084`.

## Recuperación automática

Si algo falla después de empezar a modificar producción, `release-recovery.mjs` restaura según la
última fase alcanzada:

| Fase | Qué restaura |
|---|---|
| `candidate` | Slots: gateway exacto y jobs, preparando antes la API anterior; artefactos históricos: tres Workers e imagen capturados |
| `promotion` / `acceptance` | Con Cloudflare sirviendo el sitio: Worker `kova-frontend`, luego el backend y al final el dominio de respaldo en Vercel. Sin Cloudflare: Vercel y después el backend |

Después vuelve a verificar todo contra el SHA anterior. Reglas:

- **La base de datos nunca se revierte.** Por eso cada migración debe funcionar también con la
  versión anterior de la app.
- La recuperación verifica el artefacto anterior sin exigirle la oferta comercial nueva. Apagar
  nuevas ofertas no elimina las referencias de los Prices que necesitan las suscripciones existentes.
- Las verificaciones rechazan redirecciones HTTP; un header de bypass del candidato no se
  reenvía a otro origen. La aceptación pública no utiliza bypass.
- Con Cloudflare sirviendo el sitio, Vercel es sólo respaldo: la recuperación reasigna su dominio
  de producción con `vercel alias set` al deployment capturado y no usa `vercel rollback`. Vercel
  Hobby sólo permite volver al deployment de producción inmediato anterior, así que un segundo
  rollback en el mismo release falla con 402. Si reasignar el dominio falla, la recuperación igual
  restaura y verifica sitio y API, y después termina en `RECOVERY_BLOCKED` indicando que falta el
  respaldo de Vercel.
- Un release recuperado deja CI en rojo (`RELEASE_FAILED_RECOVERED`).
- `RECOVERY_BLOCKED` es un incidente: no reintentes a ciegas. Revisa el estado en Cloudflare
  (incluido un rollout de Container en curso) y usa el artefacto `release-rollback-<sha>-attempt-<n>`
  exacto de ese intento (los históricos pueden no incluir el sufijo). Nunca elijas versiones
  "por la más reciente".

## Configuración del entorno `production` en GitHub

Variables (`vars`):

| Variable | Valor esperado | Efecto |
|---|---|---|
| `KOVA_CLOUDFLARE_FRONTEND` | `1` | Rutas `kovasuite.com/*` y `www` en el Worker del frontend |
| `KOVA_CLOUDFLARE_BACKEND` | `1` | Dominio `api.kovasuite.com` en el gateway; el release falla si falta |
| `KOVA_NATIVE_BACKEND` | `1` | Backend en Container nativo en lugar de Python Workers |
| `KOVA_HYPERDRIVE_APP_ID`, `KOVA_HYPERDRIVE_PRIVILEGED_ID` | IDs | Bindings de Hyperdrive |
| `STRIPE_ESENCIAL_PRICE_ID` | `price_…` | Precio público de Esencial, enviado a API y jobs |
| `STRIPE_GESTION_PRICE_ID` | `price_…` distinto del anterior | Precio público de Gestión, enviado a API y jobs |
| `STRIPE_STANDARD_PORTAL_CONFIGURATION_ID` | `bpc_…` | Configuración de Portal para acuerdos Standard |
| `STRIPE_TIERED_PORTAL_CONFIGURATION_ID` | `bpc_…` | Configuración de Portal para la nueva cohorte |

Secretos (solo nombres, nunca valores): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`SUPABASE_DB_URL`, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `VERCEL_URL`,
`VERCEL_AUTOMATION_BYPASS_SECRET`.

Los secretos de runtime de la app (Stripe, Resend, sesión, URLs de base) viven sellados en
Cloudflare, no en GitHub. Las publicaciones no los rotan ni los leen.

### Preparación de los identificadores comerciales

Los cuatro IDs anteriores son configuración pública, no credenciales. El job de release los toma
del environment `production` y los declara como bindings TEXT versionados en `kova-backend` y
`kova-backend-jobs`; el gateway y el frontend no los reciben. No se incluyen en argumentos de
Docker ni se copian claves o URLs de base. `STRIPE_STANDARD_PRICE_ID` conserva su binding anterior
y no pertenece a esta allowlist.

La configuración es todo o nada: cuatro IDs con formato válido y dos precios distintos. La
ausencia total sigue admitida para CI/local y despliegues previos; una configuración parcial o
malformada falla antes de migrar o publicar. Los dos campos de Portal pueden compartir un ID
básico si los cambios de suscripción están deshabilitados. Para habilitar cambios por cohorte se
requiere su configuración aceptada, preservando la prohibición de cambios de plan para Standard.
Validar el formato de un ID no acredita su cuenta, modo, importe ni tratamiento fiscal en Stripe.

El release revisa solo nombres de bindings sellados de ambos Workers. Si alguno de los cuatro
IDs ya existe como secreto, se detiene antes de modificar servicios: no convierte tipos, no lee
su valor y no lo elimina automáticamente. Cualquier migración de ese binding debe revisarse
expresamente. No se usa `provision_once` para instalar precios.

El comparador fijado de `cf` admite únicamente esos cuatro IDs y la transición de SHA capturada
para API/jobs. Exige que los valores del artefacto coincidan con los inputs públicos del release;
el resto de variables, flags, referencias a secretos y recursos conserva la comparación estricta.
La recuperación restaura las versiones exactas capturadas, sin reconstruir con los IDs actuales
ni usar `--bypass-deployment-checks`.

Esta preparación conserva `BILLING_TIERED_PLANS_ENABLED=false` y
`BILLING_PORTAL_ENABLED=false` en el controlador nativo. No activa altas, Portal ni cambios de
suscripción. El primer release preparatorio todavía captura como rollback una versión anterior
sin esos IDs: es seguro mientras la oferta siga apagada. Antes de activar, debe haber terminado
ese release y la siguiente publicación debe capturar como base aceptada versiones que ya
contengan los cuatro bindings en API y jobs. No usar el artefacto anterior al transporte como
base de una activación. Tampoco retirar los IDs al apagar ofertas: siguen siendo necesarios para
resolver acuerdos tiered ya asignados.

Peligro: **no** hagas un deploy de preview del Worker del frontend sin
`KOVA_CLOUDFLARE_FRONTEND=1`, porque quita las rutas de producción. Usa siempre el workflow.

## Base de datos

- Supabase Postgres, un proyecto por entorno. Solo como Postgres; las migraciones son de Alembic.
- Rol runtime `kova_app`, creado con `backend/scripts/provision_app_role.sql`, sin `BYPASSRLS`.
  Producción no arranca si el rol runtime puede saltarse RLS o si una tabla de tenant no tiene
  RLS forzado.
- El backend nativo tiene su propio login, que hereda solo de `kova_app`. Se aprovisionó una vez
  con `native-backend.yml` (`provision_once`); **no lo repitas**.

## Backups y restore

- `db-backup.yml`: `pg_dump` diario 09:00 UTC → R2 (`supabase/postgres/`), retención 7 días.
  Secretos: `SUPABASE_DB_URL`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`,
  `CLOUDFLARE_ACCOUNT_ID`.
- Supabase mantiene además sus backups físicos.
- Restore: [runbooks/restore-supabase-backup.md](runbooks/restore-supabase-backup.md) y el workflow
  manual `db-restore-drill.yml`.

## Verificación manual

```bash
curl -s https://api.kovasuite.com/health
```

```bash
curl -s https://api.kovasuite.com/health/db
```

La aceptación del backend residente (latencia, identidad del proceso, caché de fotos públicas) se
puede repetir con el workflow manual `native-backend.yml` (`verify_public_images=true`).

## Costos y límites

- Cuenta Cloudflare en Workers Paid. El frontend y el gateway limitan CPU a 100 ms por invocación;
  la API y los jobs, a 30 s.
- `KOVA_BUDGET_PAUSED=1` en `kova-backend-jobs` pausa los jobs sin perder trabajo pendiente.
- Detalle de precios del Container y de alertas: `deploy/cloudflare-native/README.md` y
  `deploy/cloudflare-backend/README.md`.

## Protección de main

El corte del 29 de octubre registraba protección de ramas, pero no acredita el estado actual.
El 9 de noviembre la API de protección devolvió HTTP 403 indicando que el repositorio privado
necesita GitHub Pro o visibilidad pública para esa función. Auto-merge aceptó el PR #332 antes
de terminar sus checks. No describir la protección para administradores como vigente.

Antes de fusionar, esperar a que la ejecución completa de `CI and release` del SHA revisado
termine con `success`, confirmar que no cambió el head y fusionar ese commit exacto. No confiar
en `--auto` para esperar checks sin protección disponible ni saltar validaciones con `--admin`.
La identidad del árbol debe coincidir para reutilizar una aceptación. El job de publicación sigue
exigiendo `CI required` exitoso, sin fallos ignorados, y los cambios sólo de CI no publican la app.
No se cambió el plan, la visibilidad ni los permisos del repositorio.


## Continuidad observada y pendiente

### Recuperación bloqueada por Vercel el 30 de noviembre de 2026

El [release 46463828421](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/46463828421) del
PR #417 (`e6d830843a8ca967ed42a2a67d49ab7f5c648336`, migración aditiva `0120`) necesitó tres
intentos.

1. **Primer intento:** la aceptación nativa vio todavía el proceso anterior (`Backend commit
   mismatch`) y terminó en `RELEASE_FAILED_RECOVERED` con frontend y API en `d4f575c1`. La
   migración ya estaba aplicada y la versión anterior la ignora.
2. **Segundo intento:** se reintentó con aprobación del dueño. La aceptación rechazó un proceso
   nuevo distinto del capturado (`Unexpected native process during independent API publication`).
   La recuperación restauró el Worker del frontend, pero Vercel Hobby rechazó el segundo rollback
   del mismo release ("To rollback further than the previous production deployment, upgrade to
   pro", 402) y terminó en `RECOVERY_BLOCKED` antes de restaurar el backend.
   - **Estado resultante:** API en `e6d83084`, sitio en `d4f575c1`. Era funcional porque el
     contrato de la API solo agregaba campos.
   - **Verificación de solo lectura:** seis lecturas consecutivas del mismo SHA de API, proxy del
     sitio y `/health/db` en 200. La memoria del contenedor en CI rondó 205 MB de 256 MB, igual que
     las versiones anteriores.
3. **Tercer intento:** se reintentó con aprobación del dueño y terminó en éxito.
   - Aceptó `e6d83084` con 25 contratos nativos del mismo proceso (178 ms de mediana).
   - La comprobación posterior confirmó el mismo SHA en API y sitio, proxy y base en 200 y las
     rutas nuevas respondiendo.

Causas confirmadas en los logs de los tres intentos:

- **Primer intento:** el gateway cambió de slot a las 16:50:10 UTC.
  - La aceptación del candidato pasó tres segundos después sin ver el proceso anterior.
  - La de la aceptación pública lo vio una vez y aceptó el barrido siguiente.
  - Segundos después, `verify-deployment` todavía leyó `d4f575c1` directo en la API. La propagación
    del gateway era intermitente y un barrido limpio no lo demostraba.
- **Segundo intento:** reutilizó el slot blue, que conservaba el proceso del primer intento con el
  mismo SHA `e6d83084`.
  - Ese proceso respondió la sonda del candidato con SHA, base y oferta correctos cinco segundos
    después de publicar la imagen nueva (en los otros intentos la preparación tardó unos 90
    segundos) y quedó como proceso esperado.
  - Durante la aceptación, el proceso de la imagen nueva lo reemplazó y la verificación estricta lo
    rechazó como ajeno.
- **Recuperación bloqueada:** restauraba Vercel con `vercel rollback` antes del backend. Vercel Hobby
  rechazó el segundo rollback del mismo release y la API quedó sin restaurar.

Corrección (scripts de release):

- la aceptación nativa exige la ventana de estabilidad descrita en
  [Pasos del job de release](#pasos-del-job-de-release);
- un reintento del mismo commit no acepta el proceso que ya atendía el slot reutilizado;
- con Cloudflare sirviendo el sitio, la recuperación restaura el backend antes de Vercel y reasigna
  sólo su dominio, sin depender de un rollback limitado por el plan.

Las pruebas reproducen las tres secuencias. El
[release 46500360701](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/46500360701) del
PR #419 (`5eef6dbe663abaf551db53e934b8c1b77eedc586`, que también publicó #420) fue el primero con la
corrección.
- Aceptó al primer intento, sin recuperación, a las 20:11:56 UTC del 30 de noviembre.
- No necesitó reintentos de la API de Cloudflare.
- La comprobación posterior confirmó el mismo SHA en API y sitio, y base y proxy en 200.

Un release sin errores no ejercita los reintentos ni la nueva recuperación; eso queda cubierto por
las pruebas hasta que un error transitorio real aparezca. `RECOVERY_BLOCKED` sigue siendo un
incidente y no se reintenta sin verificar identidades.

### Recuperación verificada el 12 de noviembre de 2026

El [intento 43271461099](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/43271461099)
del PR #343 superó el bloqueo previo de drenado y preparó el slot green, pero rechazó la identidad
durante la aceptación nativa. Restauró gateway y jobs; el monitor terminó en `RECOVERY_BLOCKED`
porque el proveedor que esperaba el proceso conservaba el candidato en memoria, mientras otra
instancia había efectuado la restauración. No se reintentó ese workflow ni se forzó un drenado.

Antes del PR #344 se comprobó el artefacto exacto de ese intento: coincidieron versiones de
gateway, jobs, holder y frontend, además de versión, imagen y namespace del slot blue activo.
API, sitio, proxy y base aprobaron con `9cceaf24cad3800934e072fba4b608e34f865e04`; los 25 contratos
nativos aceptaron el proceso original. Dos barridos independientes no observaron cambios de proceso
y el último midió 309 ms de mediana y 605 ms de máximo. El incidente quedó resuelto por estas
comprobaciones; el workflow fallido conserva su resultado rojo.

El [PR #344](https://github.com/ArturoFrancoMozqueda/kova/pull/344) comparte la instancia de backend
entre publicación, restauración y espera, y acota el tratamiento del proceso anterior durante
propagación. Las regresiones incluyen la composición real del proveedor y el rechazo de identidades
ajenas, errores de contrato y reintentos POST. Aprobaron 160 pruebas enfocadas de publicación
(una omitida por plataforma), 108 pruebas Python de scripts y el CI completo del SHA revisado.

El [release 43279827960](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/43279827960)
terminó en éxito y aceptó `3be0dac411e4f3de85fa55e228d616b13140b2fb` a las 18:40:45 UTC. Durante
la propagación detectó cuatro veces el proceso anterior capturado y repitió sólo lecturas;
después aceptó los 25 contratos completos del proceso nuevo. El barrido público final midió
308 ms de mediana y 556 ms de máximo. La comprobación independiente posterior confirmó el mismo
SHA en API/frontend y acceso a sitio, proxy y base. No hubo recuperación en este intento.

El [release 42729913216](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/42729913216)
terminó saludable sobre `4aeaa973044d`. La observación confirmó el controlador nuevo atendiendo
con la imagen anterior y sus marcadores originales antes del cambio. Aun así, durante la
sustitución hubo 503 y solicitudes que excedieron treinta segundos. La primera respuesta con
imagen/controlador nuevos se completó a las 01:01:49 UTC del 10 de noviembre de 2026. La aceptación
final de los 25 contratos no acredita continuidad durante el rollout.

La espera de ADR-027 y el cierre HTTP privado de ADR-028 no preparan una segunda instancia.
ADR-029 evita reiniciar el backend por cambios exclusivos de frontend; no acredita continuidad
de un rollout que cambie la imagen de backend. El [CI del PR #335](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/42920385016)
aprobó, además de 223 pruebas locales de release y 101 del repositorio. El árbol fusionado coincide
con el árbol verificado por ese CI.

La [instalación inicial](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/42921604525)
terminó con aceptación exitosa sobre `1909753ef501`. Como cambió el workflow, el plan exigió
publicación completa. En las sondas de API directa y proxy, iniciadas cada diez segundos, hubo
cuatro rondas consecutivas con timeout de ocho segundos entre las 23:24:21 y 23:24:51 UTC del
10 de noviembre. Una sonda de `/health/db` también agotó su espera durante el reemplazo; eso no
demuestra una caída independiente de Supabase. La API volvió a responder con imagen/controlador
y proceso nuevos en la muestra de las 23:25:01 UTC. El frontend publicó su identidad nueva y
la base volvió a verificarse accesible. Esta instalación confirma el corte pendiente; no es un
ensayo productivo de publicación exclusiva de frontend ni de su recuperación sin reinicio.

### Reemplazo independiente publicado

[PR #337](https://github.com/ArturoFrancoMozqueda/kova/pull/337) implementó ADR-030 sobre
`b68d921a4b313720c7ba62d8df09be166d2f9e8a`. El [CI del head revisado](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/42939865900)
aprobó antes del merge. Validación local: 343 comprobaciones JavaScript aprobadas, 13 omisiones
opcionales existentes, 101 pruebas Python del repositorio, OPS, ESLint, actionlint, RPC real en
workerd, comparadores reales del CLI, bundles y dry runs sin publicación.

El [release 42940889466](https://github.com/ArturoFrancoMozqueda/kova/actions/runs/42940889466)
aprobó dos veces el 11 de noviembre UTC (10 de noviembre CDMX):

- Intento 1, 01:49:46–01:55:45 UTC: conservó el proceso legado `eddb29da…`, instaló los entrypoints
  privados con la imagen original y preparó green antes de promoverlo. Primera sonda nueva a las
  01:55:22 UTC, proceso `a8c66e05…`.
- Intento 2, 01:56:19–02:01:26 UTC: se repitió sólo el job de publicación, conservando los gates de
  CI aprobados y capturas distintas por intento. Green siguió atendiendo mientras se preparó blue.
  El SHA era el mismo; la aceptación exigió el proceso nuevo `b600b6de…`, observado a las 02:01:03 UTC.
- Recuperación caliente: se validó el artefacto del intento 2, la versión intacta del holder y la
  identidad exacta de green. Se preparó su sonda y se restauró exclusivamente la versión capturada
  del gateway. El ejecutor rechazaba cualquier build/upload, otra mutación o versión no capturada.
  A las 02:03:32 UTC la aceptación directa/proxy confirmó el mismo proceso green `a8c66e05…`.
  La operación completa, incluida propagación/verificación, tardó 36,160 ms; blue siguió atendiendo
  hasta el cambio. No hubo rollout de imágenes ni restauración de jobs/frontend en este drill de API.

La observación externa, con límite de ocho segundos e intervalos de diez segundos (base cada
treinta), reunió 343 sondas entre 01:41:08 y 02:05:43 UTC. Desde la primera respuesta nueva hubo
147 sondas sin errores, incluyendo green → blue y el regreso a green. Se conservan dos fallos
anteriores del bootstrap: `/health/db` a las 01:52:09 y `/health` a las 01:52:29 UTC agotaron ocho
segundos con `URLError`, sin estado HTTP. Las sondas de proxy de esas rondas respondieron y el
proceso legado no cambió. Una consulta agregada de la aplicación legada en Cloudflare, limitada a
`/health` y `/health/db` entre 01:51 y 01:54 UTC, encontró 46 respuestas HTTP 200 y un máximo interno
de 63.31 ms. Esto no identifica ni descarta una incidencia del trayecto de red/edge; esos dos
timeouts siguen sin causa demostrada y no se presentan como lecturas exitosas.

Después de recuperar green aprobaron de nuevo sitio, proxy, base, identidades y oferta tiered;
los 25 contratos nativos conservaron proceso (mediana 431 ms, máximo 751 ms). Supabase mostró
9 conexiones de cliente durante la primera coexistencia y 14 después, con máximo 60 y tres
reservadas, sin otras sesiones activas ni transacciones idle abiertas en esas muestras. No se
cambiaron pools, roles, RLS, base, secretos, precios o suscripciones. No se hizo otro cobro ni envío
de correo. Las cifras son muestras de capacidad, no una medición del límite de clientes del pooler.

Queda aceptado el reemplazo independiente y la recuperación caliente de API en esta ventana.
El apagado por inactividad y la recuperación desde frío tienen cobertura automatizada; este
ensayo no esperó treinta minutos para acreditarlos en producción. Tampoco prueba recuperación
regional, futuras migraciones DDL, hardware, retención exclusiva de frontend ni disponibilidad
global sin fallos. Los dos timeouts iniciales quedan como observación sin atribuir, no como prueba
de una caída de Supabase ni de un reinicio del backend.
