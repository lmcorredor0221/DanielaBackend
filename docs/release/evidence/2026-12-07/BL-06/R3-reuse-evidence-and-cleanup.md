> Archivo histórico del 7 de diciembre. El estado vigente de cierre está en docs/release/recovery/CLOSURE.md; sus pendientes históricos no se reabren.

# BL-06 R3 · Reutilización de evidencia y limpieza

> Rectificación del diagnóstico Git, 2026-12-07: la comparación anterior entre extremos de ramas divergentes se interpretó incorrectamente como eliminación remota. La comprobación desde merge-base muestra **cero eliminaciones** introducidas por los commits Azure en B/F/R. `pedagogy.js` cambió en el commit local 7c711b7, no en Azure. El conteo 232/262 y sus 30 fallos sigue siendo el declarado en el informe R2: requiere vincularse a su raw exacto; los directorios TEMP llamados R2/R3 pertenecen a otras corridas (196/261 y 207/261). C09-01 tiene un 400 observado; su causa de producto o fixture aún está por establecer. Plan que gobierna la continuación: `AgenteTT/docs/release/recovery-2026-12-07/RECOVERY-PLAN.md`.

Fecha: 2026-12-07 (America/Bogota)<br>
Rama observada: `codex/baseline-consolidacion`<br>
HEAD backend: `0de3700ed4c78fe5c8f8808a1370aea66cc119c1`<br>
HEAD frontend: `7c711b745a186520d7e35249d81a8f6bbe027b76`<br>
Alcance: explicar la repetición de pruebas, reusar recibos existentes, revisar estado de cambios, limpiar solo bases temporales sin referencias y registrar límites. No llamadas LIVE, correo real ni cambios en bases de aplicación.

## Causa del reproceso

El expediente de baseline dejó BL-06 y BL-07 como `PENDING`. BL-07 pedía ejecutar los 254 casos E2E enumerados aunque ya existían recibos por funcionalidad y consumidor en MT99, IA03b3, RC-03d y otros lotes. Se interpretó “no hay una ejecución agregada contra el candidato” como “hay que volver a ejecutar todos los casos”. Esa lectura fue demasiado amplia: no se reconcilió primero cada caso con su recibo, SHA, fixture y cambios posteriores. El nuevo intento fue detenido; no se completó una suite full ni debe contarse como validación. Rectificación de unidad: 254 casos no son 254 archivos/specs.

La suite API de BL-06 ya tenía una corrida de referencia en R2 (232/262 archivos PASS, 30 FAIL, cero omitidos/timeout y sin errores de conexión). Repetirla sin cambiar el código de producto no iba a resolver esas aserciones conocidas. La barrera de red/conexión que motivó BL-06 R2 ya estaba cubierta por sus pruebas focales y E2E aisladas.

## Evidencias reutilizadas y delta mínimo

| Evidencia | Resultado | Decisión |
| --- | --- | --- |
| BL-01/03 y recibos de 73 tareas MT | Hashes y trazabilidad conciliados; 63 hashes exactos | Reutilizar; no repetir análisis de miles de archivos |
| BL-04 `runner.test.cjs` | 4/4 PASS; guardas 7/7 PASS | Reutilizar |
| BL-05 builds limpios backend/frontend/Ruwa | PASS en los SHAs registrados | Reutilizar; los deltas de este lote son harness/evidencia, no producto |
| BL-06 R2 | API 232/262 PASS; 30 aserciones fallidas; red estable. Auth aislado 2/2 specs, backup/restore, migraciones, guards y pruebas focales PASS; un 404 funcional documentado | Reutilizar como resultado de referencia; no relanzar la suite completa |
| AC02/AC04 | 4/4 PASS contra entorno desechable | Reutilizar; evidencia ya ejecutada en esta ronda |
| Benchmark de analítica | Exit 0 con 100.000 filas sintéticas; summary RPC p95 ~3,48 s, series ~1,70 s, llamadas de 100 ~0,88 s | Reutilizar como medición, no repetir como test de producto |
| Clúster temporal WIN1252 detectado en el intento E2E | Fallos Unicode `22P05`; corrida detenida y no válida para evaluar el candidato | No contar; corregir preflight del harness y validar solamente esa propiedad |
| Preflight UTF8 y prueba focal AC08 | clúster reporta `UTF8`; guardas del harness 8/8 PASS; AC08 1/1 PASS | Evidencia nueva suficiente para el defecto de codificación |
| E2E `authoring-ui` C09-01 | Fallo reproducible al guardar: esperado 200, observado 400 | Registrar como incidencia funcional, no de infraestructura; no reintentar ni reparar dentro de una tarea de limpieza |

La corrección del harness en `scripts/exec/baseline-environment.cjs` fija `initdb --encoding=UTF8 --locale=C`, valida `server_encoding=UTF8` y corrige la ruta manual de limpieza para pasar el binario PostgreSQL esperado. Se validó `node --check`, las pruebas focales del harness 8/8 y AC08 1/1. No se repitió la suite completa.

## Bases PostgreSQL depuradas

Se revisó el catálogo de `127.0.0.1:5432` en solo lectura antes de eliminar: las candidatas eran propiedad de `usrventas`, no eran templates, tenían encoding UTF8, aceptaban conexiones y registraban cero sesiones. Se eliminaron sin `FORCE`, una por una y después de confirmar que cada una seguía sin sesiones:

- `plataforma_authoring_plan_test`
- `plataforma_test_authoring_root_20261122`
- `plataforma_test_codex_20261119`
- `plataforma_test_full_codex_20261119`
- `plataforma_test_ri_20261122_01`, `_02` y `_03`
- `response_test_1795128322597`, `response_test_1795128413358`, `response_test_1795128695500`, `response_test_1795128779225`, `response_test_1795129131414`, `response_test_1795131680837`, `response_test_1795131832804`, `response_test_1795131981491`, `response_test_1795132241757`, `response_test_1795132504712`, `response_test_1795132881054`, `response_test_1795133156081` y `response_test_1795133806737`.

Se conservaron `plataforma_pedagogica`, `plataforma_test_disposable` (referenciada por scripts/fixtures actuales) y las demás bases del clúster compartido. No se detuvo ni modificó el servicio compartido PID 8024/puerto 5432. El servicio local previsto en 5433 y la app en 3000 no estaban escuchando; se conservaron configuración y directorio de datos local. No se arrancó la app ni workers para evitar tareas externas.

El clúster temporal de esta investigación se eliminó tras comprobar su directorio y marcador de propiedad. Los artefactos `test-results` de la prueba C09-01 se conservaron como evidencia diagnóstica ignorada por Git; no son datos de aplicación ni afectan el arranque.

## Configuraciones encontradas

No se cambió ningún `.env` ni se imprimieron credenciales. El `.env.example` del archivo A (`AgenteTT`) apunta a `127.0.0.1:5432/agentett_dev` y `AI_MODE=live`, mientras el `.env` local de desarrollo tiene como destino PostgreSQL aislado en `127.0.0.1:5433/plataforma_pedagogica`. El `.env.example` de B usa `db:5432` y `AI_MODE=simulated`, coherente con Docker Compose, no con una ejecución directa del host. La plantilla A es inconsistente con el entorno local actual y no debe copiarse para arrancar la demo: hacerlo podría dirigirse al clúster compartido y habilitar llamadas LIVE. Se deja sin editar hasta confirmar si A se conserva como archivo histórico o se mantiene como plantilla operativa. No es una base activa adicional y no se eliminó.

## Integridad Git y decisión de baseline

Los worktrees no están limpios y no existe aún una etiqueta conjunta de baseline:

- Backend: 56 rutas versionadas/nuevas modificadas o pendientes, incluyendo harness de pruebas y evidencia. HEAD `0de3700`; rama `codex/baseline-consolidacion`.
- Frontend: una modificación local en `js/core/api.js` para preservar el flujo Magic Link. HEAD `7c711b7`.
- Ruwa: checkout limpio en el SHA previamente auditado.
- `origin/main` avanzó mientras la rama de consolidación divergía. Comparados desde el antecesor común, los tres commits remotos del backend modifican o añaden siete rutas de preparación Azure, sin eliminaciones; en frontend añaden workflow y documentación. Los archivos de baseline locales todavía no están integrados en main. Se deben combinar ambas historias conservando las correcciones locales y la preparación Azure.

El informe de auditoría externa confirma que la copia publicada es recuperable y que el paquete inicial coincide con la fuente de producto revisada. Sin embargo, con los deltas actuales sin commit, la divergencia remota, los 30 fallos API conocidos y el caso C09-01 (400), todavía no es correcto declarar una baseline final “limpia y verde”, crear un tag final o afirmar igualdad local/remota.

## Siguiente cierre sin reproceso

1. Mantener todos los recibos históricos. Para cada delta, registrar ruta, SHA probado, entrada/configuración y recibo aplicable; marcar `REUSE`, `FOCAL_REQUIRED` o `NEW_REQUIREMENT`.
2. Reconciliar los commits remotos Azure contra la rama de consolidación archivo por archivo; no reejecutar pruebas por diferencias solo documentales.
3. Separar y revisar los cambios locales del harness, `js/core/api.js` y archivos P13 no relacionados antes de cualquier commit. No agregar artefactos ajenos.
4. Corregir C09-01 en un lote funcional separado o declararlo explícitamente como limitación aceptada; ejecutar solo su caso y consumidores directos.
5. Crear el manifiesto/tag únicamente cuando los árboles estén limpios, los cambios aprobados estén comprometidos y la política de aceptación de los fallos API conocidos esté resuelta. Repetir solo gates sin recibo transferible o afectados por cambios nuevos.

No se hicieron llamadas a proveedores de IA, envíos de correo, publicaciones, migraciones en bases persistentes ni cambios a datos académicos.
