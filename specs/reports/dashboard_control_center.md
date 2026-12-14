# Centro de control del negocio

## Organización compartida con el menú

El Panel agrupa herramientas en los mismos cinco ámbitos de `workspaceGroups`: Menú y ventas,
Clientes y atención, Productos y operación, Análisis y finanzas y Configuración. Las rutas y sus
nombres provienen de la misma fuente que la navegación, conservando los destinos permitidos por
el shell. Caja, Pedidos y Ventas también aparecen en el área de ventas.

La API conserva sus seis áreas técnicas y las definiciones de métricas. La presentación ubica
cada métrica junto al destino real de su acción, sin duplicarla ni inventar ceros. Al combinar
fuentes, un error parcial se anuncia sin ocultar cifras independientes confirmadas. Se muestran
dos prioridades por tarjeta; las demás siguen disponibles en «Ver detalle y herramientas».

## Consulta y autorización

`GET /api/v1/reports/dashboard?period=day|week|month&branch_id=all|UUID`
amplía el overview con `control_center`. Omitir `branch_id` conserva la respuesta
anterior. Se mantienen permiso de reportes, acceso comercial y caché privada
no-store. La UI solicita todas al entrar; miembros con `allowed_branch_id` sólo
pueden consultar su sucursal, incluso solicitando `all`. El servidor rechaza
sucursales ajenas y restaura el contexto operativo después de la supervisión.

## Proyección y definiciones

- `scope` declara alcance efectivo y permiso para consultar todas.
- `branches` contiene opciones autorizadas; `branch_sales` sólo el alcance
  consultado, incluyendo sucursales sin ventas. Contiene órdenes completadas,
  ventas netas, ticket, participación, stock bajo, turnos abiertos y señales.
  Las ventas usan la cohorte y devoluciones del reporte por sucursal existente.
- `areas` ofrece métricas tipadas para seis áreas. Cada métrica declara su base:
  `current`, `period`, `today` o `business`. Catálogo y clientes son globales.
- `generated_at` indica actualización; la UI usa la zona horaria del negocio.
- `alerts` agrupa por tipo y sucursal, con cantidad, ruta y prioridad. Son
  señales, no registros únicos entre categorías: un pedido puede aparecer en varias.
- Se muestran hasta 12 grupos, ordenados por prioridad, cantidad y sucursal.
  `alert_groups_total`, `priority_counts` y señales por sucursal se calculan antes
  del límite; `alerts_has_more` comunica que hay más grupos.

Los totales provienen de agregados SQL, nunca del tamaño de listas paginadas.
Todos filtran tenant y sucursales autorizadas. Inventario se evalúa por posición
producto/sucursal, incluyendo productos activos sin movimientos; no se compensa
un faltante con otra sucursal. Disponible es físico menos reservado, mínimo cero.
Lotes vencidos o por vencer en siete días requieren saldo físico positivo.
Conflictos cuentan pedidos distintos, incluidos déficits de lote.

Caja usa apertura + cobros en efectivo + entradas − salidas − pagos de devolución.
Pedidos activos se desglosan por estado, entrega vencida y falta de venta cobrada.
Compras pendientes/parciales se consultan por estado persistido.
Clientes incluye oportunidades abiertas, próximas acciones no vacías vencidas,
solicitudes nuevas, seguimientos pendientes y cotizaciones vigentes. Agenda cuenta
citas programadas de hoy, citas pasadas sin actualizar y recordatorios vencidos
únicamente de la versión vigente de una cita programada. Atención incluye casos
abiertos/vencidos, conversaciones abiertas y borradores internos.

Conciliación descuenta coincidencias confirmadas de los saldos sin asignar.
Gastos y utilidad requieren `margin_reports` y permiso de gastos; utilidad sin
costos suficientes permanece nula. Lealtad, equipo, suscripción y fiscal mantienen
sus permisos; lealtad es exclusiva del dueño también en navegación. Fiscal consulta
preparación registrada y pendientes `live`: un CFDI de prueba no implica preparación
productiva. WhatsApp usa la disponibilidad declarada por el backend, sin inventar
una conexión ni contactar al proveedor.

Cada área opcional se aísla con savepoint: un fallo SQL produce `unavailable`, sin
métricas ni alertas parciales. La UI comunica lectura parcial y nunca convierte
el fallo en cero pendientes. No requiere migraciones ni nuevas acciones externas.

## Comparativo del periodo en curso (2026-12-13)

El periodo del Panel termina ahora; su comparativo es el periodo anterior hasta la misma hora local
(`previous_comparable_summary`, con `as_of`), rotulado «vs ayer a esta hora» o «a esta hora» en 7 y
30 días. `previous_summary` conserva el periodo anterior completo. En «Hoy» la gráfica horaria se
detiene en la hora en curso y dibuja ayer completo (`previous_hourly`) como línea punteada; las horas
futuras no se ofrecen ni se dibujan como $0. Ventas y ticket promedio muestran su variación sólo con
la base que ya devuelve ese resumen (ticket con al menos cinco ventas). Un backend anterior sin estos
campos conserva el comparativo completo y su rótulo original. Definición en
`docs/report-metric-definitions.md`.

## Navegación y dispositivo

Filtrar o cambiar periodo sólo cambia la consulta. Abrir una herramienta operativa
desde todas pide elegir sucursal. Abrir otra sucursal requiere confirmar el cambio
operativo y el vaciado del carrito/cambios sin guardar; cancelar conserva Caja.
La navegación global no requiere cambiar sucursal.

Sincronización lee sólo la cola local del dispositivo y tenant actual. Espera las
tres lecturas antes de afirmar cantidades. No modifica registros, idempotencia ni
el trabajador de sincronización. El fallback anterior explicita su alcance operativo.

## Jerarquía visual (2026-10-24)

Panel presenta primero cifras y gráfico horario/diario del overview; después
compara sucursales, productos, horas y cobros. Cada área expone dos señales y
permite expandir el resto. Los tres primeros grupos de pendientes se muestran
inicialmente y el resto se puede expandir sin alterar el límite ni los totales
backend. Análisis conserva rangos personalizados y lectura profunda, con
navegación hacia rentabilidad, operación, reposición/productos y plan de acción.

La carga conserva esa misma jerarquía: alcance, cuatro cifras, gráfica con
atención, sucursales, desgloses y áreas. Los placeholders reservan la forma del
contenido final; no se muestra el menú alternativo de áreas antes del reporte.
Al cambiar periodo o alcance se retiran las cifras anteriores y se conserva el
selector de sucursal, deshabilitado mientras carga. Las regiones pendientes usan
`aria-busy`, anuncian la carga y respetan movimiento reducido. Un error conserva
los accesos autorizados a las áreas sin inventar métricas.

Las dos señales principales de cada área conservan su etiqueta y añaden iconos
decorativos por significado (entrega, caja, inventario, seguimiento, cita o
conciliación). Los faltantes confirmados se distinguen también con texto e icono;
el color no sustituye la etiqueta ni comunica que una fuente pendiente esté sana.

## Decisiones de insumos y recetas (E5, 2026-11-27)

Las recetas y la producción nunca bloquean una venta, así que el Panel muestra lo que dejan por
revisar, calculado al leer para no duplicar ni conservar alertas viejas:

- **Existencias negativas por contar** (`negative_stock`, área de operación): productos activos con
  existencia menor que cero en la sucursal. Abre Inventario filtrado en «Existencias negativas»
  (`/inventory?filter=negative`). Un conteo físico que deja la existencia en cero o más la retira.
- **Insumos sin costo en recetas activas** (`recipe_costs_missing`, alcance del negocio, sólo para
  quien puede editar catálogo): insumos activos sin costo que usa la versión vigente de alguna
  receta al vender o de producción, contados una vez. Abre Catálogo con la revisión
  (`/catalog?review=recipe-costs`), que lista cada insumo, en qué productos se usa y un acceso
  directo para completar su costo; la lista se relee al cambiar cualquier costo.
  `GET /api/v1/catalog/recipes/missing-costs` requiere `catalog.update`.

Los insumos bajo mínimo siguen en «Stock bajo», que abre Reposición; desde E2 la propuesta se
expresa en unidades de compra y se aprueba antes de crear la compra. Evidencia:
`backend/app/tests/test_inventory_decisions.py`, `frontend/src/recipes/RecipeCostReview.test.tsx`.

