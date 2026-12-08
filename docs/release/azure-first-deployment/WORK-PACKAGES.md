# Actividades del primer despliegue

20 actividades de despliegue en seis paquetes; siguen sin ejecutar. Son distintas de los 22 lotes de baseline ya cerrados. Seleccionar la rama Ruwa o Daniela según el alcance; no ejecutar todo en cada release. Las mutaciones externas siguen pendientes de autorización. Git es la fuente; el helper comprueba la estructura del plan, no acredita ejecución.

Fuente ejecutable: [tasks.jsonl](tasks.jsonl). Cada registro incluye prerrequisitos, dependencias, acción, aceptación, evidencia, recuperación, efectos y tiempo máximo. Después del primer despliegue se usa la skill, sin repetir este bootstrap.

## P01 — Git y destino (2 actividades)

### G01. Fijar la versión de Git

**Depende de:** sin dependencia de otra tarea.

Usar baseline-2026.12.08 y SHAs de sourceSelection para el primer despliegue, salvo nueva selección explícita. Resolver etiqueta anotada a commit y comprobar gitlink mockup. Reutilizar BASELINE-CURRENT.json/CLOSURE.md y las pruebas aprobadas; crear checkout limpio del candidato sin tocar la copia canónica ni usar el HEAD antiguo de esta rama operativa.

**Aceptación:** SHAs coinciden con la referencia elegida; gitlink frontend correcto; baseline cerrada reconocida sin nuevas suites generales.

**Evidencia:** `evidence/G01/source-lock.json`. **Recuperación:** No modifica destino ni cambios locales ajenos.

### G02. Confirmar el destino existente

**Depende de:** G01.

Consultar recurso, permisos y configuración relevantes del componente. Comparar con Git y environment.prod.json; registrar únicamente faltantes, costo recurrente estimado sin crédito y saldo/vigencia desconocidos. No iniciar DB para inventariar.

**Aceptación:** Destino y diferencias necesarios conocidos; no se prescribe infraestructura adicional sin bloqueo demostrado.

**Evidencia:** `evidence/G02/destination-delta.json`. **Recuperación:** Solo lectura.

## P02 — Ruwa independiente (3 actividades)

### R01. Preparar el artefacto Ruwa

**Depende de:** G01.

Usar la allowlist site/ de azure-ruwa.yml del SHA elegido, verificar páginas/assets y generar hash. Si es necesario incluir configuración de rutas ya versionada, ajustar la allowlist en Git y registrar el nuevo SHA.

**Aceptación:** Artifact sin archivos privados; páginas y assets requeridos presentes; fuente exacta documentada.

**Evidencia:** `evidence/R01/ruwa-artifact.json`. **Recuperación:** Descartar solo el artefacto local propio.

### R02. Habilitar el publicador SWA

**Depende de:** G02.

Comprobar environment GitHub, gate y token del SWA ruwa-landing-free; configurar solo lo que falte dentro del alcance aprobado sin mostrar el token.

**Aceptación:** El workflow existente tiene acceso exclusivamente al destino elegido.

**Evidencia:** `evidence/R02/swa-publisher.json`. **Recuperación:** Restituir gate/permisos previos si se modificaron.

### R03. Publicar Ruwa y comprobar su hostname

**Depende de:** R01, R02.

Conservar artifact previo si existe; ejecutar azure-ruwa.yml sobre el SHA fijado. Esperar run concreto y comprobar páginas/assets del hostname SWA.

**Aceptación:** Deploy no omitido; run y hash identificados; smoke del hostname PASS.

**Evidencia:** `evidence/R03/ruwa-deploy.json`. **Recuperación:** Republicar artifact anterior; si es primer uso restringir candidato fallido y conservar evidencia.

## P03 — Daniela: preparar y activar lo existente (7 actividades)

### D01. Ajustar el publicador existente de Daniela

**Depende de:** G01, G02.

Adaptar azure-daniela.yml solo para selección SHA exacta, runtime activo y publicación del artefacto probado sin doble build. Mantener OIDC/destino y modo de preparación; serializar releases. Versionar el cambio y actualizar source-lock antes de compilar.

**Aceptación:** Workflow revisable en Git; no se eliminan guardas globalmente ni se publica otro commit.

**Evidencia:** `evidence/D01/publisher-change.json`. **Recuperación:** Revertir únicamente el cambio propio mediante commit si resulta necesario.

### D02. Construir la imagen seleccionada

**Depende de:** D01.

Usar Dockerfile/scripts/lockfiles de Git y frontend efectivo. Ejecutar build y validaciones pertinentes; comprobar arranque de imagen final con configuración de prueba cuando corresponda. Guardar digest/hash y productor.

**Aceptación:** API/frontend corresponden a SHAs seleccionados; imagen final usable; fallos pertinentes resueltos en Git.

**Evidencia:** `evidence/D02/daniela-artifact.json`. **Recuperación:** Conservar último artifact válido; no alterar producción.

### D03. Resolver conectividad de datos

**Depende de:** G02.

Comprobar primero diferencia PostgreSQL16 existente frente a contrato validado PostgreSQL18. Resolver destino soportado/costo sin modificar producto ni reutilizar volúmenes incompatibles. Solo dentro del alcance aprobado activar configuración de datos y verificar ruta TLS acotada y Files desde runtime; no abrir DB a todo Azure/Internet.

**Aceptación:** Versión de destino alineada con contrato Git o nueva compatibilidad explícitamente acreditada; PostgreSQL/Files accesibles con seguridad y costo documentado.

**Evidencia:** `evidence/D03/data-connectivity.json`. **Recuperación:** Restaurar reglas modificadas sin borrar DB/share; conservar estado y costo resultante.

### D04. Preparar la configuración de runtime

**Depende de:** G02, D01.

Mapear entrypoints Git a unidades existentes con contrato loopback de plataforma, roles/identidades efectivos, refs KV y montaje /mnt/daniela-documents. Preservar proveedor correo y origen oficial. Definir CPU/memoria/réplicas según procesos necesarios y estimar costo; registrar faltantes concretos sin crear recursos por defecto. Aplicar BASELINE-INSTALLATION.md: plataforma loopback 127.0.0.1:3002 y orden de reinicio, worker por tenant/eventos; completar referencias HMAC de acceso si faltan sin activar correo.

**Aceptación:** Configuración revisable completa, sin valores secretos; funciones habilitadas tienen proceso; no se relaja aislamiento para encajar topología.

**Evidencia:** `evidence/D04/runtime-config.json`. **Recuperación:** No aplicar configuración hasta contar con destino y alcance aprobados.

### D05. Aplicar migraciones del candidato

**Depende de:** D02, D03.

Con versión de destino resuelta, seguir BASELINE-INSTALLATION.md del candidato: comprobar estado vacío o recuperable y ejecutar migrador/provision-runtime.cjs con rol de instalación. Gate 0130 solo según procedimiento para base nueva vacía o IA03b3 en base existente. Registrar ledger/checksums/permisos; no reabrir las pruebas PG18 aprobadas.

**Aceptación:** Migraciones requeridas aplicadas; runtime sin privilegios globales; compatibilidad/estado parcial documentados.

**Evidencia:** `evidence/D05/migrations.json`. **Recuperación:** No ejecutar down automático; reconciliar ledger y usar forward-fix o recuperación explícita si hace falta.

### D06. Crear datos iniciales requeridos

**Depende de:** D05, D04.

Seguir bootstrap idempotente de Git: scripts/bootstrap-platform-admin.cjs en plataforma, institución desde consola y tenant/eventos de su worker. Usar valores autorizados; no copiar demo ni datasets históricos. Registrar IDs necesarios, nunca secretos.

**Aceptación:** Primer acceso viable; IDs/configuración mínimos registrados; repetir no duplica entidades.

**Evidencia:** `evidence/D06/bootstrap.json`. **Recuperación:** Revertir solo datos de prueba identificables si es seguro; no borrar institución ni datos reales a ciegas.

### D07. Activar la versión de Daniela

**Depende de:** D02, D03, D04, D06.

Comprobar autorización, costo, pull GHCR y permisos CI acotados; guardar configuración/revisión previa. Aplicar configuración mínima y publicar digest probado en unidades resueltas, con ingress HTTPS API y workers habilitados. Esperar run y readiness.

**Aceptación:** Imagen/configuración esperadas ejecutan; procesos requeridos sanos; no faltan funciones para lograr readiness.

**Evidencia:** `evidence/D07/daniela-deploy.json`. **Recuperación:** Volver a revisión/configuración compatible; drenar workers antes de sustituirlos. Sin anterior, restringir candidato conservando datos.

## P04 — Dominios, una sola vez (4 actividades)

### W01. Capturar DNS y configuración de correo

**Depende de:** sin dependencia de otra tarea.

Consultar zona vigente y Email Settings de Dynadot. Guardar registros web, NS, MX, SPF, DKIM y DMARC completos. Identificar cómo preservar/restaurar preset sin desactivarlo.

**Aceptación:** Snapshot real previo al corte; cualquier requisito de desactivar correo bloquea solo el cambio DNS.

**Evidencia:** `evidence/W01/dns-before.json`. **Recuperación:** Solo lectura.

### W02. Asociar raíz y www con HTTPS

**Depende de:** R03, W01.

Obtener TXT exacto del portal SWA; añadir ANAME raíz y CNAME www usando dns.csv; preservar todos los registros de correo. Asociar ambos dominios y esperar certificados válidos.

**Aceptación:** HTTPS válido para raíz y www; correo/NS idénticos al snapshot; sin CNAME convencional en raíz.

**Evidencia:** `evidence/W02/landing-domains.json`. **Recuperación:** Restituir solo registros web previos y enlaces de dominio modificados.

### W03. Activar redirección a www

**Depende de:** W02.

Establecer www.ruwastudio.co como dominio principal en SWA después de verificar TLS; comprobar redirección HTTPS de raíz con ruta/query.

**Aceptación:** Raíz redirige a www sin bucles; página de destino correcta.

**Evidencia:** `evidence/W03/landing-redirect.json`. **Recuperación:** Restaurar selección previa de dominio principal.

### W04. Asociar dominio oficial de Daniela

**Depende de:** D07, W01.

Obtener FQDN y asuid del recurso real daniela-pilot, añadir CNAME/TXT y certificado administrado. Comprobar frontend/API por https://daniela.ruwastudio.co.

**Aceptación:** TLS válido y mismo origen; proveedor DNS y correo intactos.

**Evidencia:** `evidence/W04/daniela-domain.json`. **Recuperación:** Restaurar únicamente registros web capturados; mantener app/datos para diagnóstico.

## P05 — Comprobaciones pertinentes (3 actividades)

### W05. Comprobar continuidad del buzón

**Depende de:** W01.

Después de los cambios DNS efectivamente realizados, comparar NS/MX/SPF/DKIM/DMARC con snapshot. Si hay autorización de mensajes/destinatarios, probar envío y recepción externa de contacto@ruwastudio.co; de lo contrario registrar NOT_RUN para envío real.

**Aceptación:** Registros conservados; entrega real PASS o NOT_RUN explícito. No se modifica correo automático Daniela.

**Evidencia:** `evidence/W05/mail-continuity.json`. **Recuperación:** Ante alteración accidental restaurar preset/registros originales; no sustituir buzón por forwarding.

### V01. Validar acceso y operación Daniela

**Depende de:** W04.

Ejecutar smoke del SHA desplegado: carga frontend/API, login/logout/cookies, callback si OIDC habilitado, una operación representativa y consola/aislamiento pertinentes. Si enlaces por correo están activos, comprobar origen sin cambiar proveedor.

**Aceptación:** Funciones probadas funcionan bajo dominio permanente; fallos y comprobaciones no ejecutadas diferenciados.

**Evidencia:** `evidence/V01/daniela-smoke.json`. **Recuperación:** Revertir versión compatible si falla aceptación; no ocultar la función ni activar demo.

### V02. Validar trabajo y archivo persistente

**Depende de:** D07.

Con datos sintéticos autorizados ejecutar trabajo async pertinente y comprobar resultado. Crear archivo mediante flujo existente, guardar hash y verificarlo tras reiniciar las unidades que lo usan; revisar cobertura de backup DB/Files y conservación KEK antes de datos reales.

**Aceptación:** Job finaliza; archivo mantiene hash tras reinicio; respaldos y limitaciones documentados. IA/correo reales solo si aprobados.

**Evidencia:** `evidence/V02/job-file-smoke.json`. **Recuperación:** Limpiar únicamente datos sintéticos identificados; recuperar configuración/revisión compatible si falla.

## P06 — Registro del resultado (1 actividad)

### V03. Registrar resultado del componente

**Depende de:** G01.

Cerrar cuando termina o falla la ejecución seleccionada: guardar SHAs, destino, digest/hash, run, antes/después y smoke. Marcar VERIFIED solo con aceptación del componente; PARTIAL/FAILED en resumen si faltan condiciones. Conservar rollback conocido y costo estimado; no esperar a otros repos no seleccionados.

**Aceptación:** Resultado trazable por repositorio; ningún gate no ejecutado se declara PASS; evolución siguiente usa recibo y diff.

**Evidencia:** `evidence/V03/release-summary.json`. **Recuperación:** Conservar también evidencia fallida y estado remoto reconciliado.

## Reanudación y cierre

Resolver dependencias de la rama seleccionada; conservar el resultado si inputs y postcondición siguen vigentes. W05 se ejecuta después de los cambios DNS realizados y requiere aprobación de mensajes solo para el envío real. V03 cierra el componente ejecutado, también cuando quedó bloqueado: no declara éxito por tener archivos generados. Un único recibo puede enlazar evidencias de varias actividades.

No se exige cerrar BL06–BL11, crear nuevas apps o certificar ramas ajenas. Una corrección necesaria se versiona en Git y actualiza el SHA efectivo antes del build.
