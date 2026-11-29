# Especificación: Mesas con cuenta abierta

## Problema

En una cafetería con mesas, la mesa pide en varias rondas y paga al final. Kova solo cobraba en el
momento (Caja) o como pedido con fecha; no había forma de llevar lo que consume una mesa, mandarlo a
la barra o la cocina mientras tanto y cobrarlo una sola vez, junto o por persona.

## Decisión del dueño (28-nov-2026)

- Mesas y cuentas abiertas están en **todos los planes**, como la cola de preparación.
- **Lista simple de mesas** por sucursal (Mesa 1, Terraza 2), sin plano del local.
- Orden de E10: mesas, luego PIN rápido de cajero, variantes y reparto propio.

## Reglas

- **Mesas:** gerencia (`catalog.update`) las nombra por sucursal; un nombre activo no se repite
  (sin distinguir mayúsculas). Una mesa con cuenta abierta no se puede quitar.
- **Una cuenta abierta por mesa:** dos personas que abren la misma mesa llegan a la misma cuenta.
  Abrir, agregar, enviar, cambiar de mesa y cobrar requieren `orders.create` (cajero y personal).
- **Agregar productos:**
  - Cada línea congela su precio con los modificadores al agregarse, como un pedido.
  - Se manda con `Idempotency-Key` y la `version` de la cuenta: un reintento no agrega dos veces y
    una cuenta que cambió en otro dispositivo responde 409.
  - No se agregan insumos (`PRODUCT_NOT_SELLABLE`).
- **Existencias apartadas:** lo que tiene una mesa sin pagar de un producto con inventario queda
  apartado. Caja no puede vender esas piezas (`OUT_OF_STOCK`) y la mesa no puede pedir más de lo
  libre. Las recetas consumen sus insumos al cobrar, no al enviar.
- **Rondas:** "Enviar a preparación" manda todo lo pendiente como la ronda siguiente.
  - Cada estación de la ronda recibe una orden en la cola de Preparación con el nombre de la mesa,
    la ronda y un número corto del día.
  - Se mueve igual que una venta de mostrador (recibido → en preparación → listo → entregado).
  - Lo que no se envió antes de cobrar se envía con el cobro.
- **Quitar un producto:**
  - Si no se ha enviado, cualquiera que opere la mesa puede quitarlo.
  - Si ya se envió, requiere `orders.void` (gerente o dueño) y un motivo; queda en la auditoría.
  - Si la estación se queda sin nada de esa ronda, su orden se cancela.
- **Cancelar la cuenta:**
  - Vacía: cualquiera.
  - Con productos: gerente o dueño con motivo.
  - Cancela lo pendiente en Preparación y no mueve inventario; la merma se registra aparte.
- **Cobrar:**
  - `POST /api/v1/open-tabs/{id}/checkout` crea **una venta** con las líneas de la cuenta, nunca con
    un carrito del navegador.
  - Usa `version` e `Idempotency-Key`; solo en línea.
  - Acepta pago único, varios medios o "cada quien paga lo suyo" (`item_groups`, como en pedidos).
  - Los productos con lotes salen de los que caducan primero.
  - Sin descuento ni impuesto adicional, como el cobro de pedidos.
  - La mesa queda libre y la venta es una venta normal en turno, recibo, devoluciones y reportes.
- **Anular la venta** de una mesa cancela lo que siga pendiente en Preparación.
- **Sin conexión:** las mesas se comparten entre dispositivos y no funcionan sin internet; Caja sigue
  vendiendo sin conexión.

## Interfaz

- **Mesas** (`/mesas`), en la navegación de operación:
  - Tarjetas de mesa con estado (libre, minutos abierta, total, lo pendiente y lo listo).
  - Al elegir una mesa libre se abre su cuenta.
- **Panel de la cuenta:**
  - Productos por enviar y por ronda.
  - Buscador para agregar, con modificadores; se agregan en bloque.
  - "Enviar a preparación", "Cobrar", "Cambiar de mesa" y "Cancelar cuenta".
  - A 390 px el panel reemplaza la lista y tiene regreso a Mesas.
- **Cobro** (`/register?tabId=`): pantalla de Caja de la mesa con pago único, dividido o por persona,
  cajón de dinero y recibo; al terminar vuelve a Mesas.
- **Preparación:** las órdenes de mesa muestran el nombre de la mesa como título y "Ronda N · #número".

## Fuera de alcance

Plano del local, comandas impresas, propinas, cupones o recompensas al cobrar una mesa, unir o
separar mesas y cobro parcial de una cuenta.

## Pruebas

`backend/app/tests/test_dining_tabs.py`, `backend/migration_tests/test_0119_dining_tabs.py`,
`frontend/src/dining/*.test.ts(x)`, `frontend/src/prep/PrepQueueView.test.tsx` y
`frontend/e2e/dining-tables.spec.ts` (390 y 1440 px).
