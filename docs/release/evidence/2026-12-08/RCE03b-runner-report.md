# RCE03b — Runner, reporter y check de CI

**Estado del lote:** implementado y validado localmente; la baseline general continúa abierta.  
**Siguiente punto del plan:** RCE03a.1.  
**Alcance:** runner E2E, reporter incremental, salida de evidencias, workflow y destinos de screenshots. Sin cambios a lógica de talleres, API de producto, permisos ni datos de la demo.

## Corte y evidencia reutilizada

- Backend: `b28d98d4abd35130f0127dcc124c3fc843ba4031`, árbol `4d6fa3d65698131bdddc5b700aed445df08b008e`.
- Frontend: `b7852360ff60311c13a9406b62e3d46e54816587`, árbol `dff9ba7530b7347e860e05b429f40025ef64ff5d`.
- Ruwa: `4c82dc3ad378a64ee9e7cd86ed5238b709c62100` (corte de evidencia previa).
- Se reutilizan API `262/262 PASS` y P13 `PASS` vinculada a `e237e51`.
- El resultado histórico de CI permanece sin reinterpretación: 51 specs E2E, 24 PASS, 27 FAIL; 254 casos, 148 PASS, 99 FAIL y 7 sin resultado final. No se repitió esa suite.

## Cambios del lote

- `scripts/exec/run-e2e.cjs`: selección de specs explícita o `--full-closure`; rechazo de selección vacía antes de build/DB; un worker; carpetas únicas por corrida/spec bajo `test-results/recovery`; recibos JSON atómicos; huella de fuente; captura de salida/timeout/fallo; validación de reporte final y conteo cero como fallo.
- `scripts/exec/e2e-reporter.cjs`: JSONL incremental por inicio/final de caso, sanitizado de credenciales y PII común; conserva casos anteriores a una interrupción.
- `playwright.config.js`: reporter incremental, HTML por corrida y `retain-on-failure`; evitar generar reportes en `docs/`.
- `e2e/authoring-ui.spec.js`: las dos capturas que escribían dentro de evidencia histórica ahora usan `test.info().outputPath(...)`.
- `.github/workflows/ci.yml`: conserva el job/check requerido `Backend baseline`; solo diffs no vacíos compuestos por `docs/**` omiten build y suites; los demás cambios mantienen el gate. E2E pasa por `--full-closure --retries=0`; el upload de diagnóstico corre con `always()`, conserva 3 días y no falla si todavía no hay archivos.

## Validaciones

| Validación | Resultado | Evidencia |
|---|---|---|
| U1: `node scripts/exec/run-disposable-tests.cjs scripts/exec/run-e2e.test.cjs --json --no-skip` | **PASS**; el target completo pasó, con 11 pruebas definidas, 0 omitidas. El wrapper reportó una migración temporal y cierre verificado del PostgreSQL efímero. | Registro privado `U1-focal-run-final2.txt`; SHA-256 `DC42E2C1C65CBB19F7F0186B3C054536CB1180F8D46269837259973CD60241A8`. |
| CLI sin objetivos | **PASS negativo esperado**: exit `1` y mensaje `indica al menos una spec o --full-closure`; no inició build ni DB. | Ejecución local del 8-dic-2026. |
| E2E sintético de fallo en Chromium, `about:blank`, `retries=0` | **PASS de validación del camino de error**: Playwright salió `1`; un caso quedó iniciado y terminado como fallido; se guardaron screenshot, `error-context.md`, `trace.zip` y `cases.jsonl`; `run.json` conservó `status=FAIL`, `error=null` y `cleanupState=verified-by-withCluster`. El spec temporal fue retirado. | Run `2026-12-08T14-37-04-960Z-15548-20096656`; salida ignorada `test-results/recovery/<runId>/01-recovery-runner-synthetic-failure/`; huella de entrada `338811a71c8a2c83f0a12f1dba8b975bc8854bf8a8f967f4d243b2c922ef0d84`. |
| YAML y estructura del workflow | **PASS** con PyYAML: parsea; el job conserva el nombre requerido, scope docs-only, cierre explícito y upload acotado están presentes. `git diff --check` y `node --check` de runner, test, reporter y config pasaron. | Validación local, sin dispatch de CI. |

## Incidencias durante la verificación

1. La primera ejecución de U1 intentó invocar `git` desde una prueba unitaria bajo el guard BL-04 y fue bloqueada. La prueba ahora inyecta una respuesta Git sintética; el guard no se amplió y las llamadas reales del runner siguen leyendo Git fuera del test aislado.
2. La primera prueba unitaria del timeout reutilizó por error un directorio de salida ya creado; `runSpec` lo rechazó, como exige su protección contra sobrescritura. La fixture se corrigió para usar una carpeta hija inexistente. La ejecución final pasó.

Ambos fallos fueron de preparación de las pruebas del runner, no de la aplicación ni de los datos. Se conservaron en los logs privados de ejecución y no se marcaron como PASS.

## Límites y siguiente acción

- No se ejecutó CI remoto, porque el lote no publicó cambios. `actionlint` no está instalado; la validación estática local no reemplaza un run de GitHub Actions.
- El checkout local usa Node `v25.7.0`, mientras `.nvmrc` y CI seleccionan Node 22. La paridad entre Windows/Ubuntu y el cleanup del entorno se evalúan en RCE03a.
- No hubo llamadas LIVE, correos reales, publicación ni despliegue. El PostgreSQL de pruebas fue efímero y quedó cerrado.
- No se repitió API ni la suite E2E histórica. Los 27 specs fallidos y 7 casos sin resultado siguen abiertos para selección posterior por causa/consumidor.

