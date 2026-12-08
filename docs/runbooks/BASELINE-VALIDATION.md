# Entorno temporal de validación BL

Usa este procedimiento solo para las pruebas de consolidación. No carga `.env`, no hereda API keys y no modifica el servicio PostgreSQL existente.

## BL-04: prueba del runner

Prerequisitos locales: Node.js instalado, dependencias del backend presentes y PostgreSQL 18 instalado en `C:\\Program Files\\PostgreSQL\\18\\bin` (o `BASELINE_PG_BIN` apuntando a un directorio PostgreSQL 18 válido).

Ejecutar desde la raíz de DanielaBackend; el test de entorno necesita el wrapper protegido:

```powershell
node scripts/exec/run-disposable-tests.cjs scripts/exec/baseline-environment.test.cjs --json --no-skip
node scripts/exec/run-disposable-tests.cjs scripts/exec/runner.test.cjs --json --no-skip
```

El wrapper crea un directorio aleatorio dentro de `%TEMP%`, inicializa un clúster privado, escucha únicamente en `127.0.0.1` con puerto dinámico distinto de 5432, crea `plataforma_test_disposable`, exige igualdad de `DATABASE_URL`/`TEST_DATABASE_URL` y ejecuta `scripts/exec/runner.test.cjs` con un entorno allowlist. Los proveedores IA y SMTP se deshabilitan; las llamadas HTTP(S), TCP y SMTP externas y los procesos de shell se bloquean mediante `baseline-egress-guard.cjs`. La fixture compartida de Playwright aborta destinos de navegador fuera de loopback; la ejecución real del navegador pertenece al gate E2E BL-07.

El wrapper detiene PostgreSQL mediante `pg_ctl` solo después de verificar el manifiesto, nonce, PID, data directory y puerto. Si falta `postmaster.pid`, también comprueba que el PID haya terminado y que el puerto no tenga listener. Después elimina únicamente su propia raíz temporal. No usar el runner histórico `baseline-environment.cjs runner` para nuevos recibos: su destino BL-04 es evidencia histórica.

Si la estación interrumpe el proceso y queda una raíz `daniela-baseline-bl04-*`, inspeccionar el manifiesto sin editarlo y solicitar al CLI que verifique/detenga exactamente ese clúster:

```powershell
node scripts/exec/baseline-environment.cjs cleanup "$env:TEMP\\daniela-baseline-bl04-<id>"
```

No usar `taskkill`, `Stop-Process`, `pg_ctl` contra otro data directory ni borrar manualmente una ruta que no cumpla el patrón de raíz temporal. Si la identidad de nonce/PID/puerto/data directory no coincide, el cleanup se detiene y conserva los datos para diagnóstico. Una raíz ya inexistente produce un no-op y `processInventory=unavailable-without-owner-manifest`; no prueba que no haya un proceso residual sin identidad. El cleanup de los servers, contextos y pools propios de E2E intenta los pasos restantes y mantiene separado el error de operación del error de cleanup.
