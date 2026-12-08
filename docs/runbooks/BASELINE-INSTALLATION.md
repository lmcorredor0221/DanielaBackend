# Instalación desde un checkout limpio

Contrato RCE05: Node 22 (`.nvmrc`), PostgreSQL 18, Docker Compose v2. No reutilizar bases PostgreSQL 16 ni sus volúmenes con la imagen 18. El cambio de Compose solo afecta instalaciones nuevas.

1. Clonar la referencia aprobada con `git clone --recurse-submodules`; comprobar que `git ls-tree HEAD mockup` coincide con `git -C mockup rev-parse HEAD`.
2. Copiar `.env.example` a un archivo privado fuera del checkout. Generar cuatro contraseñas diferentes, tres secretos de firma independientes y APP_KEK (32 bytes aleatorios representados en hexadecimal). Configurar también `AUTH_ACCESS_HMAC_KEYS_JSON` con un objeto `{"release":"<64 caracteres hex aleatorios>"}`, `AUTH_ACCESS_HMAC_ACTIVE_KEY_ID=release` y `PUBLIC_AUTH_ORIGIN` con el origen público autorizado: estos valores permiten los límites del acceso institucional sin depender del descubrimiento por correo. No enviar ese archivo a Git ni al contexto Docker.
3. Configurar las cuatro URLs hacia la misma base `daniela` del servicio `db`: migración con el propietario de instalación, aplicación con `daniela_app`, plataforma con `daniela_platform`, broker con `daniela_broker`. Codificar las contraseñas como componentes URL. Las contraseñas runtime requieren al menos 24 caracteres. La configuración de cada institución sigue almacenada separadamente en la aplicación.
   La migración inmutable 0130 exige el gate de sesión `app.mt_ai_plaintext_drop_enabled=true` fuera de bases de prueba. Para una base nueva comprobada vacía, añadir `?options=-c%20app.mt_ai_plaintext_drop_enabled%3Dtrue` únicamente a la URL de migración. En una instalación existente, completar primero el procedimiento IA03b3 de respaldo/cifrado/consumidores; no activar ese gate como solución genérica a un error. Las verificaciones internas de datos y consumidores permanecen activas.
4. Configurar orígenes HTTPS del acceso definitivo. Para la prueba del artefacto se usa `https://localhost`, sin sesión interactiva. El runtime de producción exige `AI_MODE=live`; esto NO inicia llamadas. No se provisionan API keys ni SMTP durante las pruebas. La red interna del smoke impide salida a proveedores.
5. Ejecutar `docker compose -p daniela-instalacion --env-file <archivo-privado> build migrate`, y después `docker compose -p daniela-instalacion --env-file <archivo-privado> up -d api platform-api`. La dependencia ejecuta migraciones y provisión una vez, antes del runtime. `scripts/provision-runtime.cjs` reutiliza roles existentes sin rotar contraseñas ni asumir esquemas ajenos; verifica los guards de privilegio mínimo actuales.
6. Consultar el puerto público con `docker compose -p daniela-instalacion --env-file <archivo-privado> port api 3000`. Por defecto es dinámico y loopback; establecer `DANIELA_HTTP_PORT=3000` para uso local interactivo. PostgreSQL no publica ningún puerto en el host.
7. Crear el primer superadministrador mediante `scripts/bootstrap-platform-admin.cjs` en el contenedor `platform-api`, pasando temporalmente `PLATFORM_BOOTSTRAP_USERNAME` y `PLATFORM_BOOTSTRAP_PASSWORD` por un mecanismo privado. La API institucional no recibe credenciales globales ni de migración.
8. Crear la institución desde la consola, fijar `OUTBOX_TENANT_ID` y `OUTBOX_EVENT_TYPES` de su worker, y arrancar `worker`. Usar una instancia/configuración de worker por ámbito institucional conforme al diseño vigente; no asumir que un worker sin tenant vacía todas las colas.

| Proceso | Comando en imagen | Conexión y acceso |
|---|---|---|
| Migración, una vez | `node scripts/migrate-db.cjs` | Propietario, solo instalación |
| Provisión, una vez | `node scripts/provision-runtime.cjs` | Propietario; membresías `app_rw`, `platform_rw`; broker propietario de `pgboss` |
| API y frontend | `node apps/api/dist/server.js` | Rol institucional; 3000 interno, `/readyz` |
| Administración global | `node apps/api/dist/platform-server.js` | Rol plataforma; 127.0.0.1:3002 en espacio de red de API; proxy loopback existente |
| Worker | `node apps/api/dist/jobs/worker-main.js` | Rol institucional + broker distinto; atestación y resultado durable, no healthcheck HTTP |

La imagen contiene lock, migraciones y scripts de bootstrap. Docker compila desde fuentes y excluye dist, tests y secretos del host. El API y los workers comparten el volumen de blobs de su proyecto. `docker compose down` conserva volúmenes; `down --volumes` destruye datos y solo corresponde a una instalación desechable expresamente identificada.

Reinicio ordenado: detener `platform-api`, reiniciar `api`, esperar su `/readyz`, iniciar `platform-api` y esperar su `/readyz`; reiniciar `worker` por separado. La API global comparte el espacio de red de la institucional para conservar el proxy loopback. Reiniciarlas simultáneamente puede intentar adjuntar la API global a un espacio de red cuyo propietario está detenido.

Smoke explícito, sin despliegue:

```sh
docker build -t daniela-candidate .
node scripts/exec/run-artifact-smoke.cjs --image-id "$(docker image inspect --format '{{.Id}}' daniela-candidate)" --receipt test-results/recovery/artifact-smoke.json
```

El smoke usa una red interna propia, PostgreSQL 18 propio, credenciales aleatorias y un evento de notificación **solo dentro de la aplicación**. Verifica la imagen ejecutada, guards reales, APIs, worker, persistencia tras reinicio y restauración completa en un segundo contenedor PostgreSQL. El recibo separa comprobaciones de runtime de comprobaciones estáticas. No conecta al PostgreSQL compartido, no configura proveedores y no envía correos.
