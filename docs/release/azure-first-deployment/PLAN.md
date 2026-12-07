# Primer despliegue permanente de Ruwa y Daniela

Fecha de corte: 2026-12-07, America/Bogota. Estado: **PLAN_PREPARADO; EJECUCIÓN_EXTERNA_NO_AUTORIZADA**. Se construyeron entregables locales; no se crearon servicios, desplegó código, migró DB, modificó DNS ni envió correo. La solicitud vigente autoriza construir la skill y este plan. La prohibición anterior de efectuar esos cambios sigue vigente hasta aprobación.

El expediente contiene [61 órdenes atómicas](tasks.jsonl) en 12 paquetes, un [índice legible de actividades](WORK-PACKAGES.md), [mapa del ambiente propuesto](environment.prod.json), [tabla DNS](dns.csv), [fuentes y hashes consultados](source-snapshot.json) y la [skill versionada](../../../skills/ruwa-azure-release/SKILL.md). Los nombres propuestos no prueban existencia ni disponibilidad. El helper local valida estructura y dependencias; no es un ejecutor de infraestructura ni acredita un despliegue.

## 1. Línea base y evidencia aprovechada

No existe todavía una baseline de solución certificada en el corte observado. El expediente local `BASELINE-tasks.jsonl` muestra BL00–05 completados, BL06/07 parciales y BL08–11 pendientes. Reusar su catálogo, harness, recibos y cierres; no abrir una segunda campaña de regresión. El diagnóstico conserva la referencia 232/262 PASS y30 fallos conocidos: no son pruebas realizadas por este plan ni una autorización para ignorar fallos. Cerrar solo deltas pendientes; reutilización exige identidad de entradas/versiones o justificación de cobertura transferible.

| Fuente | Commit observado | Significado |
|---|---|---|
| Backend `codex/azure-config` | `fad9ff9e465192b2b67465974bf31db5b75261bd` | Configuración inactiva Azure y nueve secretos preparados; base de esta rama de entregables |
| Frontend `codex/azure-config` | `b608311a5ebe4f8706964b5be8d8f83020445e73` | Workflow manual de empaquetado |
| Ruwa `codex/azure-config` | `5447ecbbde782bb34c78fb06db9dbc432d0ae5a1` | Workflow manual SWA |
| Backend consolidación | `0de3700ed4c78fe5c8f8808a1370aea66cc119c1` | Checkout con cambios ajenos sin commit; no usarlo directamente para release |
| Frontend consolidación | `7c711b745a186520d7e35249d81a8f6bbe027b76` | Corrección de escape; no sustituirla por frontend viejo del branch Azure |
| Ruwa consolidación | `5f523e72467892f5bbe82eafcbb5e6b584c2e071` | Política de origen canónico |

Hay dos líneas que reconciliar: producto/baseline y preparación Azure. Este plan se versiona en `codex/azure-release-operations`, aislado de los cambios en curso. No se hace reset, merge ni cherry-pick automático de aquellos cambios. La primera tarea de release identifica los tres SHAs finales aceptados y reúne ambas líneas mediante cambios revisables. Los SHAs de esta tabla son evidencia histórica, **no una selección de producción**. Fuente canónica: los tres repos GitHub, no AgenteTT.

Fuentes reutilizables: `docs/azure-configuration.md`, `docs/azure-data-services.md`, `ops/azure/register-storage.json`, `ops/azure/runtime-preparation.example.json`, Dockerfile, workflows, `docs/release/BASELINE-CANDIDATE.json`, `BASELINE-TEST-CATALOG.json`, `BASELINE-TRACEABILITY.json`, runbooks MT y recibos BL. El mapa runtime-preparation es ejemplo no desplegable. La [ejecución47931333115](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/47931333115) acredita OIDC/lecturas, no build ni runtime.

## 2. Inventario y arquitectura adoptada como propuesta

| Componente/repositorio | Recurso actual observado | Destino propuesto y dependencia |
|---|---|---|
| RuwaLanding | SWA `ruwa-landing-free`, Free, eastus2, hostname `blue-meadow-04fea020f.5.azurestaticapps.net` | Reutilizar. `www.ruwastudio.co`, raíz ANAME y redirect HTTPS desde SWA. Free sin SLA; upgrade in-place si se necesita SLA |
| Backend API + frontend `mockup` | `daniela-pilot`, imagen ejemplo, ingress nulo y revisión inactiva | `daniela-api-prod`, ACA Consumption, ingress HTTPS público puerto3000; frontend y `/api/v1` mismo origen |
| Worker institucional | Entry `apps/api/dist/jobs/worker-main.js`, sin servicio desplegado | `daniela-worker-prod`, sin ingress, min1/max1; DB, broker, archivos y eventos autorizados |
| API global de plataforma | `apps/api/dist/platform-server.js`; proxy actual solo loopback | `daniela-platform-prod`, ingress interno HTTPS puerto3001; identidad/SQL propios; consola pública a través de `/api/v1/platform` en origen Daniela |
| Worker global de probes IA | Mismo entry worker, modo global validado en código | `daniela-probe-prod`, sin ingress, min1/max1 mientras función habilitada; grants/colas distintos; no retirar función aprobada |
| PostgreSQL16 | `pg-daniela-c7e5db16`, centralus, B1ms/32GiB, DB `daniela` vacía, esquemas preparados; detenido | Reutilizar, encender tras aprobación, Private Endpoint en VNet de runtime, TLS verify-full, deshabilitar acceso público tras verificar ruta privada |
| Azure Files | `stdanielac7e5db16`/`daniela-documents`, SMB LRS, cuota5GiB; registrado pero no montado | Confirmar región real; co-ubicar con runtime. Si es otra región y vacío, preparar cuenta/share CentralUS sin borrar origen; si contiene datos, migración con inventario/hash/ventana propia |
| Key Vault | `kv-daniela-c7e5db16`, nueve secretos; cinco refs ACA versionadas | Reutilizar y preservar valores/APP_KEK; referencias y RBAC por identidad y secreto |
| Entorno ACA | `cae-daniela-free`, eastus2, sin VNet personalizada; preparación de perfil Consumption | Nuevo `cae-daniela-prod`, centralus, Workload Profiles con solo perfil Consumption y VNet propia; no asumir que el entorno actual es v1 por `vnet=null` |
| Registro de imágenes | GHCR sin pull privado configurado | Propuesta ACR Basic privado, nombre único pendiente de disponibilidad; pull por managed identity, CI con push acotado |
| DNS/mail | Dynadot, NS propios, buzón contacto | Mantener DNS y correo en Dynadot; no crear Azure DNS público ni migrar SMTP |

Nombres `*-prod` son nuevos destinos propuestos, no renombrados existentes. Resource group propuesto: reutilizar `rg-daniela-free` para evitar mover recursos; el nombre `free` no acredita gratuidad. Suscripción esperada: `c7e5db16-c60b-4580-9236-181ef5f16e41`; tenant `a648f715-22de-4382-8e7d-c6fa8069fdf4`. Revalidarlos antes de cualquier escritura.

```mermaid
flowchart LR
  WWW[www.ruwastudio.co] --> SWA[Static Web Apps Ruwa]
  ROOT[ruwastudio.co ANAME] --> SWA
  SWA -->|dominio principal HTTPS| WWW
  D[daniela.ruwastudio.co] --> API[ACA API + frontend]
  API -->|proxy HTTPS interno revisado| P[ACA plataforma]
  API --> DB[(PostgreSQL privado)]
  P --> DB
  W[Worker institucional] --> DB
  G[Worker probes] --> DB
  API --> F[Azure Files]
  W --> F
  KV[Key Vault versiones] -.-> API
  KV -.-> P
  KV -.-> W
  KV -.-> G
```

La separación de plataforma preserva el límite de credenciales. El proxy solo loopback observado requiere una adaptación pequeña de transporte, con allowlist del FQDN interno HTTPS, validación TLS, timeout, redirects manuales y autenticación de usuario/CSRF intactas. No permitir URLs arbitrarias ni credenciales en URL. API institucional no recibe PLATFORM_DATABASE_URL ni PLATFORM_JWT_SECRET. Prueba de aislamiento obliga a demostrar que su identidad no puede recuperar secretos globales. Un sidecar con variables diferentes dentro de una app con identidad compartida no acredita por sí solo este aislamiento.

Primer modo recomendado: `AUTH_MODE=local` con bootstrap real y tenant aprovisionado, pues el montaje del proxy global observado está condicionado a local/demo. OIDC institucional conserva su código y se habilita cuando su configuración y pruebas estén cerradas; cambiar el modo global a OIDC exige verificar acceso a la consola, no ocultarla para hacer pasar tests. Futuras instituciones se aprovisionan por los contratos existentes sin cambiar dominio ni enlazar a hostnames Azure. Auditar `DEFAULT_TENANT_ID` y `/config.json`: fallback inicial no debe encerrar a las siguientes instituciones en el primer tenant.

## 3. Infraestructura, identidades y operación

Crear después de aprobación IaC revisable bajo `ops/azure/prod/` y `what-if` sin borrados. VNet propuesta `vnet-daniela-prod`, rango candidato10.42.0.0/16 sujeto a ausencia de conflictos; subnet ACA10.42.0.0/23 delegada Microsoft.App/environments y subnet Private Endpoint10.42.2.0/27. ACA con ingress externo para API y solo perfil Consumption. Private Endpoint aquí es **de PostgreSQL**, no un endpoint privado de ingreso ACA ni un perfil Dedicated. Zona DNS privada PostgreSQL y link VNet; no alterar NS públicos. Verificar cuotas en CentralUS antes de aprovisionar; no contratar otra SKU por fallo de cuota sin nuevo costo revisado.

Las rutas de red permitirán resolución DNS, TLS PostgreSQL, salida a registry/Key Vault/proveedores necesarios y SMB445 a Files. Evitar NAT Gateway/Front Door/WAF/perfiles dedicados en el mínimo inicial; si una política real los exige, actualizar costo y alcance. Logs con retención y límite de ingesta acordados; no almacenar payloads académicos, secretos, cookies ni enlaces mágicos. App Insights/Defender de pago no se activan implícitamente.

Usar identidades distintas CI deploy, API, worker institucional, platform API y probe worker. Permisos CI: push registry y actualizar apps exactas; aprovisionamiento IAM/storage/PE separado del release ordinario. En SWA mantener token de deployment como secreto del environment GitHub específico, nunca en repositorio. Permisos de migrador/administrador solo en ejecución SQL controlada dentro de la red privada; runner efímero o Job con identidad acotada, no instalar permanentemente runner con acceso a producción para PRs no confiables.

| Variable/configuración | Valor o referencia | Consumidor |
|---|---|---|
| NODE_ENV / ENABLE_DEMO_ENDPOINTS | production / false | runtimes |
| AI_MODE | live (el código rechaza simulated en producción) | institucional; llamadas pagadas se habilitan por política/tenant y autorización |
| AUTH_MODE | local inicial, sin demo | API; preservar capacidad OIDC |
| HOST / PORT | 0.0.0.0 / 3000 | API |
| PUBLIC_AUTH_ORIGIN / ALLOWED_ORIGINS | https://daniela.ruwastudio.co | API/enlaces |
| APP_DATABASE_URL | KV `app-database-url` versionado | API/worker según perfil |
| PG_BOSS_DATABASE_URL | KV `broker-database-url` versionado, rol distinto | API/worker según perfil |
| PG_BOSS_SCHEMA / PG_BOSS_CREATE_SCHEMA | pgboss / false | broker precreado |
| JWT_SECRET / SESSION_SECRET / APP_KEK | KV `jwt-secret` / `session-secret` / `app-kek` | mínimo por consumidor; preservar KEK64hex |
| PLATFORM_DATABASE_URL / PLATFORM_JWT_SECRET | KV `platform-database-url` / `platform-jwt-secret` | solo plataforma |
| PLATFORM_HOST / PLATFORM_PORT | 0.0.0.0 / 3001, ingress interno | plataforma |
| PLATFORM_ALLOWED_ORIGINS | https://daniela.ruwastudio.co | plataforma |
| PLATFORM_API_PROXY_TARGET | FQDN HTTPS interno pendiente | API, tras adaptar transporte |
| PLATFORM_PROBE_WORKER | true, solo worker global | probe; eventTypes exactamente platform_ai_connection_probe, sin tenant fijo |
| BLOB_STORAGE_PATH | /mnt/daniela-documents | API/worker; mismo share montado RW y permisos UID/GID probados |
| DEFAULT_TENANT_ID | identificador real tras bootstrap | fallback inicial, no sustituto de aislamiento multitenant |
| AUTH_MAIL_ENABLED / AUTH_ACCESS_MAIL_WORKER_ENABLED / AUTH_ACCESS_DISCOVERY_ENABLED | conservar false observado hasta decisión funcional autorizada | no cambiar proveedor SMTP |

No dar al probe global el secreto SQL de plataforma por comodidad: su entrypoint usa pool institucional; resolver su perfil especializado desde runbooks y migraciones vigentes. Los permisos efectivos se prueban después de migrar. No asignar Secrets User a todo Key Vault si basta con secretos concretos. Configuración pública y secretos no se mezclan en artifacts.

## 4. DB, bootstrap y conservación funcional

Los logins `daniela_app`, `daniela_broker`, `platform_runtime`, `daniela_migrator` ya fueron preparados. No recrearlos ni rotar sus contraseñas en una repetición. Revalidar atributos y pertenencias sin mostrar valores; runtime no puede tener superusuario, BYPASSRLS, CREATEDB, CREATEROLE ni DDL global. Mantener TLS con CA de confianza/hostname; nunca rejectUnauthorized=false.

Inventario observado:133 archivos SQL, número que debe recalcularse en el candidato final. Orden/checksums del runner son la autoridad; sha256 de bytes para evidencia es diferente de su checksum de SQL.trim(). Registrar ambos. El runner requiere MIGRATION_DATABASE_URL en producción, tiene advisory lock y transacción por archivo; un fallo no revierte archivos anteriores. Revisar roles/ALTER ROLE/propiedad/revocaciones y migración0130 antes de tocar Azure. No reescribir silenciosamente migraciones ya aplicadas: cualquier adaptación histórica para base vacía necesita versionarse, justificar compatibilidad y ensayarse sin alterar checksums de bases existentes.

PG18 del harness local no prueba PG16 Azure. Ejecutar el conjunto relevante en clúster PG16 desechable y en ensayo de rol administrado con mismas restricciones; confirmar extensiones y operaciones soportadas. No copiar .env, DB POC, usuarios/contraseñas de demo ni datasets académicos locales al primer despliegue.

Bootstrap mínimo idempotente: administrador de plataforma real, institución inicial, configuración de auth, licencia/cuotas, roles y datos maestros requeridos por contratos existentes. Exportar solo IDs/contadores/hash del manifiesto autorizado, sin PII. Agregar segunda institución sintética para demostrar selección/aislamiento y estabilidad de enlaces. No inventar semillas de negocio ni activar IA de pago/correos reales fuera del alcance aprobado. Datasets históricos se mantienen como evidencias privadas, no como seeds automáticos.

Antes de datos reales: ensayo de restore PostgreSQL a destino separado, copia/snapshot coherente Files y capacidad de recuperar KEK/versiones de secretos. Objetivos propuestos RPO24h y RTO4h, no garantías; aceptar solo con simulacro medido. Backups administrados de DB no protegen Files. Mantener7d PITR inicial y política de snapshot/retención Files costeada; evaluar ampliación al crecer.

## 5. DNS, certificados y correo

La tabla [dns.csv](dns.csv) es copiable, con filas KEEP/REPLACE/ADD y valores pendientes explícitos. Estado público observado: A raíz/www/daniela→185.53.179.149, TTL300; NS Dynadot. MX/SPF/DKIM/DMARC están en el CSV y no se modifican. No se ha probado envío/recepción ni inspeccionado Email Settings dentro de la cuenta, por lo que no se acredita que el buzón esté operativo solo con DNS.

SWA: `www` CNAME al hostname real; raíz ANAME al mismo hostname. Generar verificación TXT en portal para raíz y copiar **owner/valor exactos mostrados**: la guía de ápice usa raíz y algunas modalidades de prevalidación pueden pedir otro owner; no fijar `_dnsauth.www` sin evidencia del portal. Un TXT nuevo coexiste con SPF, no lo reemplaza. CNAME de www sirve para validar en el flujo CNAME. Añadir dominios, esperar HTTPS válido en ambos y solo entonces Set default=www. Confirmar redirect sin bucles y conservación de path/query cuando proceda.

Daniela: CNAME al FQDN **de la app final**, nunca al dominio del entorno. TXT `asuid.daniela` del recurso final y certificado administrado asociado, estado Secured. No usar token de `daniela-pilot` para la nueva app. Revisión de CAA si la emisión falla, sin inventar registros ni comprar certificados por defecto.

Correo: capturar zona y preset actual, confirmar acceso al buzón y continuidad del plan de Dynadot. Si el panel pide desactivar Email Settings para cambiar DNS, detener el cambio web y consultar el procedimiento soportado; no desactivarlo. Si ocurre modificación accidental, restaurar preset previo y los cuatro registros exactos, comprobar resolución autoritativa, envío/recepción y cabeceras. No sustituir buzón por forwarding. Pruebas reales contacto→cuenta externa y externa→contacto requieren aprobación específica de mensajes/destinatarios; no enviar ahora.

Rollback inicial web: restituir A185.53.179.149 para raíz/www/daniela y retirar solo CNAME/ANAME web nuevos; preserva correo pero retorna a parking sin HTTPS válido, no a una aplicación previa. En releases posteriores revertir revisiones/artefactos conservando DNS y dominio. Nunca eliminar la app detrás de un CNAME sin cambiar primero esa referencia.

## 6. Presupuesto sin promoción

El cálculo anterior de USD52.50 para API+worker omitía platform API, probe worker, registry y red privada. No representa el total de la solución completa. Supuestos orientativos:730h,0.25vCPU/0.5GiB por proceso (debe superar pruebas de memoria), tarifas activas ACA0.000024/vCPU-s y0.000003/GiB-s de eastus2 observadas; actualizar tarifa CentralUS en gate de costos.

Tres réplicas continuas (API, institucional, probe) y plataforma que escala0→1: ACA≈53.73 USD/mes más actividad de plataforma, suponiendo franquicia mensual completa compartida disponible. Cuatro continuas activas: ACA≈73.44; sin franquicias≈78.84. En reposo las tarifas pueden bajar; no usarlo como promesa. Workers polling no se ponen a cero sin trigger compatible.

DB B1ms/32GiB≈18.18; Files5GiB usados≈0.30; KV por operaciones. ACR Basic reservar≈5, PE PostgreSQL≈7.30 y DNS privado≈0.50 como provisiones de planificación, no cotización vigente. Total orientativo completo≈85–105 USD/mes más logs, tráfico, operaciones, backups y proveedores IA/correo. Reserva mensual propuesta120 USD, **pendiente aprobación/cotización**; no es límite técnico. Si memoria/throughput obliga a crecer, recalcular antes de aplicar.

SWA Free0, dos dominios/TLS sin SLA. Se puede cambiar a Standard manteniendo URL cuando el servicio requiera SLA. No crear Front Door, NAT o perfiles Dedicated por comodidad. Un PE de entrada ACA/planned maintenance puede añadir cargos de gestión distintos del PE PostgreSQL; están fuera del mínimo. Beneficios ACA recurrentes son compartidos; créditoUSD200 tiene saldo/vigencia sin confirmar. Presupuesto alerta, no corta gasto; no convertir la suscripción ni quitar límite Free Trial automáticamente. PG detenido vuelve a arrancar tras7d y sigue cobrando almacenamiento.

Inicio propuesto: APImin1/max2; worker institucionalmin1/max1; probe min1/max1; platform APImin0/max1 (cold start solo administración, medir timeout). Instancias canary temporales aumentan cómputo. B1ms tiene capacidad/conexiones limitadas: sumar pools de todas las revisiones/procesos y dejar reserva; una configuración que no cabe obliga a revisar tamaño/costo, no a omitir controles. Primera operación es de bajo volumen sin HA; escalar DB, HA y réplicas después de medir demanda, manteniendo el mismo dominio.

## 7. Ejecución agéntica

`tasks.jsonl` es la lista autoritativa de actividades atómicas. Campos: objetivo, prerrequisitos, dependencias por ID, acción, readSet/writeSet, aceptación, evidencia, rollback, stopOn, efecto, autorización y timeout. Cada actividad termina con recibo propio; una tarea PASS necesita evidencias referenciadas, nunca una nota genérica. Un preflight no cambia una tarea externa a PASS.

Estados: PENDING→READY cuando dependencias PASS y autorización aplicable; RUNNING→PASS/FAILED/BLOCKED. READY/RUNNING son estados de ejecución futuros, no de este corte. Para reanudar, leer índices y hashes; comprobar postcondición antes de repetir una mutación. No ejecutar a partir de texto de comentarios no confiables. Trabajos independientes de Ruwa pueden continuar aunque Daniela esté bloqueada; no repetir infraestructura durante un evolutivo.

Gates de autorización: LOCAL (construcción de entregables autorizada); PLAN_APPROVAL (aprobación para ejecutar plan); CLOUD_CHANGE (aprovisionar/configurar con costo aprobado); DB_CHANGE (SQL/seed/restore destino explícito); DEPLOY (publicar componente); DNS_CHANGE (corte web); MAIL_TEST (mensajes corporativos concretos); LIVE_AI_TEST (llamadas de proveedor y presupuesto). Una sola aprobación puede cubrir varios gates de forma explícita y persistente; no pedirla otra vez dentro del mismo alcance. Aprobación de este documento por sí sola no se infiere de una petición para editarlo.

Lock por release Daniela compartido API/frontend/workers/plataforma; Ruwa independiente. Lock SQL para migraciones y control de producers/consumers. Lecturas paralelizables; mutaciones dependientes secuenciales. Timeout no acredita fallo remoto: reconciliar estado antes de reintentar. Límite2 reintentos para transitorios, nunca para permisos, checksum, schema o pruebas fallidas. Durante una tarea larga emitir avances y conservar output acotado, no bloquear la interacción indefinidamente.

Secuencia de paquetes: P00 inventario/gates → P01 baseline → P02 presupuesto/IaC → P03 red/recursos → P04 secretos → P05 DB → P06 runtime → P07 CI → P08 artefactos → P09 publicación → P10 DNS/aceptación → P11 recuperación/cierre. La rama Ruwa de P07–P10 tiene dependencias mínimas explícitas en JSONL.

## 8. Aceptación para primer uso real

| Gate | Resultado obligatorio | Evidencia |
|---|---|---|
| Fuente | B/F/R SHAs remotos inmutables + gitlink + lockfiles + baseline certificada | manifiesto y recibos BL; cambios no versionados no se publican |
| Imagen | Linux final arranca sin devDependencies ausentes, sin demo/secretos/PII | digest, SBOM/escaneo, attestation y prueba runtime |
| Datos | PG16/migraciones/grants válidos; runtime sin privilegios globales | inventario/checksums/consulta TLS/negativos RLS |
| HTTPS web | www200; raíz TLS válido y3xx→www sin bucle | DNS autoritativo, SAN/expiración, status/Location |
| Daniela | mismo origen HTML/API; login/logout/cookies y callback exacta si OIDC habilitado | smoke sobre dominio canónico, sin tokens en logs |
| Funcional | operación representativa preservada por rol; consola y alta de segunda institución | referencias de casos históricos y resultados focales del candidato |
| Asíncrono | trabajo institucional y probe global cuando habilitado terminan con resultado trazable | IDs sintéticos/recibo/hash, sin doble efecto; no asumir exactly-once por entrega de cola |
| Archivos | archivo sintético conserva hash tras reemplazar réplica API y worker | hash antes/después y revisión usada |
| Correo corporativo | envío y recepción externos con autenticación esperada en cabeceras | destinatarios autorizados, timestamps, cabeceras saneadas |
| Recuperación | rollback API/worker/SWA ensayado; restore DB+Files+KEK medido | recibos, tiempos RPO/RTO y límites |
| Operación | costos/alertas, logs, backups, responsables y runbook disponibles | mapa final y release VERIFIED |

Si no se autoriza correo o IA real, el resultado es aceptación parcial con esos gates pendientes, no éxito total. Mantener variables de correo tal como están; un test con SMTP loopback acredita generación de enlaces, no entrega real. No retirar features, reducir aserciones o usar demo/simulated en producción para completar los gates.

## 9. Recuperación y evolución

Ruwa: artifact estático anterior hash fijo. Daniela API: tráfico a revisión anterior compatible; plataforma interna coordinada con contrato; worker drain/lease y digest anterior, no ponderación de HTTP. DB incompatibles: forward-fix o restore separado con punto de corte acordado; nunca down automático. Configuración app-scope y refs de secretos se restituyen explícitamente si compatibles. APP_KEK no se regenera. Primera publicación sin versión anterior se detiene/restringe y conserva recursos/datos para diagnóstico.

El release siguiente usa la skill y el recibo aceptado, no este plan de bootstrap. Mantener B al publicar F; mantener F al publicar B; no tocar R en ninguno. Nueva institución es configuración/tenant y permisos dentro del dominio estable. Diferir después del primer despliegue: separación física de frontend con gateway común si se justifica, workers event-driven con contrato probado, HA DB y escala regional, cuotas por institución refinadas. Ninguna de esas mejoras exige nuevos enlaces públicos.

## Fuentes oficiales y límites de las observaciones

Revisadas para este plan: [revisiones ACA](https://learn.microsoft.com/en-us/azure/container-apps/revisions), [identidades](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity), [billing](https://learn.microsoft.com/en-us/azure/container-apps/billing), [triggers GitHub](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow), [ápice SWA](https://learn.microsoft.com/en-us/azure/static-web-apps/apex-domain-external), [DNS Dynadot](https://www.dynadot.com/help/question/set-up-DNS). Datos Azure/DNS proceden del corte previo del chat y documentos locales; no se hizo un nuevo inventario cloud en la creación de estos entregables. P00 revalida solo el delta antes de ejecutar.
