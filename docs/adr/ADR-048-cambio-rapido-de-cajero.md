# ADR-048 — Cambio rápido de cajero con PIN

Estado: aceptada; implementación local (E10), publicación no acreditada.
Fecha: 2026-11-30.

## Contexto

Varias personas comparten la tableta del mostrador. Cada empleado es un usuario con correo y
contraseña; cambiar de persona exigía cerrar sesión y escribir ambos. Un PIN corto es fácil de
adivinar por sí solo, así que no puede ser una credencial de entrada desde cualquier navegador.

## Decisiones del dueño

- **28-nov:** todos los planes; el PIN cambia de persona sobre la sesión abierta.
- **30-nov:** cada persona crea su PIN; una sesión con PIN no entra a administración; bloqueo por
  inactividad a los 15 minutos.

## Decisión

1. **El dispositivo es el segundo factor.**
   - Solo un navegador activado por dueño o gerente con contraseña (`pos_devices`) puede listar
     personas y entrar con PIN.
   - Su token aleatorio vive en una cookie `HttpOnly`, `SameSite=Strict` y con ruta `/api/v1/auth`;
     se guarda su SHA-256.
   - Un intento desde otro sitio no lleva la cookie.
2. **El PIN no se guarda.**
   - `staff_pins` guarda bcrypt sobre `HMAC(secreto, membresía:PIN)`, así que una copia de la base
     sola no permite probar los 10 000 PIN posibles.
   - Cinco fallos bloquean el PIN de esa persona 15 minutos, con el renglón bloqueado para que
     intentos simultáneos no rebasen el límite.
3. **La sesión con PIN es una sesión normal a nombre de la persona.**
   - Ventas, turno y auditoría no cambian.
   - Lleva `sessions.auth_method = 'pin'` y el dispositivo, vence en 12 horas aunque se renueve, y
     cierra la sesión anterior del navegador.
4. **Administración solo con contraseña.**
   - `PASSWORD_ONLY` (`users.manage`, `billing.*`, `settings.manage`, `fiscal.*`) se verifica en
     `require_permission` y `require_commercial_access`, además del acceso a exportar o eliminar la
     cuenta. Responde 403 con `password_required`.
   - El frontend oculta esas secciones, pero el servidor es la frontera.
5. **Bloqueo por inactividad en el navegador** de un dispositivo activado: 15 minutos sin
   interacción cierran la sesión. Es una protección de atribución, no una frontera de seguridad.

## Consecuencias

- **Versiones anteriores:**
  - La versión anterior de la app ignora `auth_method`. Si un release se revierte sin bajar la base,
    las sesiones con PIN abiertas (12 horas como máximo) recuperarían administración según su rol.
    Se acepta por su corta duración.
  - El `downgrade()` de `0120` revoca todas las sesiones con PIN antes de quitar la columna.
- **Ventas pendientes de sincronizar:** las de una persona que cambia de sesión se envían con la
  sesión vigente, como ya ocurría al cerrar e iniciar sesión.
- **Atribución:** que se registren a nombre de quien las cobró queda pendiente.
- **Configuración del dispositivo:** no hay lista de personas por dispositivo ni por sucursal; el
  dispositivo muestra a todos los integrantes activos con PIN del negocio.

Contrato: [cambio rápido de cajero](../../specs/auth/quick_cashier_pin.md).
