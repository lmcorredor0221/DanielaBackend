# BL-06 R4 · Regresión dirigida del candidato

**Fecha:** 2026-12-07 (America/Bogota)
**Base de trabajo probada:** backend `8d3ca9925b01617f6c1ffa87c51ac1a482ce4922`; frontend `b7852360ff60311c13a9406b62e3d46e54816587`.
**Alcance:** repetir solo archivos con cambios en fixtures/harness o fallos históricos relevantes; no ejecutar el paquete completo de 219 archivos.
**Seguridad:** PostgreSQL efímero loopback, proveedores IA simulados, claves externas vacías y correo interceptado localmente. No hubo llamadas LIVE ni correos reales.

## Resultados

| Verificación | Resultado | Evidencia |
|---|---:|---|
| Backend TypeScript (`run.cjs build --force`) | PASS · 6/6 paquetes | `RCE-tests/BUILD-B-DELTA.log` |
| Bundle web del backend (`npm run build:web`) | PASS · 48 minificados, 13 copiados, 7 excluidos | `RCE-tests/BUILD-WEB-DELTA.log` |
| Frontend Daniela (`npm run build`) | PASS · 62 archivos estáticos | `RCE-tests/BUILD-F-DELTA.log` |
| Focal API 1 | 13/14 en la primera corrida; tras corregir el preload del subproceso, el caso restante también pasa | `RCE-tests/FOCAL-API-01.log` |
| Repetición focal del límite de DB | PASS · 2/2 aserciones con el preload heredado | `RCE-tests/DB-BOUNDARY.log` |
| Focal API 2 | PASS · 2/2 archivos: aprobación y recuperación documental | `RCE-tests/FOCAL-API-02.log` |
| Focal API 3 | PASS · 11/11 archivos históricamente fallidos | `RCE-tests/FOCAL-API-03.log` |
| Focal API 4 | PASS · 6/6 archivos: migración académica, analítica, insights, LTI, perfil de publicación y exportación SIS | `RCE-tests/FOCAL-API-04.log` |
| `apps/api/test.js` | PASS · 1/1, ejecutado con runner aislado y PostgreSQL temporal | `RCE-tests/API-ENTRYPOINT.log` |
| Guardas del entorno desechable | PASS · 9/9 pruebas de `baseline-environment.test.cjs` con el preload de egreso activo | `RCE-tests/BASELINE-ENVIRONMENT.log` |
| Corrección de portabilidad PostgreSQL | PASS · 10/10 guardas, incluidos nombres de binarios Windows/Linux; `apps/api/test.js` vuelve a pasar 1/1 en el clúster local | `RCE-tests/BASELINE-ENVIRONMENT-PG-BINARY.log`, `RCE-tests/API-ENTRYPOINT-POST-PG-BINARY-FIX.log` |
| E2E autoría | 8/9 pasaron inicialmente; P13-06 falló por una carrera de carga tras recarga. Tras esperar a que el contexto académico terminara de cargar, P13-06 pasó 1/1. Resultado efectivo dirigido: 9/9 | `RCE-tests/E2E-AUTHORING-DELTA.log`, `RCE-tests/E2E-P13-06-RECHECK.log` |
| E2E acceso piloto | PASS · 3/3: Magic Link, OTP por correo con captura loopback y alternativa por error | `RCE-tests/E2E-PILOT-ACCESS-DELTA.log` |
| E2E autorización institucional | PASS · 1/1 AP-05-03, estado local y refresh | `RCE-tests/E2E-TENANT-AUTH-DELTA.log` |
| E2E estudiante | PASS reutilizado · AC0 en `E2E-CORE.log`; el cliente y el spec de estudiante no cambiaron en este candidato | `RCE-tests/E2E-CORE.log` |

Los cuatro lotes API cubren 33 archivos focales distintos; además pasan la entrada `apps/api/test.js` (evidencia: `RCE-tests/API-ENTRYPOINT.log`) y las nueve pruebas de las guardas del entorno (`RCE-tests/BASELINE-ENVIRONMENT.log`). Los 19 archivos que aparecían fallidos en el recibo histórico se repitieron dentro de estos lotes y pasaron (`RCE-tests/HISTORICAL-FAILURES-FIXED.log`). Los demás casos del catálogo con recibo transferible se conservan como evidencia previa; no se relanzaron por falta de delta.

## Causas confirmadas y resolución

1. `scripts/test-database-boundary.test.cjs`: el proceso de prueba explícitamente omitía `NODE_OPTIONS`; la guarda de egreso bloqueó Node antes de comprobar el pool. Se añadió al fixture el preload de la guarda del padre. La repetición aislada pasó 2/2; no se debilitó la política de subprocesos.
2. `e2e/authoring-ui.spec.js` P13-06: tras `page.reload`, el spec sembraba la materia antes de que se cargaran secciones/preguntas; el guard de propiedad de contexto descartaba una semilla vieja. Se añadió una espera por `authoringQuestionsLoaded` y la sección prevista. Repetición P13-06: 1/1 PASS. No se cambió código de producto.
3. Fallos históricos en autenticación/tutor, reanudación de autoría, revisión/aprobación y jobs: sus archivos focales pasan ahora en el candidato; los recibos iniciales se conservan y se enlazan a estas ejecuciones.

## Corrida completa no repetida

Se inició `run-disposable-tests.cjs --json --no-skip` sin objetivos y se detuvo al advertir que el runner recorre secuencialmente **219 archivos API**. No se usa como prueba PASS/FAIL ni se afirma que la suite completa actual haya pasado. Esta decisión aplica la instrucción de reutilizar evidencia y probar solo el delta. La corrida interrumpida dejó dos raíces temporales con marcador BL-04; se verificaron los marcadores, PID ausente y puertos cerrados, y el cleanup propio del harness informó `stopped:true, removed:true` para ambas. No se modificó la base POC ni el servicio compartido de puerto 5432.

## Estado del lote

**BL-06:** validación focal del delta PASS. La suite íntegra se reutiliza solo si el índice de trazabilidad demuestra mismo árbol/cobertura; de lo contrario, queda pendiente clasificar esos casos antes del cierre.
**BL-07:** E2E dirigido PASS; no se declara corrida completa de todos los 254 casos.

### CI del candidato consolidado

La primera ejecución completa en GitHub (`47991484691`) se detuvo antes de los tests: el runner Linux buscaba herramientas PostgreSQL con sufijo `.exe`. La corrección multiplataforma pasó su lote focal local y la ejecución `47992334116` confirmó que la suite ya encontraba PostgreSQL 18, pero volvió a detenerse antes de ejecutar tests porque PostgreSQL intentó crear el socket en `/var/run/postgresql`, fuera del runner aislado. Ninguna ejecución alcanzó a ejecutar casos API o E2E ni a construir/publicar un artefacto.

Corrección actual: el clúster temporal configura `unix_socket_directories = ''`, además de escuchar solo en loopback y en un puerto dinámico que no sea 5432. El test focal de configuración y nombres de binarios pasó 2/2 bajo la guarda de red local. Esta corrección solo afecta el arnés de PostgreSQL desechable. El cierre de BL-06/07 queda pendiente hasta que una corrida de CI del commit actualizado ejecute y concluya las suites completas.

### Tercera ejecución y correcciones de empaquetado

La ejecución `47993253769` (commit `dd139740598d36796f248059fb20915a4496e2df`) ya completó compilación y creó el clúster aislado. En API/domain ejecutó 262 archivos: 260 PASS, 2 FAIL, cero skips y cero timeouts. E2E y Docker no se ejecutaron porque la suite API no pasó.

Los dos fallos eran dependencias del corte publicado: (1) el CLI `activate-academic-offerings.mjs` leía `docs/plans/.../MT-tasks.jsonl`, excluido intencionalmente del repositorio distribuible; (2) la prueba de restauración llamaba `pg_dump` por nombre, bloqueado correctamente por la guarda, que solo admite binarios verificados. Se sustituyó el primer acoplamiento por `docs/release/origin/ACADEMIC-OFFERING-CUTOVER-GATES.json`, snapshot compacto derivado de los índices aprobados, con SHA-256 fijado en el código y sin publicar el plan privado. El test de restauración ahora resuelve `pg_dump`/`pg_restore` en `BASELINE_PG_BIN`.

La repetición focal de ambos consumidores pasó: `academic-offering-cutover.test.ts` y `platform-full-database-recovery.test.js`, 2/2 archivos, sobre PostgreSQL temporal; restauró el esquema de control y verificó grants/identidad/ledger sin tocar el servicio existente. No hubo llamadas IA LIVE, correos reales ni escrituras remotas durante la prueba. El candidato actualizado aún requiere una corrida completa CI para cerrar BL-06/07 y comprobar el artefacto.
El escaneo Gitleaks 8.30.1 del rango candidato `origin/main..HEAD` encontró 0 hallazgos en backend, frontend y Ruwa; la salida se ejecutó con redacción total. El escaneo amplio de refs locales no se usa como criterio del release porque incorpora ramas locales fuera del candidato y coincidencias históricas ya presentes en `main`. La corrida completa queda reservada para una única ejecución CI del candidato final.

## Hallazgo de la primera corrida CI del backend

La ejecución `47991484691` compiló el backend, generó los recursos web y pasó el escaneo de secretos; se detuvo antes de iniciar pruebas API porque `baseline-environment.cjs` asumía nombres Windows (`initdb.exe`, `pg_ctl.exe`, `postgres.exe`) aunque CI corre en Ubuntu. No es un fallo de producto ni de la suite API. Se corrigió la selección del ejecutable por `process.platform`; la prueba de nombres Windows/Linux pasó 10/10 y la entrada aislada pasó 1/1 con el PostgreSQL 18 local. La repetición completa de CI queda pendiente tras publicar esta corrección. E2E y validación Docker no llegaron a ejecutarse en la corrida fallida y no se cuentan como evidencia.

La baseline global sigue abierta por CI/controles remotos, ensayo de clonación y restauración, versionado de la combinación B/F/R y cierre del expediente. No se crearon tags ni se publicó nada en esta ejecución.
