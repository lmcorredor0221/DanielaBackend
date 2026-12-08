# Componentes que ya existen en Git

| Repositorio | Preparación existente | Publicación |
|---|---|---|
| DanielaBackend | npm ci; scripts/exec/run.cjs build; npm run build:web; Dockerfile | Imagen con API y frontend mockup; conservar entrypoints worker/plataforma según configuración existente |
| danielaFrontEnd | npm ci; npm run build | Assets incorporados a la imagen backend; workflow frontend prepara pero no publica en ACA |
| RuwaLanding | Workflow azure-ruwa.yml ensambla site/ con allowlist; no existe npm run build | Static Web Apps ruwa-landing-free |

DanielaBackend fija frontend por gitlink mockup. El input frontend_ref permite elegir otro SHA exacto. Conservar backend desplegado para una entrega solo frontend; no aprovecharla para actualizar backend de forma implícita.

## Reutilización y faltantes concretos

- azure-daniela.yml es una preparación inactiva: exige sin ingress, una sola app/container y todas las revisiones inactivas. También reconstruye durante deploy. Para publicar y actualizar un runtime activo se requiere adaptar esas comprobaciones y verificar la imagen final, conservando OIDC, destino exacto y controles de permisos. No crear otro sistema de CI como requisito.
- El checkout backend actual usa GITHUB_SHA de main. Si el SHA solicitado no coincide, añadir selección de source_ref y comprobación exacta al workflow existente; nunca desplegar otro SHA por comodidad.
- azure-frontend.yml empaqueta assets y muestra SHA; el agente puede invocar después el publicador backend usando frontend_ref. No es necesario construir una integración automática entre repositorios para el primer release.
- azure-ruwa.yml ya permite deploy manual con gate y token SWA. Usar su artifact y añadir únicamente evidencia/smoke necesarios.
- Identidad GitHub observada: Reader. Un deploy necesita permisos acotados de escritura sobre el recurso afectado, no Contributor sobre toda la suscripción.
- Registry ya previsto en Git: GHCR. Verificar pull desde Azure. El flujo actual solo admite pull anónimo; no cambiar visibilidad del paquete automáticamente. Si no está autorizado hacerlo público, resolver acceso privado como faltante específico y cotizar opciones. ACR no es prerrequisito por defecto.

## Recursos a reutilizar

Resource group rg-daniela-free; ACA cae-daniela-free/daniela-pilot; PostgreSQL pg-daniela-c7e5db16 y DB daniela; KV kv-daniela-c7e5db16; Files stdanielac7e5db16/daniela-documents; SWA ruwa-landing-free. Este inventario es del corte 2026-12-07, no un monitor: revalidar solo estado/configuración necesarios antes de ejecutar.

## Procesos existentes

Contrato actualizado por baseline-2026.12.08: Node 22, PostgreSQL 18; instalación, reinicio y recuperación aprobados en CI48147460249. No volver a tratar los fallos históricos como pendientes. El PostgreSQL Azure16 del inventario previo requiere resolver el delta de destino, no recertificar la baseline.

API: node apps/api/dist/server.js. Worker: node apps/api/dist/jobs/worker-main.js. Plataforma: node apps/api/dist/platform-server.js. Worker de probes: mismo entry worker con el perfil específico en runbooks.

El proxy de plataforma acepta HTTP loopback. El runbook vigente usa 127.0.0.1:3002 en el espacio de red API; detener plataforma antes de reiniciar API y arrancarla después de readiness. Workers institucionales fijan tenant/eventos. Mantener ese contrato al trasladarlo a Azure; no recomendar reescribirlo para una topología remota como condición inicial. Si se usan varios contenedores/procesos, conservar separación efectiva de credenciales y roles; variables distintas por sí solas no prueban aislamiento de identidades.

Un cambio frontend actualiza la unidad que sirve frontend/API. Los workers retienen versión si no cambió código/configuración requerido. Si procesos están en una misma unidad Azure, documentar el reinicio conjunto real sin afirmar independencia física. Ruwa no depende de DB, workers ni validaciones de Daniela.
