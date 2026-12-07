# Componentes y rutas de publicación

Inventario observado 2026-12-07. Consultar el SHA elegido antes de ejecutar comandos: la consolidación de baseline está evolucionando en otra rama.

| Entrada | Build real observado | Unidad de entrega | Dependencias |
|---|---|---|---|
| DanielaBackend | `npm ci`; `node scripts/exec/run.cjs build --force`; `npm run build:web`; Dockerfile | Imagen integrada; API, worker, platform API y probe worker consumen código backend con comandos distintos | frontend pin, PG16, secretos, archivos, contratos de jobs |
| danielaFrontEnd | `npm ci`; `npm run build` | Assets en `dist`; la imagen backend incorpora `mockup` | API compatible; frontend API URLs relativas |
| RuwaLanding | No tiene `npm run build`; `.github/workflows/azure-ruwa.yml` ensambla allowlist en `site/` | Artifact estático SWA | enlaces/assets públicos; independiente de DB Daniela |

Páginas Ruwa: `index.html`, `nosotros.html`, `para-instituciones.html`, `solicitar-demo.html`, carpetas `assets/`, `productos/`. Mantener allowlist: no publicar el repositorio completo. El workflow actual no copia `staticwebapp.config.json`; si se añade, revisarlo e incluirlo explícitamente. El redirect raíz→www se configura en SWA, no requiere inventar esa configuración.

## Selección por cambio

| Cambio | Retener | Actualizar / validar |
|---|---|---|
| Solo Ruwa | Todo Daniela y DB | Solo SWA; recursos/enlaces, HTTPS y redirect |
| Solo frontend | SHA backend, migraciones, workers, platform API | Imagen integrada para API con nuevo F; hash de árbol backend idéntico; contratos y login/UI afectados |
| Backend API | SHA frontend aprobado, Ruwa | API; workers/plataforma solo si imports/config compartida alcanzados |
| Backend worker | Frontend, Ruwa y API si compatible | Workers afectados; contrato de cola y drenaje; otras unidades si comparten dependencia modificada |
| SQL/auth/paquetes compartidos | Ruwa | Matriz explícita B/F/worker/plataforma; expansión de validación y orden expand/contract |
| Secretos/config | Fuentes y artefactos si compatibles | Solo unidades afectadas; registrar versiones, restart requerido y comprobaciones |
| Docs únicamente | Todos los runtimes | Sin deploy; conservar recibo de no-op |

No hay mapping fiable solo por nombres de carpeta para backend: `packages/`, módulos de aplicación y DB se comparten. Usar imports/transitivos y el catálogo de pruebas del candidato. Un resultado `review-impact` del helper no autoriza publicar todas las apps ni omitir una.

## Estado de workflows existentes

- `azure-daniela.yml`: exige `main`, entorno GitHub `azure-config`, una sola app/container, cero revisiones activas, sin ingress, mínimo0/máximo1. Reconstruye imagen en deploy. **No sirve para actualizar producción en servicio**; adaptar como tarea del primer despliegue. No saltar sus assertions.
- `azure-frontend.yml`: compila/upload de assets y muestra SHA. **No publica frontend ni dispara backend**. El agente puede orquestar la entrega compuesta en backend cuando exista el publicador de producción.
- `azure-ruwa.yml`: manual `deploy=false` por defecto, gate `AZURE_DEPLOYMENT_ENABLED`, token específico SWA. Reutilizable como base, pero necesita recibo, controles de SHA/artifact y smoke/rollback.
- CI Azure actual tiene Reader: no otorga permisos de publicación. OIDC usa subject inmutable con IDs observado en `docs/azure-configuration.md`; comprobar el claim real para un environment nuevo.
- GHCR publica con GITHUB_TOKEN pero Azure solo tiene pull anónimo configurado. No cambiar visibilidad del paquete automáticamente. Decisión recomendada: ACR Basic privado para producción, pull por identidad, luego build una vez y promoción por digest.

## Procesos que deben conservarse

API: `node apps/api/dist/server.js` (3000). Worker: `node apps/api/dist/jobs/worker-main.js`.
Platform API: `node apps/api/dist/platform-server.js` (3001).
Probe worker: entrypoint worker con `PLATFORM_PROBE_WORKER=true`, `OUTBOX_EVENT_TYPES=platform_ai_connection_probe`, sin tenant fijo, SQL/colas de su perfil probado. No asumir que usa PLATFORM_DATABASE_URL: el entrypoint carga el pool institucional; seguir el perfil y los grants del runbook vigente.
Los workers por tenant usan `OUTBOX_TENANT_ID`, `OUTBOX_EVENT_TYPES`, `OUTBOX_QUEUE_PREFIX`; derivar la lista de eventos del registro de handlers, no inventarla.
