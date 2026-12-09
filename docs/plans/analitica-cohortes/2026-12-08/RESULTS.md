## GC01 - PASS (2026-12-09)

Se añadieron los contratos de calibración, estadísticas de cohorte, histograma de densidad, curva normal de referencia y simulación de incremento/meta de media. La escala oficial V1 queda en 0-5. Las decisiones de nota usan unidades enteras de 1e-4 y redondeo HALF_UP; se preservan notas históricas de precisión superior para que un delta cero nunca las reduzca. La meta se resuelve como el menor incremento uniforme que alcanza o supera el objetivo; en el vector [1,2,3,4,5], meta 4.0000 y precisión 0.01 resulta 4.0040 por el salto de redondeo.

La primera prueba desechable encontró dos defectos: el caso de precisión legacy 0.0001 con política de cero decimales podía bajar la nota, y la prueba de meta esperaba igualdad exacta imposible tras redondeo. Se corrigió el motor para imponer after >= before y se verificó la expectativa de meta alcanzada. La repetición aprobó 7/7 pruebas, incluidas 150 propiedades aleatorias; el build de los seis paquetes pasó. El clúster temporal aplicó 133 migraciones y fue limpiado por el runner. Cero llamadas LIVE, correos reales o cambios en las bases locales. Evidencia: evidence/GC01/result.json.
Commit de producto de GC01: a254f56b97dc5c3fdb4ae9fbc8abe6c9ffa23c78.
## GC02 - PASS (2026-12-09)

Se incorporó la migración aditiva 0131 con políticas versionadas por tenant y ledger append-only para calibraciones y movimientos por nota. Añadí claves foráneas compuestas, RLS `ENABLE + FORCE`, permisos `SELECT/INSERT` para `app_rw` y restricciones para idempotencia, una única reversión y protección contra purgar notas con ledger. Se reutiliza `grade_revisions`; no se recalcularon ni modificaron calificaciones históricas.

El endpoint `/api/v1/settings/cohort-policy` permite consultar y versionar la política solo al administrador institucional. La revisión usa bloqueo de la fila del tenant, `expectedRevision` y auditoría en la misma transacción. La política inicial queda desactivada, con umbral 5, ambos modos permitidos, reversión reductora deshabilitada y visibilidad `OWN_SUMMARY`. Se añadieron los permisos `cohort:read`, `cohort:calibrate`, `cohort:revert` y `cohort:policy:manage`.

Validación: `node scripts/exec/run-disposable-tests.cjs apps/api/test/cohort-calibration-persistence.test.ts apps/api/test/security-matrix.test.js --json --no-skip` terminó PASS, 2/2 archivos, 0 fallidos/omitidos. Pasaron build de los seis paquetes, 134 migraciones en PostgreSQL efímero y escenarios focales de concurrencia de política, auditoría atómica, RLS entre tenants, rechazo de escritura/borrado, FKs, idempotencia, reversión única y matriz RBAC. El runner cerró y limpió el clúster; cero llamadas LIVE, correos reales o cambios a la base local.

La primera ejecución solo falló porque el test esperaba SQLSTATE `23503` para una FK `ON DELETE RESTRICT`; PostgreSQL devuelve `23001`. Se corrigió la aserción al comportamiento real de PostgreSQL y la repetición pasó. Recibo: `evidence/GC02/result.json`.
Commit de producto GC02: `4d284eef86a78721eed0e4da96a28fc357da3327`.

## GC04 - PASS (2026-12-09)

Se añadió un compositor de notas versionado que combina el puntaje vigente no atribuible a calibración con incrementos activos del ledger, usando precisión decimal fija, escala máxima y redondeo institucional. Publicación, recuperación y reversión de créditos conservan el incremento activo. Los créditos y reservas siguen calculándose solo desde puntos/evidencia de recuperación; no se modificaron sus límites ni perfiles de aprendizaje. `withTenant` permite solicitar `SERIALIZABLE` de forma explícita y conserva `READ COMMITTED` como valor predeterminado.

Validación: el runner desechable completó el build de los seis paquetes, aplicó 134 migraciones y aprobó 4/4 archivos focales, con 0 fallidos/omitidos. La primera ejecución detectó que el contrato de retorno `effectivePublishedScore` pasó de número a cadena; se corrigió manteniendo decimales exactos al persistir y el tipo numérico al retornar. El E2E no está requerido en GC04. PostgreSQL efímero se cerró y limpió; cero llamadas LIVE, correos reales, cambios a la base local o runtime. Recibo: `evidence/GC04/result.json`.

Commit de producto GC04: `476ce19f1823d8ff1c341025f172bbf8478f240c`.

## GC03 - PASS (2026-12-09)

Se incorporó `GET /api/v1/analytics/section/:sectionId/gauss?assignmentId=…`, el servicio de cohorte y el control de acceso que solo permite al administrador institucional agregado y al docente actualmente asignado consultar la sección. Se reutilizaron las asignaciones históricas de docentes, el contexto RLS y el fixture de calificaciones. La consulta canónica quedó en `PgCohortCalibrationRepository`, una fila por estudiante/asignación desde destinatarios explícitos o matrícula, asociada a la revisión publicada y su sesión fuente. Las notas históricas legítimas permanecen contabilizadas; revisiones pendientes y datos inconsistentes se separan, sin insertar ceros.

La huella incluye los valores y revisiones oficiales, pertenencia, política y versiones de sesión/evaluación. Por debajo de `minK`, la respuesta oculta tanto las métricas como los conteos exactos, bins y curva. Se agregó además el guard de escritura que rechaza períodos cerrados incluso en modo `LEGACY`.

Validación: `node scripts/exec/run-disposable-tests.cjs apps/api/test/cohort-analytics.test.ts apps/api/test/analytics.test.js apps/api/test/academic-period-close.test.ts --json --no-skip` terminó PASS: 3/3 archivos, 0 fallos, 0 omitidos. El build de los seis paquetes pasó; el PostgreSQL efímero aplicó 134 migraciones y el runner lo cerró/limpió. Se cubrieron selección y conteos, estudiante retirado, revisión pendiente, hash, supresión, roles, aislamiento tenant/sección y período cerrado en LEGACY. El E2E de interfaz no es un requisito de GC03 y permanece en GC07/GC10. Cero llamadas LIVE y correos reales; no se tocó la base local.

En las iteraciones previas solo hubo errores de tipo o fixtures (ID de período, nota retirada faltante y unicidad de evaluación por sesión); se corrigieron antes del cierre. El último cambio movió el SQL al repositorio previsto y se volvió a ejecutar toda la orden focal: PASS. Recibo completo: `evidence/GC03/result.json`.

Commit de producto GC03: `a1e74cef140e35d406a2040a224502ddcd6cd39f`. Siguiente lote: GC04.

## GC05 - PASS (2026-12-09)

Se implementó preview de solo lectura y aplicación atómica de calibración para el docente actualmente asignado. La aplicación revalida permisos, política y huella de cohorte dentro de una transacción `SERIALIZABLE`; usa clave idempotente y reintentos acotados para `40001`/`40P01`. Ledger, revisiones/proyección de notas, auditoría y outbox se confirman juntos. Un fallo o estado obsoleto no deja escrituras parciales; las notas que no cambian no reciben revisiones. El servicio reutiliza la población y huella analítica existentes. No modifica la nota base ni la respuesta pedagógica.

Validación: `node scripts/exec/run-disposable-tests.cjs apps/api/test/cohort-calibration-apply.test.ts apps/api/test/cohort-analytics.test.ts apps/api/test/publication-lti-worker.test.js --json --no-skip` terminó PASS: 3/3 archivos, 0 fallidos, 0 omitidos y 0 timeouts. El runner reutilizó desde caché la compilación de los seis paquetes, aplicó 134 migraciones a PostgreSQL efímero y lo cerró/limpió. Se verificaron preview sin escritura, rol/política/snapshot obsoletos, idempotencia/conflicto de clave, rollback integral y regresión del worker LTI. GC05 no exige E2E de interfaz; ese flujo se cubre en GC10. Sin llamadas LIVE, correos reales, ni cambios a la base/runtime local. Recibo: `evidence/GC05/result.json`.

Commit de producto GC05: `63f4f75edbbe2b1a0193a69134a756893ade0537`.

## GC06 - PASS (2026-12-09)

GC06 incorpora reversión gobernada del ajuste, consulta paginada de historial/recibos y migración aditiva 0132 para separar el movimiento visible de nota (`applied_delta`) de la contribución del ledger (`calibration_delta`). Esto evita retirar una publicación posterior o conservar indebidamente una parte del ajuste cuando el tope de escala amortigua su efecto visible. La política de reversión reductora permanece deshabilitada por defecto y no se habilitó en ningún tenant.

Pruebas focales: `cohort-calibration-revert.test.ts` y `cohort-calibration-concurrency.test.ts`, PASS 2/2, 0 fallidos/omitidos/timeouts. Regresión luego del cambio: `cohort-calibration-apply.test.ts`, `cohort-analytics.test.ts` y `publication-lti-worker.test.js`, PASS 3/3, 0 fallidos/omitidos/timeouts. Ambas ejecuciones compilaron/reutilizaron el build de los seis paquetes, aplicaron 135 migraciones a PostgreSQL efímero y confirmaron el cierre/limpieza. Se cubrieron reversión sin movimientos posteriores, publicación independiente al tope, otras calibraciones concurrentes, política reductora bloqueada sin escrituras, idempotencia, permisos por actor/tenant y privacidad del historial.

Durante la depuración de los focos se retiró un `FOR UPDATE` sobre la tabla append-only, incompatible con los permisos SELECT/INSERT de `app_rw`; la serialización ya se realiza sobre filas de alcance mutables. También se hizo explícita la comparación numérica en una aserción que recibía `5.0000` del driver en lugar de `5`. Los focos finales y la regresión pasaron sobre el código comprometido. No hubo llamadas LIVE, correos reales, publicación, ni modificaciones a bases/runtime local. Recibo completo: `evidence/GC06/result.json`.

Commit de producto GC06: `3b154bc23b141b3a3215419c288674efbd4ea2df`.

## GC07 - PASS (2026-12-09)

Se integró una vista docente de solo lectura para explorar la distribución de calificaciones publicadas por sección y asignación. Consume las APIs existentes; no recalcula estadísticas en el navegador. La caché queda aislada por tenant/actor/período/sección/asignación, descarta respuestas tardías y muestra estados de carga, error/reintento y supresión de privacidad. El gráfico SVG y la tabla usan el mismo DTO; el E2E verificó equivalencia, accesibilidad por teclado, tamaños de 360/768/1440 px, aislamiento entre grupos y ausencia de cifras exactas en el DOM al aplicar supresión.

Validación: `node scripts/exec/run-e2e.cjs e2e/cohort-calibration.spec.js --grep GC-READ` terminó PASS: 1/1, 0 fallidos, 0 omitidos y 0 timeouts (6.039 s). El runner reutilizó los seis builds desde caché y aprobó el build frontend (49 minificados, 13 copiados, 7 excluidos). PostgreSQL `plataforma_test_disposable` corrió en loopback puerto 53104; el fixture y cambio de umbral fueron sintéticos, y el runner cerró/limpió el clúster. Llamadas LIVE/IA/IdP, correos reales, publicación y cambios a notas/ledger/base local/runtime: 0. Recibo completo y hashes de capturas: `evidence/GC07/result.json`.

Los ajustes durante la prueba fueron acotados al fixture de autorización de la segunda sección, al predicado de rutas Playwright y al selector SVG de la aserción. Se corrigió además el repintado inmediato del estado de carga al refrescar; la prueba final pasó sobre el código comprometido. No se repitieron suites de backend porque GC07 solo agregó lectura de interfaz; las regresiones de API permanecen cubiertas por los recibos GC03–GC06.

Commits GC07: frontend `a9ee48dde917cbb6c2549a0953c314d7c9b0a437`; backend/spec y gitlink `989836b485139e04bb784ead6c5afaab22f4a76f`. Siguiente lote: GC08.

## GC08 - PASS (2026-12-09)

**Resultado:** el docente puede simular ambos métodos, cancelar sin escribir, confirmar con motivo, recuperar una operación incierta por la misma clave idempotente y revisar/revertir ajustes conforme a política. La UI conserva el contexto y no aplica ante un preview obsoleto o un conflicto 409.

**Pruebas:** GC-FLOW 4/4 PASS (`2026-12-09T16-37-28-517Z-20540-86f8afdd`); GC-READ de regresión 1/1 PASS (`2026-12-09T16-38-24-439Z-21680-afc9a832`); prueba focal después de corregir el fixture 1/1 PASS (`2026-12-09T16-36-51-241Z-22020-08fd7838`). El 503 preliminar de `GET /config.json` se resolvió en la configuración local del harness; no era un fallo del producto. La respuesta 409 en el log final es intencional y está comprobada por su escenario. Limpieza PostgreSQL efímero confirmada.

**Límites:** cero llamadas LIVE/IA/IdP, correos reales o publicación; no se modificó la aplicación ni base local. Commits: frontend `5bbc56dcf5ed54bfe2e17a056292f7dad95a8e38`; E2E backend `24f480e2c3612ace477d159482d2dc2b1d2ae834`; gitlink `16a2032e26af0e3a9496bcf3a8aecc42069f3286`. Próximo: GC09.

## Integración local a la línea base (corte previo a GC08; 2026-12-09)

Los cambios completados GC01–GC07 se fusionaron sin conflictos sobre `origin/main` actualizado. Backend: merge local en `main` `9cd8936dfd62d1df1a06908e3991b6b854749534` (base `8eea81a`). Frontend: merge local de cohorte sobre `origin/main` `3547f847795a404c219ab391c402186266a29b6f`; el gitlink del backend apunta exactamente a ese commit. La comprobación posterior al merge, `node scripts/exec/run-e2e.cjs e2e/cohort-calibration.spec.js --grep GC-READ`, terminó PASS (1/1, 0 fallos), build de seis paquetes correcto y limpieza del clúster desechable verificada (`2026-12-09T16-14-44-424Z-6880-66a10cdd`). GC08 y GC09 se completaron después en la rama de trabajo; se integrarán con GC10–GC11 al cierre. La rama local `main` estaba por delante del remoto y **no se hizo push ni despliegue**. Recibo de ese corte: `evidence/BASELINE-MERGE-2026-12-09.json`.

## GC09 - PASS (2026-12-09)

Se propagó la procedencia de calibración a resultados docentes, revisión, estado y perfil del estudiante, conservando separadas la nota base y la efectiva. La consulta de `myGrades` ahora relaciona correctamente las filas por `id` cuando la respuesta no trae `grade_id`, evitando que el perfil omita el ajuste. Se añadió el resumen agregado institucional por período, con supresión de grupos pequeños y sin PII ni motivos libres. El docente mantiene el acceso contextual a la revisión y el panel institucional permite versionar la política mediante `expectedRevision`; habilitar una reversión reductora solicita confirmación explícita.

Validación focal: `node scripts/exec/run-disposable-tests.cjs apps/api/test/cohort-visibility.test.ts apps/api/test/evaluation-query-section-results.test.js apps/api/test/grading-parameters.test.js --json --no-skip` terminó PASS 3/3, 0 fallos, 0 omitidos y 0 timeouts. Pasaron los seis builds reutilizados desde caché y las 135 migraciones en PostgreSQL efímero; el runner confirmó cierre y limpieza. El E2E `node scripts/exec/run-e2e.cjs e2e/cohort-calibration.spec.js --grep GC-ROLES` terminó PASS 1/1 (`2026-12-09T17-18-47-972Z-15136-3aa55b58`), incluyendo persistencia de política y cancelación sin escritura de la excepción de disminución.

Durante el E2E se corrigieron problemas del arnés/expectativas, no se retiró cobertura: la firma del matcher Playwright, selección explícita de pestañas y formato actual de la nota base; la cancelación se verificó tras recargar, contra el valor persistido. El recibo registra los intentos y la huella exacta. Cero llamadas LIVE/IA/IdP, correos reales o publicación; no se modificó la base ni runtime local. Commits: frontend `d672ab1a1c088dafb1fb10a8f2767a293b89afa6`; backend y gitlink `5dd8fd1c4c27adc1c5019c88253430cca9ce3689`. Recibo: `evidence/GC09/result.json`. Siguiente lote: GC10.

## GC10 - PASS (2026-12-09)

Se verificó el candidato `c6f5937ae1e086592c5bfd53be255edf95e8996d` con frontend `d672ab1a1c088dafb1fb10a8f2767a293b89afa6`; GC10 no añadió cambios de producto. La spec integrada completa aprobó 6/6: lectura/privacidad/accesibilidad, cancelación y persistencia, recuperación idempotente, reversión gobernada, conflicto de política/cambio de ruta y consistencia por rol. Por los cambios GC09 a `review.js` y `admin/academic.js`, se ejecutaron además las regresiones `review-ui.spec.js` (3/3) y `grading-parameters.spec.js` (1/1). Total: 10/10 casos, 0 fallos, omitidos o timeouts.

Comandos y recibos: `node scripts/exec/run-e2e.cjs e2e/cohort-calibration.spec.js` (`2026-12-09T17-22-40-842Z-23304-1ce35a7d`) y `node scripts/exec/run-e2e.cjs e2e/review-ui.spec.js e2e/grading-parameters.spec.js` (`2026-12-09T17-25-01-397Z-144-beacd13d`). Ambos builds reutilizaron los seis paquetes y compilaron el frontend (49 minificados, 13 copiados, 7 excluidos); ambos runners confirmaron limpieza PostgreSQL desechable. El 409 `POLICY_REVISION_CONFLICT` es esperado en el escenario de conflicto y el caso pasó. Se reutilizaron los recibos focales GC01–GC09; no se repitieron suites sin delta del consumidor. Cero llamadas LIVE/IA/IdP, correos reales, publicación o cambios a la aplicación/base local. Matriz requisito→prueba→recibo→commit: `evidence/GC10/coverage.json`; recibo: `evidence/GC10/result.json`. Siguiente: GC11.


## GC11 - PASS (2026-12-09)

Se cerró GC11 con runbook, manifiesto del candidato y recibo. El backend se integró por fast-forward a `main` local desde `b0b82734` hasta `1dea418b2368913fb68cb056f43bc9a24dd41ddb`; la rama `codex/cohort-calibration-completion` queda sincronizada en el mismo commit. El frontend y el gitlink backend apuntan al commit probado `d672ab1a1c088dafb1fb10a8f2767a293b89afa6` (árbol `46df3c5f70f63de203e6538d12bf0cd75bcea49d`). El candidato GC10 `c6f5937ae1e086592c5bfd53be255edf95e8996d` es ancestro de la integración; no hubo delta de código posterior a las pruebas.

Validaciones de cierre: 11 órdenes JSONL parseables; manifiesto JSON válido; recibos GC01–GC10 presentes; runbook y matriz de resultados presentes; submódulo exacto verificado; candidato probado ancestro de `main`; ramas `main` y feature iguales. Se reutilizaron los recibos focales GC09 (3/3), E2E integrado GC10 (6/6) y regresiones de consumidores GC10 (4/4): total GC10 10/10, sin repetir suites porque GC11 solo añadió documentación e integración Git. `git diff --cached --check` se registra tras preparar los artefactos.

El tag `baseline-2026.12.08` no se movió; no hubo push, despliegue, llamadas LIVE/IA/IdP, correos reales, publicación ni cambios a la aplicación/base local. Revisión pedagógica y visual humana y activación explícita por institución siguen pendientes. Manifiesto: `evidence/GC11/candidate-manifest.json`; recibo: `evidence/GC11/result.json`.
