# Primer despliegue desde Git: Ruwa y Daniela

Actualización: 2026-12-08, America/Bogota. Estado: **DESPLEGADO**. Ver [cierre real](DEPLOYED-2026-12-08.md), [recibo](deployment-receipt.json) e [inventario vigente](environment.prod.json). Los apartados siguientes conservan el plan previo y sus decisiones; no deben ejecutarse de nuevo. Las actividades de tasks.jsonl registran su cierre y las pruebas excluidas.

El punto de partida es el commit elegido en Git. Se reutilizan el código, los workflows y los recursos ya preparados. El primer despliegue completa únicamente la configuración que falta para ejecutar ese código. No requiere una certificación global de baseline, fusionar otras ramas ni rediseñar la infraestructura.

Este plan reemplaza el alcance más amplio de su versión anterior. Contiene [20 actividades](WORK-PACKAGES.md) en seis paquetes; [tasks.jsonl](tasks.jsonl) conserva sus dependencias y criterios para ejecución agéntica. El [mapa de destino](environment.prod.json) identifica recursos existentes; la [skill](../../../skills/ruwa-azure-release/SKILL.md) sirve para despliegues posteriores por repositorio.

## 1. Qué versión se publica

La referencia acordada para el primer despliegue es **baseline-2026.12.08**, resuelta localmente en los tres repositorios:

| Componente | Commit de la etiqueta |
|---|---|
| Backend | 487e2de92cc2cf09ff8717e5dd5c1eb1f7561718 |
| Frontend / gitlink mockup | ca6769190f5d19d6a6d3ce300ad914944b589bce |
| Ruwa | 4c82dc3ad378a64ee9e7cd86ed5238b709c62100 |

La baseline cierra 99 fallos históricos y 7 casos incompletos: 262 archivos de API/dominio y 254 casos E2E aprobados; 22 lotes completos, cero pendientes. Instalación, reinicio y recuperación en PostgreSQL 18 están verificados. Reutilizar el manifiesto docs/release/BASELINE-CURRENT.json, el informe docs/release/recovery/CLOSURE.md y el recibo CI-FINAL-48147460249.json de esa etiqueta. La diferencia del commit backend etiquetado frente a la fuente probada es documental, según el manifiesto de cierre.

Continuar producto desde recovery-20261207/DanielaBackend, con mockup enlazado; Ruwa vive en su repositorio hermano. Esta rama azure-release-operations contiene los entregables operativos sobre una fuente anterior: su HEAD no sustituye el commit de producto aprobado. No se modifica ni retaggea la baseline para actualizar este plan.

Resolver la rama/tag solicitada a un SHA completo una sola vez. Si se solicita lo último de main, ese SHA es el candidato. Usar checkout limpio; cambios locales sin commit y ramas de consolidación ajenas quedan fuera. Un problema relevante de ese candidato debe corregirse en Git antes de publicar.

Para el primer Daniela, usar el frontend fijado por el gitlink mockup del backend, salvo que se elija expresamente otro SHA frontend. En un evolutivo solo frontend se conserva el backend desplegado; en uno solo backend se conserva el frontend desplegado y se comprueba su compatibilidad. Registrar el par efectivo.

[source-snapshot.json](source-snapshot.json) separa la baseline vigente de las observaciones históricas. Los antiguos pendientes de consolidación están cerrados; no reabrirlos ni repetir las suites aprobadas. Preparar el artefacto de entrega y comprobar únicamente el delta y la operación en Azure. El cierre no publicó la imagen en un registro ni realizó despliegue, llamadas LIVE o correo real.

## 2. Qué se reutiliza

| Repositorio o dependencia | Preparación existente | Configuración pendiente del primer uso |
|---|---|---|
| RuwaLanding | azure-ruwa.yml ensambla site/; SWA ruwa-landing-free, Free, eastus2 | Token/gate de deploy, publicar y asociar dominios |
| DanielaBackend | Dockerfile, scripts de build, azure-daniela.yml; ACA daniela-pilot en cae-daniela-free, eastus2 | Imagen real, permisos, ingress y configuración de procesos |
| danielaFrontEnd | Build y azure-frontend.yml; assets integrados en imagen backend | Seleccionar SHA y empaquetarlo con backend conservado |
| PostgreSQL | pg-daniela-c7e5db16, centralus, PG16 B1ms/32GiB, DB daniela; detenido en el corte | Resolver diferencia con contrato validado PG18 antes de migrar; luego conexión, migraciones y bootstrap |
| Azure Files | stdanielac7e5db16 / daniela-documents; registrado en entorno ACA | Montaje efectivo para API/worker |
| Key Vault | kv-daniela-c7e5db16; secretos y roles preparados | Comprobar referencias y permisos por consumidor |
| DNS y correo | Dynadot; contacto@ruwastudio.co | Cambiar solo registros web y verificar continuidad del buzón |

Reutilizar rg-daniela-free, suscripción c7e5db16-c60b-4580-9236-181ef5f16e41 y tenant a648f715-22de-4382-8e7d-c6fa8069fdf4. Revalidar el destino al ejecutar; los nombres free/pilot no obligan a sustituirlo para uso permanente.

**No se prescribe crear ACR, otra región, VNet ni cuatro nuevas apps.** GHCR ya está previsto en Git; comprobar acceso de Azure al paquete. El workflow actual exige pull anónimo: no cambiar privacidad automáticamente. Si hace falta pull privado, resolver ese faltante. La topología final debe ejecutar los procesos de Git, preservar sus límites de credenciales y caber en los recursos elegidos.

API/frontend comparten imagen. Un release frontend reconstruye esa imagen manteniendo backend; no cambia workers por defecto. Si varios procesos comparten una unidad Azure, su reinicio conjunto debe quedar explícito. Ruwa se publica independientemente de Daniela.

## 3. Faltantes concretos de Daniela

El workflow azure-daniela.yml verifica una preparación inactiva: sin ingress, revisiones detenidas y un solo contenedor. No basta con pulsar deploy. Adaptarlo mínimamente para distinguir preparación y runtime activo, publicar el SHA exacto y reutilizar el artefacto probado, conservando OIDC y las validaciones del destino. La identidad observada tiene Reader; otorgar solo la escritura necesaria sobre los recursos afectados.

Ejecutar los entrypoints que la versión seleccionada necesita: API server.js, worker jobs/worker-main.js, plataforma platform-server.js y perfil de probes si está habilitado. El proxy de plataforma observado acepta HTTP loopback: conservar ese contrato; no imponer una reescritura HTTPS remota para desplegar. Resolver el alojamiento concreto antes de activar el runtime, sin ocultar consola o workers. Variables distintas no prueban aislamiento cuando la identidad Azure es compartida.

| Configuración | Criterio |
|---|---|
| NODE_ENV / AI_MODE / demo | production / live / deshabilitado, conforme a guardas de Git; no autoriza consumo IA por sí solo |
| AUTH_MODE | Conservar modo real configurado en Git: local u OIDC; sin demo |
| PUBLIC_AUTH_ORIGIN / ALLOWED_ORIGINS | https://daniela.ruwastudio.co |
| APP_DATABASE_URL / PG_BOSS_DATABASE_URL | Referencias KV existentes, roles distintos; PG_BOSS_CREATE_SCHEMA=false |
| JWT_SECRET / SESSION_SECRET / APP_KEK | Conservar secretos existentes; no imprimirlos ni regenerar KEK |
| AUTH_ACCESS_HMAC_KEYS_JSON / AUTH_ACCESS_HMAC_ACTIVE_KEY_ID | Configurar según BASELINE-INSTALLATION.md; no dependen de activar correo; comprobar si ya existen antes de crear secretos |
| PLATFORM_DATABASE_URL / PLATFORM_JWT_SECRET | Solo consumidores de plataforma autorizados |
| MIGRATION_DATABASE_URL | Solo ejecución del migrador, no API |
| BLOB_STORAGE_PATH | /mnt/daniela-documents, montaje persistente real API/worker |
| OIDC, si está habilitado | Callback https://daniela.ruwastudio.co/api/v1/auth/oidc/callback |
| Correo automático de Daniela | Conservar proveedor y flags; enlaces de acceso al origen oficial si están habilitados |

Reusar cookies __Host-* con Secure, HttpOnly, Path=/ y SameSite de Git; revisar retorno/login y ausencia de un dominio antiguo. El runbook validado sitúa plataforma en 127.0.0.1:3002 compartiendo espacio de red con API; conservar su orden de reinicio. Configurar workers por ámbito institucional con OUTBOX_TENANT_ID y OUTBOX_EVENT_TYPES; un worker sin tenant no representa todas las instituciones. Para probes, seguir el perfil de Git: no asignar por comodidad la conexión SQL de plataforma a un worker que usa el pool institucional.

Probar conectividad PostgreSQL con TLS y permisos mínimos desde el runtime y acceso Files. No abrir PostgreSQL a todo Internet/Azure. Si la salida actual no permite una regla acotada y estable, registrar ese bloqueo y preparar la alternativa soportada de menor alcance con su costo; no crear una red nueva preventivamente.

## 4. Base de datos y datos iniciales

Seguir docs/runbooks/BASELINE-INSTALLATION.md y BASELINE-RECOVERY.md del tag. El contrato validado es PostgreSQL 18; el recurso Azure observado es PG16 y no está acreditado por ese cierre. Resolver versión de destino y soporte/costo Azure antes de migrar. No reutilizar volúmenes PG16 con imagen PG18 ni declarar equivalencia sin evidencia; no cambiar el producto para acomodarlo silenciosamente al recurso anterior.

Usar el runner y scripts/provision-runtime.cjs del SHA seleccionado con conexión de instalación/migración autorizada; preservar roles existentes compatibles y el mínimo privilegio. Preparar un punto de recuperación antes de cambios sobre datos existentes; en base realmente vacía, registrar ese estado. El gate app.mt_ai_plaintext_drop_enabled=true de la migración 0130 solo puede habilitarse para una base nueva comprobada vacía conforme al runbook; en una existente seguir IA03b3, nunca activarlo para saltar un error.

El runner bloquea ejecuciones concurrentes y transacciona por archivo. Un fallo puede dejar migraciones anteriores aplicadas: consultar el registro antes de reintentar. No alterar checksums de SQL ya aplicado ni ejecutar down automático por un fallo de imagen.

Bootstrap: scripts/bootstrap-platform-admin.cjs en el runtime de plataforma, institución desde la consola y configuración de su worker según Git, de forma idempotente. No copiar usuarios demo, secretos locales ni datasets históricos. Mantener el mecanismo de tenant para añadir instituciones dentro del mismo dominio. Comprobar aislamiento pertinente con los casos existentes; no construir otro sistema de onboarding como parte del despliegue.

## 5. Dominio y correo: una configuración inicial

La [tabla DNS](dns.csv) conserva MX, SPF, DKIM, DMARC y NS observados, y separa los registros web. Capturar zona y Email Settings de Dynadot antes del cambio. No desactivar Email Settings si el panel lo exige: detener solo el cambio web hasta conocer el procedimiento que conserve el buzón.

- www: CNAME a blue-meadow-04fea020f.5.azurestaticapps.net.
- Raíz: ANAME al mismo hostname; ningún CNAME convencional en raíz. Añadir TXT de verificación con owner/valor exactos del portal, sin reemplazar SPF.
- Asociar raíz y www en SWA, verificar HTTPS válido en ambos y después establecer www como dominio principal. Comprobar redirect sin bucles y conservación de ruta/query.
- daniela: CNAME al FQDN de daniela-pilot cuando se habilite ingress; TXT asuid.daniela del mismo recurso y certificado administrado. Los valores pendientes se obtienen del recurso, no se inventan.

Captura de correo: MX webhost.dynadot.com prioridad 0; SPF, DKIM y DMARC completos en CSV. Tras el cambio, comparar esos registros y probar contacto→cuenta externa y externa→contacto solo con mensajes/destinatarios autorizados. No se ha efectuado esa prueba. Si no se autoriza, registrar “correo no probado”, sin bloquear el despliegue técnico de una app.

Recuperación web inicial: restaurar únicamente los A de parking observados (185.53.179.149) o los valores capturados inmediatamente antes del corte; retirar solo registros web nuevos que entren en conflicto. Conservar correo y NS. Volver a parking no recupera una aplicación anterior ni garantiza HTTPS. Si se alteró accidentalmente el correo, restaurar también su preset y registros capturados, y comprobarlo.

## 6. Orden, aceptación y recuperación

Los paquetes son: **Git → Ruwa / Daniela en paralelo lógico → dominios → verificación**. No esperar a Daniela para publicar Ruwa. Las dependencias exactas están en tasks.jsonl; el índice legible muestra cada actividad y evidencia.

Aceptar cada componente cuando:
1. El run y artefacto corresponden al SHA seleccionado; build y comprobaciones pertinentes pasan.
2. El recurso ejecuta esa versión y tiene HTTPS válido cuando se habilita su dominio.
3. Ruwa carga páginas/assets y raíz redirige a www. Daniela carga frontend/API bajo el mismo origen, permite login y una operación representativa.
4. En el primer Daniela funcionan los procesos habilitados, un trabajo async y un archivo conserva su hash tras reiniciar. No sustituir una función por demo para aprobarla.
5. Se registran versión anterior/nueva, configuración modificada, resultados y procedimiento de recuperación.

Guardar revisión/digest/configuración anterior antes de cambiarla. API: volver a revisión compatible; worker: detener/drenar antes de cambiar versión, pues tráfico HTTP cero no detiene consumidores; Ruwa: republicar artefacto previo. Migraciones incompatibles necesitan forward-fix o recuperación de datos con impacto explícito. Sin versión anterior, detener/restringir el candidato y conservar datos/evidencia.

Antes de datos reales, confirmar cobertura y retención de backups DB y archivos, y que las versiones de secretos/KEK se conservan. No se inventan RPO/RTO ni se impone un simulacro integral como requisito para compilar o publicar la landing.

## 7. Costos y ejecución

No contar con el crédito de USD200: saldo y vencimiento siguen sin confirmar. Reusar servicios reduce cambios, no demuestra gratuidad. Como referencia histórica del diagnóstico, DB B1ms/32GiB se estimó en USD18.18/mes y Files en USD0.30/mes para 5GiB usados; **no son una cotización vigente ni el total**. ACA depende de procesos, recursos y horas activos; también hay operaciones, logs, tráfico y proveedores. Validar esa estimación al definir el runtime mínimo en G02/D04, antes de activar costo. SWA existente está en Free.

Se retira la reserva propuesta de USD120 y la estimación de USD85–105 de la versión anterior: correspondían a recursos adicionales que este plan ya no exige. Mantener límite de gasto de la suscripción y alertas existentes; una alerta no corta el consumo. Escalar después según uso real manteniendo los mismos dominios.

Esta revisión prepara documentación y skill: **no autoriza aprovisionar, desplegar, ejecutar SQL, modificar DNS ni enviar correo**. Una aprobación posterior puede cubrir todas las actividades elegidas; no pedir confirmación repetida dentro de ese alcance. Cada tarea registra resultado y evidencia suficiente, sin multiplicar expedientes. Ante timeout consultar estado antes de repetir; solo reintentar fallos transitorios conocidos.

Los siguientes evolutivos usan la skill: SHA → build → configuración que cambió → deploy del componente → smoke → recibo. Si código/configuración no cambiaron, no desplegar.

Fuentes técnicas ya consultadas: [revisiones ACA](https://learn.microsoft.com/en-us/azure/container-apps/revisions), [ápice SWA](https://learn.microsoft.com/en-us/azure/static-web-apps/apex-domain-external), [DNS Dynadot](https://www.dynadot.com/help/question/set-up-DNS). Inventario reutilizado del diagnóstico y Git; esta simplificación no ejecutó una nueva auditoría cloud.
