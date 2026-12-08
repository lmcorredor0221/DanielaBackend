# BL-04 — entorno desechable, guardas y prueba del runner

**Resultado:** PASS · 2026-12-07.  
**Commit backend probado:** `91ae00bfb3e3da5709f045bd5c5ddddaf7e65d3d` en `codex/baseline-consolidacion`.  
**Base:** PostgreSQL 18.3, `plataforma_test_disposable`, loopback, puerto temporal `65154`.  
**Evidencia de ejecución:** [run.json](run.json).

## Trabajo realizado

- Se añadió un wrapper que crea un clúster propio de PostgreSQL 18 con `initdb` y `pg_ctl`, escucha solo en `127.0.0.1`, selecciona un puerto dinámico distinto de 5432 y crea una base temporal con nombre exacto `plataforma_test_disposable`.
- Antes de conectar, el wrapper exige URLs `DATABASE_URL` y `TEST_DATABASE_URL` idénticas, host loopback, puerto distinto de 5432 y nombre de base aprobado. El proceso de prueba no carga `.env` ni hereda el entorno de POC; usa variables de proveedor IA y correo vacías, IA simulada y secretos efímeros generados para el proceso.
- Se añadieron guardas de salida para Fetch, HTTP, HTTPS, TCP/SMTP y subprocesos. Se reutiliza la ruta de Playwright que bloquea solicitudes de navegador fuera de loopback; la ejecución real de Playwright sigue en BL-07.
- El cleanup valida la raíz temporal, manifiesto, PID, data directory y puerto; detiene PostgreSQL mediante `pg_ctl`, luego elimina solo su propia raíz. Se confirmó que el puerto 65154 dejó de escuchar y que no quedan raíces `daniela-baseline-bl04-*` en TEMP.
- El test del runner encontró que `run.cjs test --json` contaminaba `stdout` con los logs de migración. El cambio mínimo de `scripts/exec/run.cjs` deriva esos logs a `stderr` en modo JSON y restaura `console.log` incluso si falla la migración. No reduce aserciones.

## Validaciones

| Comando / comprobación | Resultado |
|---|---|
| `node --check` de los tres scripts nuevos y `scripts/exec/run.cjs` | PASS |
| `node --test scripts/exec/baseline-environment.test.cjs` | PASS · 7/7 |
| Guardas negativas de base de datos | Rechazan base no loopback, base de trabajo, puerto 5432 y URLs divergentes antes de conexión |
| Guardas negativas de salida | Rechazan HTTP/HTTPS/TCP/SMTP externos, shell y redirect externo antes de seguir la solicitud |
| Guardas de limpieza | Rechazan rutas fuera de la raíz; cleanup de una raíz propia es idempotente |
| `node scripts/exec/baseline-environment.cjs runner` | PASS · clúster temporal real y `runner.test.cjs` 4/4, cero fallos/omisiones |
| Después de cleanup | PASS · puerto temporal cerrado; cero raíz temporal remanente |
| `git diff --check` | PASS |

Las pruebas que usan destinos externos solo invocan la guarda y verifican rechazo; no hacen solicitudes externas. El reporte [run.json](run.json) no contiene URL de conexión, rutas personales ni secretos.

## Incidencias resueltas durante el lote

El primer arranque de PostgreSQL quedó listo, pero `pg_ctl` se mantuvo abierto por sus flujos heredados en Windows. El wrapper ahora ejecuta inicio/detención con stdio ignorado y registra el log del clúster si falla. El servidor siempre se verificó por PID/data directory/puerto y se detuvo antes de borrar la raíz.

El test de salida del runner expuso el ruido en `stdout` de `--json`; se corrigió el comportamiento y se repitió el lote después del commit. En el SQL, PostgreSQL representa `inet_server_addr()` como `127.0.0.1/32`; la verificación acepta esta notación exacta de loopback, no una subred arbitraria.

## Límites y siguiente paso

No se ejecutó Playwright E2E, compilación limpia, AC02/AC04 ni benchmark; requieren BL-05/BL-07 y están diferidos como indica el catálogo. No hubo llamadas LIVE a IA, correo real, escrituras a bases persistentes ni publicación remota. El servicio de PostgreSQL existente en 5432 no fue iniciado, detenido ni modificado.

**BL-04 queda cerrado. Siguiente lote: BL-05, instalación limpia y compilación del candidato.**

