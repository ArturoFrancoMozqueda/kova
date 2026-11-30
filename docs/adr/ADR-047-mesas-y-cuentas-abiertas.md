# ADR-047 — Mesas con cuenta abierta

Estado: aceptada; implementación local (E10), publicación no acreditada.
Fecha: 2026-11-28.

## Contexto

Las cafeterías con mesas necesitan llevar lo que pide cada mesa en rondas, mandarlo a preparación y
cobrarlo al final. ADR-033 cubre solicitudes de llegada a mesas (reservas) y no crea ventas. Los
pedidos (ADR-014) requieren el plan Gestión y representan compromisos con fecha, no una cuenta que
crece mientras la mesa consume.

## Decisiones del dueño (28-nov-2026)

- Todos los planes; lista simple de mesas sin plano; después siguen PIN, variantes y reparto.

## Decisión

1. **Tablas nuevas por sucursal, con RLS forzado y grants por columna (migración `0119`):**
   - `dining_tables`;
   - `open_tabs`: una abierta por mesa por índice parcial; pagada implica venta y cancelada implica
     motivo, por `CHECK`;
   - `open_tab_items`: precio congelado y modificadores como snapshot JSON;
   - `tab_prep_tickets`: una orden por ronda y estación.

   Las mesas de reservas (ADR-033) siguen aparte: son un recurso de agenda, no de cobro.
2. **La venta se arma en el servidor** con las líneas de la cuenta y `persist_completed_order`, el
   mismo camino que el cobro de pedidos.
   - El navegador solo manda pagos, el reparto por persona y la versión de la cuenta. Así no hay que
     comparar un carrito contra la cuenta.
   - Una cuenta cambiada en otro dispositivo responde 409 antes de registrar dinero.
3. **Preparación por rondas en tabla propia.** `prep_tickets` sigue ligado a una venta cobrada. Las
   rondas de mesa van en `tab_prep_tickets`, con el mismo flujo y el mismo endpoint de estado. La
   versión anterior de la app nunca lee filas de mesa.
4. **Existencias apartadas.** Las piezas con inventario en cuentas abiertas se suman a lo reservado
   al validar una venta de Caja y al agregar a otra mesa; el cobro de la propia mesa las excluye. No
   se crean movimientos hasta cobrar.
5. **Solo en línea.** Las mesas son estado compartido entre dispositivos; sin conexión se sigue
   vendiendo en Caja.

## Consecuencias

- El cobro de mesa no admite cupones, recompensas, descuento ni impuesto adicional, igual que el
  cobro de pedidos; queda como mejora posterior.
- Los pedidos y su reserva de inventario no cuentan aún las piezas apartadas por mesas al reservar.
- Quitar lo enviado y cancelar una cuenta con productos exigen `orders.void` y quedan auditados.
- El downgrade de `0119` se niega si ya hay cuentas.

Contrato: [mesas con cuenta abierta](../../specs/dining/open_tabs.md).
