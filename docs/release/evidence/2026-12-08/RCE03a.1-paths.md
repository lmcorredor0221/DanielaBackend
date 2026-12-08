# RCE03a.1 — Paridad de rutas y entorno hijo

**Estado del subpaso:** PASS. RCE03a completo continúa en progreso.  
**Siguiente punto:** RCE03a.2 — cleanup idempotente y verificación de identidad de los recursos.  
**Corte:** backend `b28d98d4abd35130f0127dcc124c3fc843ba4031`, árbol base `4d6fa3d65698131bdddc5b700aed445df08b008e`; cambios locales de RCE03b/RCE03a preservados.

## Causa raíz confirmada

El entorno hijo del harness se construía con rutas Windows incluso cuando la prueba simulaba POSIX, agregaba `C:\Windows\System32` al `PATH`, y no fijaba `HOME`/`XDG` ni una raíz explícita de Playwright. La guarda del navegador, por otro lado, deducía la caché a partir de `os.homedir()`. El contrato dependía así del host y la ruta permitida por la guarda podía divergir de la usada por el launcher.

## Cambio aplicado

- Se creó `scripts/exec/baseline-paths.cjs` para centralizar resolución de rutas, `PATH` mínimo y validación exacta de ejecutables Chromium para `win32` y POSIX.
- `scripts/exec/baseline-environment.cjs` ahora fija `HOME`, `TEMP`/`TMP`, `XDG_*`, `BASELINE_PG_BIN` y `PLAYWRIGHT_BROWSERS_PATH`; conserva solo las variables de sistema necesarias según plataforma y no hereda el `PATH` del llamador.
- `scripts/exec/baseline-egress-guard.cjs` valida que la raíz configurada para Playwright coincida con la raíz resuelta y limita Chromium a esa ubicación exacta.
- `scripts/exec/baseline-environment.test.cjs` cubre contratos de rutas POSIX/Windows y rechaza ejecutables de navegador fuera de la raíz autorizada.

## Validaciones ejecutadas

| Comprobación | Resultado | Alcance/evidencia |
|---|---|---|
| U2 rojo antes del fix | FAIL esperado: confirmó `HOME` ausente en el entorno hijo. | Log privado `RCE03a.1-paths-red-test.txt`; diagnóstico de rutas reproducible. |
| U2 focal después del fix | **PASS**, target completo sin skip ni timeout; PostgreSQL efímero cerrado por el wrapper. | `node scripts/exec/run-disposable-tests.cjs scripts/exec/baseline-environment.test.cjs --json --no-skip`; log privado `RCE03a.1-paths-u2-final.txt`. |
| Smoke real de Chromium aislado | **PASS**, 1/1 caso; `run.json` confirma `cleanupState=verified-by-withCluster`. | Run `2026-12-08T14-54-41-723Z-3228-be92448c`, fingerprint `3c70268b867d5177bf325fd66a9ee97681fc10fc2679567331b09a80d96d67c0`; salida preservada bajo `test-results/recovery/`. El spec temporal fue retirado. |
| U3 runner/subprocesos | **PASS**, 1/1 target, 0 omitidos, 0 timeouts; el wrapper cerró el PostgreSQL efímero. | `node scripts/exec/run-disposable-tests.cjs scripts/exec/runner.test.cjs --json --no-skip --timeout=900000`; log privado `RCE03a.1-U3-runner.txt`. Repetición focal justificada porque U3 consume el entorno hijo modificado. |
| Sintaxis y diff | **PASS**: `node --check` en los cuatro archivos del cambio y `git diff --check`. | Comprobación local; solo avisos de normalización LF/CRLF de Git, sin errores. |

## Límites y controles

- Windows real fue probado; los contratos POSIX se probaron con simulación de plataforma. La ejecución Linux/Ubuntu real queda para el gate de CI/paridad correspondiente; este recibo no la declara probada.
- Node local es `v25.7.0`; `.nvmrc`/CI fijan Node 22. La diferencia queda pendiente de RCE03a/RCE07, no invalida por sí sola las pruebas focales de este subpaso.
- Las pruebas desechables migraron 133 migraciones en un PostgreSQL efímero. No hubo escritura al PostgreSQL compartido, llamadas LIVE, correo real, publicación ni despliegue.
- El smoke se limitó a iniciar Chromium en `about:blank`; no representa un E2E funcional de producto.
- RCE03a.2–03a.4 siguen pendientes; no se declara cerrado el lote ni la baseline.
