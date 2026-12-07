# Runbook: administración global de plataforma en local y POC

Fecha: 2026-12-01. Alcance: Daniela Platform Control, catálogo y administración global de instituciones. Este runbook conserva las funciones multitenant y limita la autenticación a **usuario y contraseña, sin MFA**. No requiere correo, dominio, SMTP ni proveedor de identidad.

Para el recorrido habitual del docente/operador local, consultar también la [guía rápida de acceso y configuración por institución](../plans/administracion-plataforma/2026-12-01/evidence/AP-10/AP-10-06/GUIA-RAPIDA.md).

## 1. Componentes y límites

- La consola estática es `dist/platform-admin.html` (fuente `mockup/platform-admin.html`). En la demo integrada (`npm run demo:local`) se abre desde `http://localhost:3000/platform-admin.html`, el mismo origen de la aplicación institucional.
- La API de control es `apps/api/dist/platform-server.js`; `npm run demo:local` la mantiene en `127.0.0.1:3001` y reenvía `/api/v1/platform` desde el API de `:3000`. El navegador no necesita cambiar de puerto. Este proceso mantiene su pool, sesión global y rol `platform_runtime` separados de la API institucional.
- `npm run dev:frontend` conserva el acceso independiente en `http://localhost:5173` y usa directamente el API global local en `127.0.0.1:3001`; `PLATFORM_ALLOWED_ORIGINS` debe incluir exactamente ese origen. No habilitar `*` con credenciales.
- `PLATFORM_DATABASE_URL` debe usar el rol PostgreSQL limitado de control; `DATABASE_URL` se usa por separado por migraciones y servicios institucionales. Pueden apuntar a la misma base física, pero **no deben compartir credencial de ejecución**. El plano global no debe usar superusuario ni el pool `app_rw`.
- `npm run demo:local` supervisa API institucional y workers acotados. Si la configuración contiene **ambas** variables `PLATFORM_DATABASE_URL` y `PLATFORM_JWT_SECRET`, también inicia la API global en loopback y el worker dedicado `platform_ai_connection_probe`; si falta una, no habilita el servicio global. El worker de autoría sigue limitado a `inst_andina`; el worker de probes descubre solo instituciones activas con ese tipo de evento y usa contexto RLS por tenant. Los secretos globales no se heredan al proceso académico.
- El esquema de control predeterminado es `platform_control` cuando las migraciones parten de `public`. No crear una base Andina nueva ni cambiar la base de la demo para seguir este procedimiento.

## 2. Autenticación y secretos

El administrador global entra con usuario y contraseña. El bootstrap local crea su identidad inicial; el primer administrador de cada tenant recibe un enlace local, define su propia contraseña y luego entra por la autenticación institucional. La URL/token de activación es de un solo uso; entrégalo por un canal privado y no lo pegues en tickets, logs o documentos.

Variables que el operador debe inyectar desde el gestor local de secretos o el entorno protegido del servicio:

| Variable | Propósito |
|---|---|
| `PLATFORM_DATABASE_URL` | Conexión del plano de control con privilegio mínimo. No hereda `DATABASE_URL`. |
| `PLATFORM_JWT_SECRET` | Secreto aleatorio exclusivo, al menos 32 bytes y distinto de `JWT_SECRET`/`SESSION_SECRET`. |
| `PLATFORM_CONTROL_SCHEMA` | Opcional; `platform_control` en el esquema público estándar. |
| `PLATFORM_HOST`, `PLATFORM_PORT` | Opcionales; local usa `127.0.0.1:3001`. En alojamiento, el binding debe ajustarse al contrato del proveedor y permanecer detrás del proxy TLS. |
| `PLATFORM_ALLOWED_ORIGINS` | Origen(es) exactos de la consola; HTTPS obligatorio con `NODE_ENV=production`. |
| `PLATFORM_COOKIE_SECURE` | En producción se fuerza a `true`; `false` solo puede usarse para HTTP local de desarrollo. |
| `PLATFORM_BOOTSTRAP_USERNAME`, `PLATFORM_BOOTSTRAP_PASSWORD` | Credenciales temporales para `platform:bootstrap`; contraseña de al menos 12 caracteres. |

No copiar valores secretos a `.env.example`, Git, capturas o este runbook. El wrapper `scripts/platform-local.cjs` exige que `PLATFORM_DATABASE_URL` y `PLATFORM_JWT_SECRET` ya estén presentes en el entorno que inicia el proceso: no acepta `DATABASE_URL`/secretos institucionales como fallback. El archivo `scripts/bootstrap-platform-admin.cjs` no carga `.env` directamente; el comando recomendado `npm run platform:bootstrap` precarga `dotenv/config` y conserva las credenciales iniciales solo en el entorno temporal.

### Precedencia al iniciar la demo integrada

`npm run demo:local` lee el `.env` del proyecto y luego aplica sobre él las variables de entorno explícitamente admitidas por el supervisor: **entorno del proceso > `.env`**. El supervisor valida el `DATABASE_URL` efectivo antes de iniciar servicios y solo acepta `plataforma_pedagogica` en las instancias locales autorizadas (`5432` o `5433`). También puede arrancar con configuración inyectada solo en el entorno, siempre que `DATABASE_URL` esté definido. La selección `ANDINA_AI_MODE` del entorno prevalece sobre el valor de archivo. Al iniciar no crea ni rota contraseñas, tokens o secretos.

La dirección integrada `http://localhost:3000/platform-admin.html` comparte origen con la aplicación; las solicitudes `/api/v1/platform/*` se reenvían por el proxy local al proceso global en `127.0.0.1:3001`. El supervisor solo anuncia el entorno listo después de comprobar la readiness de ese proceso y que la ruta protegida `/api/v1/platform/auth/me` responde por el proxy con `401` (sin sesión, resultado esperado) o `200`. El proceso global valida el rol PostgreSQL limitado antes de abrir el puerto; la API institucional nunca recibe `PLATFORM_DATABASE_URL` ni `PLATFORM_JWT_SECRET`.

## 3. Arranque local aislado

Antes de conectar, el operador confirma por su gestor de secretos que las dos URL objetivo apuntan al entorno local autorizado. No ejecutar migraciones en `plataforma_pedagogica` como parte de este runbook.

1. Instalar dependencias desde el lockfile (`npm ci`) si el checkout está limpio.
2. Compilar API y artefactos estáticos:

   ```powershell
   node scripts/exec/run.cjs build api --force
   npm run build:web
   ```

3. En un entorno local desechable y previamente aprobado, aplicar las migraciones pendientes usando una cuenta de migración distinta de los roles de runtime. `npm run db:migrate` lee `DATABASE_URL` (o `.env`) y aplica todas las migraciones pendientes del repositorio; no es un migrador exclusivo de `platform_control`. Revisar y confirmar el destino antes de ejecutarlo.
4. Inyectar `PLATFORM_DATABASE_URL`, `PLATFORM_JWT_SECRET`, `PLATFORM_ALLOWED_ORIGINS=http://localhost:5173`, `PLATFORM_HOST=127.0.0.1`, `PLATFORM_PORT=3001`, `PLATFORM_CONTROL_SCHEMA=platform_control` y `PLATFORM_COOKIE_SECURE=false` en la sesión local. Usar un secreto nuevo y fuerte; no imprimirlo.
5. Bootstrap inicial, una sola vez. Inyectar temporalmente `PLATFORM_BOOTSTRAP_USERNAME` y `PLATFORM_BOOTSTRAP_PASSWORD` y ejecutar:

   ```powershell
   npm run platform:bootstrap
   Remove-Item Env:PLATFORM_BOOTSTRAP_PASSWORD -ErrorAction SilentlyContinue
   ```

   Para recuperar al administrador global existente, establecer `PLATFORM_BOOTSTRAP_ACTION=reset-password` y ejecutar el mismo comando. Esto cambia la contraseña e invalida las sesiones globales activas. No crea un administrador nuevo si el bootstrap ya fue consumido.
6. Terminal A: `npm run platform:local`. Terminal B: `npm run dev:frontend`; abrir `http://localhost:5173/platform-admin.html` e iniciar sesión con el usuario/contraseña global. Para la institución, usar la app institucional y su usuario separado.
7. Comprobar `GET /healthz` y `GET /readyz` de la API de control y confirmar que `/readyz` responde `READY`. Comprobar también en la consola el catálogo global. La salud HTTP por sí sola no acredita aislamiento ni estado del backlog.

Para parar en local, detener cada proceso con `Ctrl+C`. No matar todos los procesos Node ni borrar sesiones/datos como procedimiento ordinario.

## 4. Alta y operación multitenant

1. Crear la institución desde la consola global con identificador slug y primer usuario admin. El registro queda en preparación.
2. Emitir el enlace local, compartirlo de forma privada y pedir al admin institucional que establezca contraseña. No afirmar que se envió correo: no existe ese canal en este modo.
3. Iniciar sesión como ese admin por el flujo institucional, ajustar configuración, guardar y recargar. La cuenta global y las cuentas institucionales son identidades separadas.
4. Antes de habilitar acceso a estudiantes, verificar estado, institución activa y aislamiento de recursos. Usar dos instituciones sintéticas en pruebas, nunca datos de Andina para demostrar un tenant nuevo.
5. La consola global no permite leer contenidos académicos o contraseñas; operar el plano institucional con su rol acotado.

## 5. Cola y preflight de workers

La acción «Probar proveedor guardado» guarda la operación y la publica en outbox; el botón no realiza una llamada directa desde el navegador. El worker consulta la configuración exacta/versionada del tenant, usa su `AiRuntime`/gateway y registra cuota `OTHER`, `ai_calls` y recibo. Un resultado ambiguo después del intento queda `UNKNOWN` y no se reintenta automáticamente. La respuesta no incluye credenciales ni el texto crudo del proveedor. Las pruebas locales pueden marcar `simulated: true`; eso no prueba conectividad externa. El contrato del endpoint está en [`docs/api/platform-ai-probe.openapi.yaml`](../api/platform-ai-probe.openapi.yaml).

Cuando se usa el supervisor `demo:local`, el worker multi-tenant de probe solo se arranca junto con la API global configurada. El supervisor espera ambas readiness probes antes de anunciar que el entorno está listo. Para iniciar la consola por separado, se conserva el flujo manual del apartado 3.

`npm run platform:preflight` y `npm run platform:smoke` son herramientas ensayadas en `plataforma_test_disposable`. El preflight rechaza bases locales distintas de esa base desechable intencionalmente; no ejecutarlo contra la demo o una POC esperando que autorice el entorno. El smoke es GET-only y solo verifica URLs pasadas explícitamente.

Para cada destino real futuro, antes de arrancar workers: detenerlos de forma controlada, confirmar desde el supervisor que no queda ningún worker activo, resolver/esperar los leases activos, revisar todo el backlog queued con el preflight aprobado para ese destino, y comprobar `tenantId`, `eventId`, handler y grupo. `getQueues()` muestra contadores cacheados, no demuestra cola vacía; `fetch()` reclama trabajos y no es un método de inspección. Un resultado `REVIEW_REQUIRED` requiere decisión operativa y `BLOCKED` impide el arranque. AP-07-02 no ofrece visibilidad pasiva de `active` y no pretende aprobar por sí solo una cola real.

## 6. Backup, recuperación y rollback

`docs/runbooks/recovery.md` y `ops/backup.cjs`/`ops/restore.cjs` cubren el esquema institucional y sus archivos/blobs; la prueba AP-07-01 valida ese alcance en esquemas sintéticos. **No se debe interpretar como backup probado de `platform_control`**: el catálogo global, principals, identidades, sesiones y auditoría viven en un esquema de control aparte. Para una copia lógica completa, use herramientas PostgreSQL de la misma versión mayor, autenticación por `PGPASSFILE` protegido o `pg_service.conf` restringido, y una ruta temporal protegida fuera del repo:

```powershell
$backupFile = Join-Path $env:TEMP 'daniela-platform-full.dump'
pg_dump --format=custom --file $backupFile --dbname $env:PGDATABASE
# Prepare primero una base NUEVA y vacía con extensiones y roles requeridos.
pg_restore --exit-on-error --dbname $env:RESTORE_DATABASE $backupFile
```

No incluyas contraseñas en argumentos, variables versionadas ni nombres de archivo. El archivo contiene datos institucionales y credenciales hasheadas: cifra/restringe su acceso y aplica la retención definida; elimina la copia temporal de forma segura al terminar el ejercicio. Conserva propietarios/ACL de funciones y tablas; el destino debe tener los roles de base de datos aprovisionados por el procedimiento autorizado. Verifica `public`, `platform_control`, identidad local, auditoría, grants runtime, conteos y health/readiness antes de dirigir tráfico. Para un destino POC se debe configurar backup/PITR del PostgreSQL completo (incluidos `public` y `platform_control`) y probar la restauración a un destino nuevo con compatibilidad de migraciones, privilegios y secrets antes de aceptar ese entorno. AP-07-04 ensaya este camino completo en un PostgreSQL desechable local; ello no sustituye el ensayo sobre el destino remoto aún no elegido.

Rollback no destructivo: quitar la ruta de acceso pública o deshabilitar el servicio global, detener el proceso, y conservar instituciones, configuraciones y auditoría. No ejecutar `DROP SCHEMA`, `TRUNCATE`, `migrate down` ni restaurar sobre el origen como respuesta rutinaria. Si se sospecha compromiso de cuenta, usar el bootstrap local `reset-password` para rotar credencial y revocar sesiones; el evento queda auditado. Restaurar un backup solo a una base nueva y después de revisar hashes y configuración.

## 7. Preparación de una POC remota

El destino de alojamiento todavía no está definido; por tanto, este runbook no autoriza ni declara un despliegue. Cuando exista destino aprobado:

1. Aprovisionar PostgreSQL, almacenamiento de backup, red privada y una URL HTTPS estable; determinar cómo se publica el frontend y se enruta la API.
2. Aplicar migraciones primero en una restauración/entorno desechable compatible, revisar privilegios y crear credenciales de runtime limitadas.
3. Construir `dist/` y artefactos API desde el mismo commit; almacenar secretos en el almacén del proveedor. Configurar origen HTTPS exacto, cookies seguras y proxy TLS. No abrir PostgreSQL ni `PLATFORM_DATABASE_URL` a internet.
4. Bootstrap del admin en un comando de operación protegido; borrar la contraseña temporal del entorno al concluir y conservar solo el recibo de estado.
5. Ejecutar health/readiness, login con usuario/contraseña, crear instituciones sintéticas, guardar/recargar, comprobar aislamiento A/B y recuperación desde backup. No crear tenant adicional que duplique Andina.
6. Solo marcar `POC_REMOTE_PASS` después de conservar logs sanitizados, hashes/build id, comando, destino identificado y resultado E2E real. Hasta entonces el estado es preparación, no publicación.

El rollback detiene el entrypoint global y retira la ruta HTTPS; mantiene datos y auditoría. Cualquier reversión de grants debe seguir migración/runbook compatible. No se reutilizan conexiones privilegiadas como rollback.
