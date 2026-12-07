# Procedimiento operativo por release

## Alcance y estado real

Esta referencia describe la operación objetivo y cómo reconocer si ya está disponible. El expediente de 2026-12-07 solo acredita preparación inactiva; no acredita primer deploy. Los workflows `azure-daniela.yml`, `azure-frontend.yml`, `azure-ruwa.yml` no conforman todavía este publicador de producción. El primer plan incluye implementarlo y ensayarlo. Hasta entonces una solicitud de deploy se prepara, pero falla cerrada ante capacidades faltantes.

## 1. Preflight sin efectos

Usar `git status --short`, `git remote -v` (sanear credenciales si existieran), `git rev-parse HEAD`, `git ls-tree <B> mockup`, refs/tag aprobados y último recibo. Leer `docs/release/BASELINE-CANDIDATE.json`, catálogo y recibos de la baseline integrada. No modificar checkouts con trabajo del usuario; usar worktree aislado. Si la referencia local no está en el remoto, `fetch` es admisible para inspección, nunca sustituirla por otra.

Leer identidad Azure mediante `az account show --query '{id:id,tenant:tenantId,state:state}' -o json`, comparar suscripción con el mapa. Consultar cada app exacta con proyección de campos no sensibles: id, ingress, revision mode, imágenes, escala, referencias secretRef, estado de revisiones y traffic. No volcar `configuration.secrets` completo, valores de env, claves de Storage, tokens OIDC, URLs DB ni credenciales en logs.

Leer workflows actuales en el remoto exacto, entradas, environment, protecciones, `gh run view <id>` y variables por nombre. El check Reader/OIDC de 47931333115 es evidencia histórica de configuración, no capacidad actual de publicar. En el environment de producción se necesita la federación correspondiente y permisos mínimos de actualización de las apps seleccionadas. CI no debe poder administrar IAM, borrar recursos, leer Key Vault o migrar la DB.

El mapa de ambiente debe contener IDs completos, región, resource group, registry, nombres de apps, SWA, hostnames oficiales, refs de identidades, secretos y versiones; hash de configuración. Si contradice Azure, registrar drift y preparar reconciliación; no aplicar todo el plan de infraestructura durante un release de frontend.

## 2. Compatibilidad y artefactos

Generar un manifiesto de candidato desde el recibo anterior y cambiar únicamente los SHAs pedidos. Registrar backend gitlink y frontend efectivo, aunque sean diferentes por selección explícita. Integrar posteriormente el gitlink aprobado en Git para que el checkout por defecto no quede atrasado; el manifiesto inmutable identifica el par mientras tanto.

Para frontend: compilar en su repositorio, verificar allowlist y ausencia de endpoints demo/hosts antiguos. Para la imagen integrada usar backend del release anterior y el SHA frontend nuevo, no HEAD backend. Reusar capas Docker del backend. Comparar salida backend para probar que no cambió. Desplegar solo la API pública; workers/plataforma retienen sus digest previos si compatibles.

Para backend: build limpio forzado (`node scripts/exec/run.cjs build --force`), frontend del release anterior y Docker Linux amd64. Auditar `npm prune --omit=dev`: el package.json observado incluye dependencias potencialmente de runtime en devDependencies (`pg-boss`, autenticación, etc.); comprobar imports de la imagen final y corregir clasificación si corresponde, sin cambiar versiones silenciosamente. Los tests deben ejecutar la imagen final, no solo el builder.

Para Ruwa: reutilizar ensamblado de `site/` del workflow; verificar enlaces locales y límites HTTP. El paquete puede conservarse para rollback sin reconstrucción. No existe script build npm de Ruwa.

Build/probe de imagen no debe disparar migraciones, bootstrap, proveedor IA ni mail automáticamente. Usar DB desechable con PostgreSQL16 para prueba Azure; los recibos PG18 locales se reutilizan para lo que demuestran, no como equivalencia de versión. Guardar resultado, hash del artefacto y snapshot de entradas. El registry privado objetivo es ACR Basic con pull por managed identity; si se conserva GHCR, detener publicación hasta definir pull privado o aprobar conscientemente visibilidad pública del artefacto saneado.

## 3. Interfaz de CI objetivo (a implementar en el primer plan)

`release-azure.yml` en backend y Ruwa, manual y protegido, con inputs:

| Input | Contrato |
|---|---|
| `release_id` | Identificador único, correlaciona artifact, run y recibo |
| `operation` | `prepare`, `deploy`, `verify`, `rollback` |
| `environment` | Clave presente en mapa aprobado; no inferir nombres |
| `source_ref` | SHA40 del repositorio; checkout exacto con assert |
| `frontend_ref` | SHA40 explícito para Daniela; no se usa en Ruwa |
| `manifest_artifact` | Identidad y hash de manifiesto inmutable, validado |
| `units` | Allowlist explícita API/worker/platform/probe o SWA |

El prepare compila, prueba y publica el artefacto una vez, sin cambiar runtime. Deploy consume el digest probado y rechaza otras fuentes. Verify observa esa revisión. Rollback consume el recibo previo y no ejecuta SQL descendente.
Concurrency `daniela-prod-release` compartida por los cambios que se ejecutan en backend (incluidos frontend) y `ruwa-prod-release` para landing; `cancel-in-progress: false`. GitHub concurrency no coordina entre repositorios: por eso todo mutador de Daniela vive en backend, incluido el orquestado por frontend. Migraciones tienen además lock SQL propio y ventana coordinada con todos los consumers.

El workflow frontend puede seguir compilando por separado; el agente usa GitHub CLI autenticado o una GitHub App de permisos acotados para solicitar la entrega compuesta al backend. No asumir que GITHUB_TOKEN de frontend tiene permisos en backend. No instalar un PAT global como atajo.

Solo cuando ese contrato exista, el agente puede usar `gh workflow run release-azure.yml --repo <repo> --ref <ref-workflow-aprobada>` con inputs estructurados/archivo, registrar run ID y consultar exactamente ese run. Las refs del código desplegado son los inputs verificados, no necesariamente el headSha del workflow. Un `gh run list` genérico no prueba qué versión se desplegó.

Límites sugeridos: build30min, deploy15min, smoke10min, rollback15min. Al exceder, leer estado y preservar exclusión mutua; timeout no significa que Azure haya revertido. Reintentar solo si se demuestra que la operación no ocurrió o que es idempotente.

## 4. Promoción y comprobación

API HTTP: modo de revisiones múltiples con tráfico anterior explícito100%, candidato0%, health/readiness y smoke por label de revisión con acceso controlado. Las pruebas de cookies y OIDC definitivas se hacen sobre dominio canónico después de promover. El hostname de revisión es auxiliar, no se imprime en emails ni se usa como redirect público. Promover100% al candidato y observar15min antes de retirar réplica anterior; límites de réplicas se aplican por revisión y el solapamiento cuesta.

Platform API interna: aplicación separada y contrato compatible con API pública vieja/nueva. Transporte interno HTTPS con hostname exacto y validación TLS; conservar auth/cookies/CSRF de usuario. El proxy loopback actual requiere una adaptación versionada antes de esta topología; no basta con una variable. Sin ingress público para plataforma.

Workers: el tráfico0% no impide consumir la cola. Preflight de backlog, frenar nuevos trabajos si hay incompatibilidad, esperar terminación/lease con límite explícito (propuesta10min ajustada al máximo de los jobs), desactivar consumers viejos y arrancar nueva revisión. No ejecutar dos versiones incompatibles sobre la misma cola. Verificar heartbeat, conexión PG y job representativo con resultado y trazabilidad. El probe global y worker institucional tienen perfiles distintos.

Ruwa: publicar exactamente el artifact preparado, esperar estado terminal y comprobar home, páginas, assets, HTTPS y redirección raíz→www. La publicación estándar SWA no se trata como blue/green garantizado: si falla, republicar el último artifact aprobado.

Smoke mínimo Daniela: `/readyz`, `/config.json`, HTML/assets; login/logout y cookies Secure/HttpOnly/SameSite; operación CRUD autorizada en institución sintética; rechazo de lectura/escritura entre tenants; consola de plataforma; trabajo async y persistencia de archivo después de reemplazar réplica. Sanitizar URLs con tokens, cookies y PII en evidencias. Los tests pagados IA y correo real requieren alcance autorizado; omisión no equivale a PASS.

## 5. Rollback y evidencia

Antes de desplegar conservar: revisiones activas, digest de cada unidad, pesos de tráfico, mapa config, versiones de secretos, estado/checksums SQL, esquema de payload de jobs y referencia de backup. No rotar JWT/SESSION/APP_KEK durante un cambio de frontend. Configuración a nivel app puede afectar todas las revisiones y no se revierte solo cambiando tráfico.

API: volver100% a la revisión previa si código/esquema son compatibles; verificar `/readyz` y login. Si revisión fue eliminada, crear una desde el digest y config previos, nunca desde una etiqueta mutable. Worker: drenar nueva versión y restaurar digest anterior compatible con cola/esquema. SWA: upload artifact previo con hash verificado. Credenciales revocadas no se reactivan como rollback automático.

DB: expand/contract en releases diferentes; nunca deshacer SQL a ciegas ni modificar checksum en `schema_migrations`. Una migración parcialmente aplicada conserva commits previos (runner transacciona archivo por archivo). Congelar promoción, diagnosticar el archivo exacto; corregir mediante versión revisada o restaurar a otro servidor, con aprobación de pérdida de datos y punto de corte. Propuesta de RPO24h/RTO4h debe validarse con simulacro antes de uso real; PITR y snapshots deben incluir archivos y acceso a APP_KEK de forma coherente.

DNS no pertenece al rollback ordinario de código: el hostname y enlaces se conservan. Solo el primer cutover revierte web al inventario previo; jamás tocar MX/SPF/DKIM/DMARC. Si un recurso que sostiene un CNAME se va a eliminar, retirar/reasignar primero ese registro para evitar referencias colgantes.

Conservar manifiestos/recibos sanitizados en Git, artefactos y logs al menos90d según política aprobada; excluir secretos y datos académicos. Los artifacts actuales de7d no bastan para una recuperación duradera: ajustar retención y conservar la última versión aceptada independientemente del TTL de Actions. El recibo enumera unidades retenidas con su SHA/digest real, no les asigna el SHA del release nuevo.

## Fuentes técnicas

- [Revisiones ACA](https://learn.microsoft.com/en-us/azure/container-apps/revisions): cambios de app y de revisión, inmutabilidad y promoción.
- [Identidades administradas ACA](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity): identidad y acceso a recursos.
- [Facturación ACA](https://learn.microsoft.com/en-us/azure/container-apps/billing): asignaciones mensuales compartidas y cargos por réplica.
- [Triggers GitHub Actions](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow): dispatch y permisos entre repositorios.
- Reconsultar CLI/API docs solo si cambió versión o contrato; no en cada release sin necesidad.
