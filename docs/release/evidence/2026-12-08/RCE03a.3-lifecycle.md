# RCE03a.3 — Ciclo de vida, procesos propios y errores de cleanup

**Implementación local:** completada.  
**Siguiente lote:** RCE03c — preflight y contrato de fixtures.  
**Paridad Windows/Ubuntu:** parcial: Windows ejecutó pruebas; Ubuntu/WSL solo validó sintaxis porque no tiene PostgreSQL 18.

## Causa raíz

El cleanup del clúster se ejecutaba en `finally` sin preservar por separado la falla de la operación y la del cleanup. En el harness, un error cerrando un servidor podía detener los cierres siguientes y evitar restaurar estado global. El ciclo de publicación cerraba contextos secuencialmente, por lo que el fallo al cerrar el contexto estudiante podía dejar abierto el del docente. AC04 construía a mano un entorno de proceso diferente al allowlist común y no imponía un límite de espera al cierre del worker.

## Cambios

- `scripts/exec/cleanup-contract.cjs`: helper común que intenta todos los recursos secuencialmente y devuelve errores con el nombre del recurso; permite formar un `AggregateError` sin perder detalle.
- `scripts/exec/baseline-environment.cjs`: `runWithCleanup` conserva el error de operación como principal, agrega el error de limpieza como secundario, distingue estado verificado/pendiente de inspección y conserva el resultado del runner si falla solo el cleanup.
- `scripts/exec/run-e2e.cjs`: registra PID exacto y timeout de cada proceso Playwright que terminó; el recibo separa `operationError`, `cleanupError`, `cleanupFailures` y `cleanupState`. El timeout sigue actuando sobre el proceso hijo iniciado, sin matar por nombre.
- `e2e/fixtures/harness.js`: espera hasta 10 s por el worker propio; intenta cerrar todos los servidores, el pool y restaurar estado aunque falle un cierre. Cada servidor propio tiene un límite de 8 s y un segundo adicional tras cerrar sus conexiones activas.
- `e2e/fixtures/workshop-lifecycle.js`: intenta cerrar ambos contextos, conserva el error principal y adjunta la lista de cierres fallidos.
- `ci/verify-artifact.test.cjs`: AC04 reutiliza `safeChildEnvironment`, registra el PID del worker exacto y tiene espera/cierre acotados, con limpieza en `finally`.
- `docs/runbooks/BASELINE-VALIDATION.md`: corrige los comandos para usar el wrapper desechable; advierte que raíz ausente no demuestra que no haya un proceso huérfano.
- Cobertura focal: `scripts/exec/e2e-harness-cleanup.test.mjs` verifica que los cierres restantes y la restauración se intenten tras fallos; U2 cubre la agregación y la preservación de la causa.

## Pruebas y recibos

| Selector | Resultado | Evidencia |
|---|---|---|
| U1 `scripts/exec/run-e2e.test.cjs` | **PASS**, 0 omitidas, 0 timeout; incluye PID y timeout del hijo. | Log privado `RCE03a.3-targeted-validation.txt`. |
| U2 `scripts/exec/baseline-environment.test.cjs` | **PASS final**, 0 omitidas, 0 timeout; PostgreSQL efímero cerrado por el wrapper. | Log privado `RCE03a.3-U2-final.txt`. |
| U3 `scripts/exec/runner.test.cjs` | **PASS**, 0 omitidas, 0 timeout. | Log privado `RCE03a.3-targeted-validation.txt`; contrato `run.cjs` preservado. |
| Harness cleanup `scripts/exec/e2e-harness-cleanup.test.mjs` | **PASS**: cuatro servidores probados; los cuatro intentos se ejecutan, fallos etiquetados y estado global restaurado. | Log privado `RCE03a.3-targeted-validation.txt`. |
| U8 / AC04 `ci/verify-artifact.test.cjs` | **PASS**; worker iniciado con entorno seguro y cierre con PID directo. | Log privado `RCE03a.3-targeted-validation.txt`. |
| U11 `scripts/exec/e2e-harness-cleanup.test.mjs` | **PASS**: se intentan todos los cierres, fallos etiquetados y estado global restaurado. | Log privado `RCE03a.3-targeted-validation.txt`. |
| Sintaxis `node --check` Windows | **PASS** para helpers, entorno, runner, fixtures y AC04. | Validación local. |
| Sintaxis Linux/WSL Node 24.15 | **PASS** para los mismos componentes. | Validación local dentro de Ubuntu/WSL. |
| `git diff --check` | **PASS**; Git solo informó normalización LF/CRLF. | Validación local. |

## Iteración de la prueba

La primera ejecución combinada reportó U1/U3, el test sintético del harness y AC04 como PASS. U2 falló porque un test aún exigía igualdad por referencia con el error crudo, aunque el nuevo contrato lo envuelve deliberadamente en `AggregateError` etiquetado. Se corrigieron solo esas aserciones; la ejecución final focal de U2 pasó. No se repitieron U1/U3/U4 después porque no cambió código que invalidara sus huellas.

## Límites y efectos

- El smoke de Chromium de RCE03a.1 continúa como PASS; no se repitió porque no cambiaron la raíz del navegador ni su allowlist.
- WSL Ubuntu no tiene PostgreSQL 18. La suite requiere 18 y el wrapper prohíbe usar 5432, por lo que no se instaló otra versión ni se usó una base compartida. La paridad Linux real sigue como gate pendiente de CI/entorno equipado.
- Node en Windows es 25.7; CI fija Node 22. En WSL hay Node 24.15. La diferencia queda declarada; no se alteró el runtime ni se descargaron dependencias.
- No hubo llamadas LIVE, correos reales, publicación, despliegue ni escrituras a PostgreSQL compartido. Las pruebas migraron solo un cluster efímero y lo cerraron.
- Una raíz temporal que ya no existe no conserva su manifiesto; CLI informa `processInventory=unavailable-without-owner-manifest` y no declara ausentes procesos que no puede identificar.
