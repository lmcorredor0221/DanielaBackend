> Archivo histórico del 7 de diciembre. El estado vigente de cierre está en docs/release/recovery/CLOSURE.md; sus pendientes históricos no se reabren.

# BL-06 · R2 · Estabilización transversal del entorno de pruebas

Fecha: 2026-12-07 (America/Bogota)<br>
Rama: codex/baseline-consolidacion<br>
HEAD de referencia: 0de3700<br>
Alcance: aislar y estabilizar configuración, conexiones, procesos y pruebas; no continuar lotes de producto.

## Diagnóstico de causa raíz

Los fallos recurrentes no provenían de una única caída del servidor. Había varias fuentes de contaminación y acoplamiento:

1. **Precedencia y caché de PostgreSQL:** APP_DATABASE_URL podía imponerse sobre el destino temporal de una prueba; además, el pool de la API retenía la conexión y el search_path iniciales aunque una prueba cambiara a otro esquema.
2. **Puerto fijo 5432:** fixtures de recuperación, tutoría y migración suponían un servicio PostgreSQL persistente. El arnés BL-04 crea un clúster temporal en un puerto dinámico, por lo que esas pruebas podían escapar a la configuración declarada o fallar por conexión.
3. **Herencia de variables del equipo:** alias de base de datos, claves de proveedores y configuración SMTP del shell podían filtrarse a procesos de prueba.
4. **Guardas demasiado amplias o demasiado restrictivas:** la política de procesos no modelaba bien los workers de Playwright/Chromium ni la inspección ACL de solo lectura de las trazas privadas; permitir procesos por nombre sería demasiado permisivo.
5. **Estado entre E2E:** dos especificaciones de autenticación compartían proceso/configuración de módulo; valores de tenant y caché de la especificación anterior contaminaban la siguiente.
6. **Contrato de autenticación cambiado:** la prueba de guardas enviaba un JWT sin sesión persistida ni tenant/política. Con la validación actual, ese fixture producía AUTH_UNAVAILABLE, que la prueba confundía con bloqueo de endpoints.

## Correcciones aplicadas

- apps/api/src/config.ts: en NODE_ENV=test, DATABASE_URL de la prueba tiene precedencia explícita; producción y desarrollo conservan la precedencia normal.
- apps/api/src/db/pool.ts: destino temporal validado antes de conectar, identidad de cluster comparada sin tolerar cambio de host/puerto/base, lectura dinámica del URL de prueba y rotación/cierre del pool cuando cambia el esquema.
- apps/api/test/helpers/db.js, scripts/exec/test-environment.cjs, scripts/exec/baseline-environment.cjs: URL única y validada, loopback, base desechable y puerto efímero; arnés PostgreSQL temporal con cleanup ligado a su directorio, PID y puerto.
- scripts/exec/run.cjs: entorno hijo de lista permitida; no hereda secretos, URLs/alias ajenos ni configuración SMTP real. El resumen JSON conserva el diagnóstico de una aserción/timeout al fallar, reduciendo corridas repetidas para recuperar el error.
- scripts/exec/baseline-egress-guard.cjs: permisos acotados a workers/binarios requeridos y a la lectura exacta ACL de trazas temporales. Los procesos y comandos arbitrarios siguen bloqueados.
- scripts/exec/run-disposable-tests.cjs: npm test compila y corre contra el clúster efímero BL-04, y lo detiene/elimina mediante la verificación de propiedad.
- scripts/exec/run-e2e.cjs y fixtures E2E: cada spec obtiene proceso y esquema independientes; PostgreSQL es dinámico y el servicio persistente en 5432 queda prohibido.
- Fixtures de tutoría/migración/recuperación: consumen TEST_DATABASE_URL, eliminan expectativas de puerto fijo y comparan snapshots excluyendo únicamente columnas añadidas por las migraciones ya aplicadas.
- apps/api/test/demo-guard.test.js: rol login temporal mínimo miembro de app_rw, tenant/usuario/sesión local persistidos para probar el contrato de autenticación vigente; fixtures y rol se eliminan al finalizar.
- apps/api/test/math-trace-query.test.ts: fechas sintéticas vigentes y PowerShell por ruta exacta; la guarda solo autoriza su consulta ACL de lectura dentro del directorio temporal.
- Frontend js/core/api.js (checkout danielaFrontEnd y su referencia mockup): conserva el estado de confirmación del enlace mágico durante el reset 401 de /auth/me, para que el navegador iniciador pueda terminar el flujo.

## Seguridad del entorno

- Todas las pruebas con PostgreSQL se ejecutaron en PostgreSQL 18 efímero, con loopback y puerto dinámico (por ejemplo, 59504, 52503 y 50342).
- La escucha local de 5432 pertenece al PID 8024; se verificó y **no se detuvo ni modificó**.
- Las pruebas de correo capturan OTP/enlaces en un servidor SMTP TLS de loopback. No se usó un servidor externo ni se envió correo real.
- AI_MODE=simulated; claves de proveedores externos ausentes y egress arbitrario bloqueado. No se hicieron llamadas LIVE.
- Cada ejecución aplicó las 133 migraciones en la base temporal y cerró/eliminó el cluster al terminar. No se guardaron logs brutos con variables de entorno.

## Validación

| Control | Resultado |
| --- | --- |
| Instalación/dependencias backend npm ls --depth=0 | PASS |
| Instalación/dependencias frontend npm ls --depth=0 | PASS (sin dependencias npm directas) |
| Backend npm run build | PASS |
| Backend npm run build:web | PASS |
| Frontend npm run build | PASS |
| Pruebas del runner E2E | 3/3 PASS |
| E2E PA13 correo/OTP | PASS |
| E2E PA14 enlace mágico | PASS |
| E2E autenticación aislado | 2/2 specs PASS, procesos/esquemas distintos |
| Backup/restore con puerto efímero | PASS |
| Migración taller legado con snapshot actualizado | PASS |
| Trazas privadas y ACL | PASS |
| Guarda de entorno/egress | PASS |
| demo-guard con tenant, sesión y rol runtime mínimos | PASS |
| git diff --check en los checkouts intervenidos | PASS |

La suite completa del candidato, corrida de referencia, terminó en 20 minutos: **232/262 archivos PASS, 30 FAIL, 0 omitidos y 0 timeout**. El análisis de sus salidas no encontró conexiones rechazadas, reiniciadas ni vencidas; los fallos fueron aserciones/contratos de autorización, fixtures o comportamiento de producto. No se repitió la suite completa después de reparar fixtures focales, porque sigue existiendo un fallo reproducible ajeno a conectividad que debe tratarse por separado.

En la corrida focal final, cinco de los seis archivos del lote tienen evidencia PASS. apps/api/test/tutor-math-http-source.test.js conserva un fallo funcional en grade-publication-http-source.js:93: se esperaba HTTP 200 y se recibió 404 (El registro académico no está disponible para este docente). No hubo error de conexión ni timeout. No se cambió lógica de producto para forzar esa aserción.

## Resultado y límites

La infraestructura de prueba queda **estable para ejecutar pruebas focales y E2E aisladas**: destinos temporales explícitos, puertos no conflictivos, estado de módulos separado, dependencias verificadas y salida diagnóstica reproducible. La suite funcional completa aún **no está verde**; los 30 fallos de su corrida de referencia y el 404 focal deben permanecer visibles y documentarse como trabajo distinto, no clasificarse como problemas de conexión.

No se avanzó a los lotes de producto pendientes. No se creó commit ni se publicó código; se conservaron los cambios preexistentes del checkout.
