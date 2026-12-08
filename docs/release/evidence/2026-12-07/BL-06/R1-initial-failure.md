# BL-06 · R1 · Diagnóstico de la primera corrida

Fecha: 2026-12-07 (America/Bogota)  
Commit del candidato probado: `f2385cda6fd42eca5b42bbcf899999cc4657a8ac`  
Rama: `codex/baseline-consolidacion`

## Alcance y seguridad

Se ejecutó `node scripts/exec/run.cjs test --json --no-skip` con el wrapper BL-04 sobre PostgreSQL 18.3 efímero, loopback y una base denominada `plataforma_test_disposable`. El wrapper confirmó su cierre y eliminó su directorio temporal. El entorno forzó IA simulada, vació claves de proveedores y SMTP, y no heredó credenciales del shell. No hubo llamadas LIVE, correo real, escritura en base persistente ni cambios remotos.

Se ejecutaron además `node --test ci/verify-artifact.test.cjs` y `node scripts/benchmark-platform-analytics.mjs` en el mismo clúster desechable.

## Resultado antes de corregir

| Comprobación | Resultado |
| --- | ---: |
| Archivos de prueba del runner | 261 |
| Archivos aprobados | 128 |
| Archivos fallidos | 133 |
| Archivos omitidos / timeout | 0 / 0 |
| Casos TAP observados | 438: 398 aprobados, 40 fallidos, 0 skip/todo |
| Archivos sin contadores TAP reconocibles | 122 |
| Verificación de artefactos | 4/4 aprobados |
| Benchmark sintético de analítica | exit 0 |

Los contadores TAP son un complemento: el runner determina el resultado por archivo y el exit code real, no por esos contadores agregados.

## Causa identificada antes del parche

La guarda `scripts/exec/baseline-egress-guard.cjs` permite Node, pero rechaza procesos locales requeridos por los tests:

- 104 archivos fallaron cuando `tsx` intentó iniciar el binario `esbuild.exe` instalado en `node_modules/@esbuild/win32-x64/esbuild.exe`.
- El worker documental `document-extractor.worker.js` y la pareja `pg_dump.exe` / `pg_restore.exe` también quedaron bloqueados por la misma política de subprocesos.

La guarda además aceptaba un ejecutable solo por coincidir su basename con `node.exe`, lo que era más amplio de lo necesario. El lote correctivo debe permitir únicamente rutas canónicas dentro del checkout para Node, esbuild y workers conocidos; las herramientas PostgreSQL deben exigir ejecutable exacto, destino loopback, puerto distinto de 5432, base desechable y archivo de backup bajo la carpeta temporal propia del test. La ejecución de shell permanece bloqueada.

La prueba `demo-guard.test.js` falló por ausencia de `APP_DATABASE_URL` en el entorno aislado; la corrección segura es pasar la misma URL desechable ya validada como `APP_DATABASE_URL`.

## Fallos independientes aún abiertos

Tras apartar 106 fallos de subprocesos y el fallo de configuración anterior, 26 archivos reportaron fallos de aserción o fixture no explicados por la guarda. Incluyen referencias FK de fixtures, autenticación de roles de pruebas, contratos de autorización, esquema/migración y expectativas funcionales. Permanecen abiertos y deben reproducirse individualmente después de reparar la guarda; no se relajan aserciones ni se marcan como aprobados por esta evidencia.

Los logs completos permanecen solo en `%TEMP%` bajo el directorio de la ejecución. No se copiaron a Git para evitar incluir rutas locales, salida extensa o datos accidentales.

## Decisión de BL-06

R1 registra una **corrida fallida de diagnóstico**, no un PASS. El cambio de la guarda y el entorno se implementará como parche mínimo, acompañado de pruebas que demuestren que procesos arbitrarios y shell siguen bloqueados. Después se repetirán los archivos afectados y la suite completa en un clúster nuevo; los 26 fallos independientes seguirán bloqueando el cierre del lote hasta ser resueltos o justificados con evidencia verificable.
