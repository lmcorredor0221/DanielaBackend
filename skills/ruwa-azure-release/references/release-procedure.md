# Procedimiento corto desde Git

## 1. Seleccionar código

Identificar remoto, resolver ref solicitada a SHA y preparar checkout limpio. No publicar archivos sin commit. No fusionar ramas de consolidación automáticamente: si el usuario pide lo que está en main, main resuelto a SHA es el candidato. Pendientes históricos de otra rama se mencionan solo si afectan a esa versión.

Para primer Daniela: par backend/frontend del gitlink, salvo selección explícita. Para evolutivos: comparar con último recibo; conservar componentes no solicitados. Un registro simple con SHAs y run ID basta para empezar; no exigir tags conjuntos, nuevo repositorio de infraestructura o certificación global.

## 2. Preparar con lo existente

Reusar comandos y lockfiles del repositorio seleccionado. Ruwa ensambla la allowlist del workflow, no el árbol completo. Daniela usa Dockerfile y build web existentes. Revisar la imagen final tras npm prune si falla el arranque o cambian dependencias; no iniciar un refactor general preventivo.

Reusar pruebas aprobadas del mismo código/contrato; correr build y validaciones focales del delta. Primer arranque necesita comprobar que el artefacto funciona con las dependencias reales de destino. No relanzar todo el expediente BL por defecto. Un fallo relevante demostrado se corrige en Git y se despliega el SHA corregido.

## 3. Comprobar configuración necesaria

Leer docs/runbooks/BASELINE-INSTALLATION.md y BASELINE-RECOVERY.md de la baseline, además de docs/azure-configuration.md, docs/azure-data-services.md y templates ops/azure pertinentes. El contrato actual de Git prevalece sobre observaciones antiguas. Comparar el destino y registrar únicamente diferencias necesarias. No volcar valores de secretos; proyectar nombres, refs y estado.

Reusar APP_DATABASE_URL/PG_BOSS_DATABASE_URL con roles distintos; JWT_SECRET, SESSION_SECRET y APP_KEK existentes; PG_BOSS_CREATE_SCHEMA=false. Credenciales plataforma y migrador no se entregan a la API institucional. Mantener HOST/PORT, PUBLIC_AUTH_ORIGIN, BLOB_STORAGE_PATH y perfiles de procesos coherentes con código.

La baseline aprobada usa PG18 y verificó instalación/reinicio/recuperación; Azure observado tiene PG16. Resolver ese delta de versión antes de migrar, sin reabrir la validación de baseline ni asumir compatibilidad PG16. Usar runner y provision-runtime.cjs del tag con rol de instalación; no forzar superusuario ni cambiar checksums aplicados. El gate de migración 0130 solo se habilita como indica el runbook, en base nueva comprobada vacía o tras el procedimiento para datos existentes. El runner transacciona por archivo, no todo el conjunto. Un rollback de imagen no revierte SQL.

Conservar APP_KEK y secretos ya preparados; completar AUTH_ACCESS_HMAC_KEYS_JSON/AUTH_ACCESS_HMAC_ACTIVE_KEY_ID si faltan. Bootstrap de administrador mediante script de Git en plataforma y creación de institución desde la consola. Worker por ámbito con OUTBOX_TENANT_ID/OUTBOX_EVENT_TYPES; no suponer consumo multitenant sin configuración.

Comprobar conexión PostgreSQL y Files desde el runtime. Si no existe una ruta segura configurada, registrar el bloqueo concreto y resolver la alternativa mínima soportada, con costo conocido. No abrir la DB a todo Azure/Internet ni crear una red nueva sin justificarla.

## 4. Publicar

Ruwa: workflow actual, artifact preparado, gate activado solo dentro de autorización vigente, token del recurso correcto. Daniela: ajustar el workflow actual para runtime activo antes del primer uso; mantener la validación inactiva como modo de preparación. Soportar SHA exacto, referencias/env/mounts/procesos y actualización de la unidad seleccionada. No desactivar todas las assertions para hacerlo pasar.

Evitar doble compilación cuando el workflow se adapte: probar el artefacto final que se publica y usar digest inmutable. Conservar serialización de releases Daniela en backend. Un release frontend lo puede orquestar el agente sin instalar automatismos entre repositorios; el token de frontend no se presume válido para escribir backend.

Antes de actualizar guardar revisión/digest/configuración anterior. Registrar run ID concreto y esperar resultado; si hay timeout, consultar Azure antes de reintentar. No indicar éxito porque el workflow terminó si su job deploy fue omitido.

## 5. Verificar y recuperar

Ruwa: páginas y assets; HTTPS y redirect si dominios ya están conectados.
Frontend: carga, login y llamadas API bajo el mismo origen.
Backend: readiness, login, una operación representativa y controles afectados por el cambio.
Primer runtime: comprobar también consola, trabajo async y archivo que sobreviva al reinicio. Tests sintéticos no acreditan envío real ni llamadas IA; conservar el alcance de pruebas autorizado.

Rollback API: revisión/digest/configuración previa si compatible con DB. Worker: detener admisión/drenar antes de sustituir; traffic0 no detiene consumidores. Ruwa: republicar artifact previo. Sin versión previa, detener/restringir candidato fallido y conservar datos/evidencia; no llamar rollback funcional a volver a parking.

No tocar DNS en un release ordinario. En el primer corte, restaurar solo registros web si falla y conservar MX/SPF/DKIM/DMARC/NS. No desactivar Email Settings de Dynadot.

Recibo mínimo: repo/SHA, frontend efectivo si aplica, ambiente/recurso, artifact/digest, ejecución, revisión previa/nueva y resultado de smoke. Añadir migraciones y refs de secretos solo si hubo cambios. El formato assets/release.example.json sirve para registro estructurado; baselineEvidence significa evidencia de fuente Git y validaciones pertinentes, no otra campaña obligatoria.

## Optimización

Leer diff y configuración del componente, no todos los repos. Cache por lockfiles, no por secretos/datos. Si no hay cambio relevante: no-op. Si falta un dato, consultar su fuente una vez. Reintentar como máximo dos veces solo errores transitorios; no repetir build, despliegue o migración a ciegas.

Documentación oficial solo cuando cambie el contrato de una operación: [revisiones ACA](https://learn.microsoft.com/en-us/azure/container-apps/revisions) y [workflows GitHub](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow). Estos enlaces no sustituyen la configuración versionada del proyecto.
