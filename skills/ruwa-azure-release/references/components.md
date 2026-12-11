# Componentes publicados

Corte: 8 de diciembre de 2026. Consultar el recibo vigente y Azure antes de publicar; estos datos no son un monitor.

| Repositorio | Artefacto y publicador | Destino |
|---|---|---|
| DanielaBackend | Dockerfile; azure-daniela.yml en main; SHA backend y frontend exactos | Container App daniela-prod, entorno cae-daniela-prod, eastus2 |
| danielaFrontEnd | Assets incorporados a imagen API; azure-frontend.yml prepara, publicador backend publica con component=frontend | Misma app y origen https://daniela.ruwastudio.co |
| RuwaLanding | azure-ruwa.yml ensambla site/ mediante allowlist | SWA ruwa-landing-free, https://www.ruwastudio.co |

RG rg-daniela-free; PostgreSQL pg-daniela-c7e5db16/DB daniela, PG18/B1ms/32 GiB centralus; KV kv-daniela-c7e5db16; Files stdanielac7e5db16/daniela-documents; ACR privado acrdanielac7e5db16, Basic. PostgreSQL tiene acceso público desactivado y Private Endpoint; no abrirlo para un release ordinario. Los recursos antiguos daniela-pilot/cae-daniela-free no son el runtime productivo.

## Publicación existente

azure-daniela.yml usa workflow_dispatch desde main, source_ref SHA completo, frontend_ref opcional, component backend/frontend, build_image=true y deploy=true. build_embeddings=true solo si cambia el servicio semántico o se necesita su primer empaquetado. El workflow prueba la imagen final una vez y publica su digest en ACR; release_runtime.py verifica identidad/destino/configuración y actualiza las imágenes seleccionadas.

Para frontend, usar SOURCE_REF igual al tag ruwaBackendSha vigente en Azure y frontend_ref solicitado. Para backend, conservar explícitamente el frontend vigente salvo autorización de actualizar ambos; no aceptar silenciosamente otro gitlink. El primer par publicado fue backend f4fb09d8cf03f4b437d7e6fae727a9b56824a019 + frontend ca6769190f5d19d6a6d3ce300ad914944b589bce, producto equivalente a la baseline.

Gates AZURE_DEPLOYMENT_ENABLED y AZURE_RUNTIME_READY habilitados. Son condiciones técnicas, no autorización permanente. OIDC GitHub mantiene AcrPush solo en el ACR, Reader en el entorno y Container Apps Contributor solo en daniela-prod; no requiere Contributor en la suscripción.

## Procesos y datos

Cinco contenedores en una réplica: API/frontend, plataforma loopback3002, worker inst_andina, worker global de probes y embeddings locales loopback8766. Plataforma conserva sus credenciales separadas; API/worker no reciben credenciales de migrador o plataforma. La identidad gestionada del app tiene lifecycle=None para impedir que los procesos recuperen secretos de otros perfiles.

Frontend-only conserva imágenes de workers/plataforma/embeddings. Todos los contenedores reinician al crear una revisión: independencia de versión no significa independencia física. Ruwa sí es una publicación separada.

Universidad Andina y sus usuarios/materias/talleres ya están importados. No volver a sembrar. Para otra institución, alta de datos y consumidor por tenant según el contrato de Git; el dominio público sigue siendo el mismo. Mantener una réplica hasta revisar capacidad: PG50 conexiones, 15 reservadas, límites de rol app10/broker20/plataforma5. DB_POOL_MAX no está conectado al pool en esta baseline.

Files monta /mnt/daniela-documents; modelos locales en montaje de solo lectura. No regenerar APP_KEK ni JWT_KEYRING. Correo automático no activado/cambiado; para ingresar usar acceso institucional. No realizar llamadas IA o envíos reales como smoke implícito.

Dynadot conserva NS y buzón. Con autorización explícita se pasó a registros de correo manuales. La raíz usa A20.75.112.13 de stableInboundIP; www CNAME al SWA y dominio predeterminado, Daniela CNAME al ACA. No tocar DNS en releases ordinarios.
