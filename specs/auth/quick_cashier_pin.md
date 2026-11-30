# Especificación: Cambio rápido de cajero con PIN

## Problema

En el mostrador varias personas usan la misma tableta. Cerrar sesión y escribir correo y contraseña
en cada cambio de turno es lento, y cuando nadie cambia de sesión las ventas quedan a nombre de quien
entró primero.

## Decisión del dueño (28 y 30-nov-2026)

- Todos los planes.
- El PIN cambia de persona sobre un dispositivo ya abierto con contraseña.
- Cada persona crea su propio PIN; el dueño no lo conoce, pero puede borrarlo si se olvidó.
- Una sesión abierta con PIN no entra a administración: empleados y permisos, suscripción y pagos,
  configuración del negocio y facturación piden contraseña.
- El dispositivo se bloquea solo tras 15 minutos sin uso.

## Reglas

- **Dispositivo de mostrador:**
  - El dueño o un gerente lo activa en "Cambio rápido de cajero" con su sesión de contraseña
    (`settings.manage`).
  - El navegador guarda un token aleatorio en una cookie `HttpOnly`, `Secure` y `SameSite=Strict`,
    limitada a `/api/v1/auth` y válida un año. El servidor guarda solo su SHA-256.
  - Desactivarlo termina las sesiones que abrió.
- **PIN:**
  - De 4 a 6 números; se rechazan los repetidos (1111) y los seguidos (1234, 9876).
  - Cada persona lo crea con su sesión de contraseña, junto con un nombre corto único en el negocio
    ("Ana").
  - Se guarda como bcrypt de un HMAC del PIN, la membresía y el secreto del servidor; nunca en claro.
- **Cambiar de persona:**
  - En un dispositivo activado, `/login` muestra "¿Quién vende?" con los nombres; la persona elige el
    suyo y escribe su PIN.
  - El servidor cierra la sesión anterior de ese navegador y abre una a su nombre con
    `auth_method = 'pin'`, que dura como máximo 12 horas aunque se renueve.
  - Ventas, turno, cajón y preparación quedan a su nombre como con contraseña.
  - "Entrar con correo y contraseña" sigue disponible.
- **Bloqueo:**
  - Cinco PIN incorrectos bloquean el PIN de esa persona 15 minutos (429 con `Retry-After`); los
    demás siguen entrando.
  - Cada fallo, bloqueo y cambio queda en la auditoría.
  - Hay además límite por IP en la lista y el inicio con PIN.
- **Administración con PIN:**
  - Los permisos `users.manage`, `billing.*`, `settings.manage` y `fiscal.*` responden 403 con
    `reason: "password_required"`, aunque el rol los tenga. Aplica también a exportar o eliminar la
    cuenta.
  - Cambiar el propio PIN y activar dispositivos también piden contraseña.
- **Bloqueo por inactividad:** en un dispositivo activado, 15 minutos sin tocar la pantalla cierran
  la sesión y regresan a "¿Quién vende?".
- **Sin conexión:** cambiar de persona necesita internet; la sesión abierta sigue vendiendo sin
  conexión como hoy.

## Interfaz

- `/login` en un dispositivo activado:
  - Tarjetas con nombre y rol; las bloqueadas dicen "Bloqueado unos minutos".
  - Teclado numérico con soporte de teclado físico.
  - Enlace a correo y contraseña.
- **Barra lateral:** "Cerrar sesión" se vuelve "Cambiar de cajero" y el pie muestra "Tu PIN".
- **Cambio rápido de cajero** (`/cambio-rapido`): "Tu PIN" para cualquier rol y "Dispositivos de
  mostrador" para dueño y gerente.
- **Configuración › Empleados:** indica quién tiene PIN y permite borrarlo.
- **Con sesión de PIN:**
  - Configuración, Suscripción y Facturación no aparecen en la navegación.
  - Si se abren, piden entrar con contraseña.

## Pruebas

`backend/app/tests/test_quick_switch.py`, `backend/migration_tests/test_0120_quick_cashier_pin.py`,
`frontend/src/auth/QuickSwitch*.test.tsx`, `frontend/src/auth/quickSwitch.test.ts`,
`frontend/src/auth/useIdleLock.test.tsx`, la prueba de navegación con PIN en
`AppShell.navigation.test.tsx` y `frontend/e2e/quick-switch.spec.ts` (390 y 1440 px).
