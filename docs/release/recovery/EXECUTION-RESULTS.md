# Consolidación y cierre — 8 de diciembre de 2026

Ejecución autorizada: sin LIVE ni correo real. RCE03/RCE04 conservan sus recibos; primer checkpoint incorpora sus cambios probados en commits. Depuración de pruebas integrada a la corrección por grupo; cierre final acreditado por CI 48147460249 y el manifiesto BASELINE-CURRENT.json.

## Checkpoint de consolidación
Frontend 34d7ba8; backend 1ef0d35. RCE03/RCE04 incorporados. 39/99 fallos originales cerrados con recibos RCE04 reutilizados; 60 pendientes y 7 sin resultado. Ninguna prueba repetida para estos commits.

## Acceso y contratos actuales
Backend 2a9a42a incorpora los cuatro casos de acceso pendientes corregidos y verificados (4/4), más los tres casos que pasaron sin modificación en la selección anterior. Se conserva el flujo institucional por institución y el acceso por correo. No se volvió a ejecutar el conjunto ya cerrado.

La selección siguiente cerró 16/22 casos de autoría sin cambios adicionales. UX04 detectó una diferencia real entre `periodId` vacío y nulo en la clave de caché; el focal posterior verifica el cambio de materia y recarga. Cinco recuperaciones de diseño aún fallaron: su fixture debe copiar `offeringId/scopeResolution` del DTO al snapshot, sin relajar las comprobaciones de contexto del servicio. Se conservan los recibos fallidos y no se acreditan como PASS.

## Recuperación de diseño y administración: cierre focal
- UX04 PASS tras normalizar período ausente a `null` en la clave de la biblioteca; no se alteran permisos ni filtros de materia.
- Cinco recuperaciones P12 PASS tras copiar `offeringId/scopeResolution` del DTO al snapshot del fixture. La primera corrección usaba nombres de fila SQL; fue detectada por el focal y corregida. Se conserva el rechazo a un contexto académico diferente.
- Cinco casos administrativos PASS: retiro lógico con historial; IA institucional solo consulta; sincronización de FileReader en logo/favicon; sesión válida para comprobar 403; edición regional conservada durante respuesta LMS tardía.
- La prueba de carreras de LMS sustituye la expectativa obsoleta de edición institucional de IA; no se elimina la comprobación de concurrencia.
- Las capturas POC generadas por el test se movieron a evidencia privada; el test ya usa `testInfo.outputPath`, evitando ensuciar fuentes.

## Sesiones, estructura académica y revisión docente
Dos casos Andina y tres U44 PASS. Los tokens de fixtures ahora usan el constructor existente `E2EHarness.createSessionToken`, que vincula el `sid` a la sesión persistida. U44 declara el historial de asignación docente y usa un directorio temporal propio de trazas matemáticas; modificación/publicación conserva `expectedRevision`. La nota sugerida ausente debe ser exactamente `null`, no se acepta un cero sustituto. Se conservan permisos ajenos y notas publicadas.

## Recuperación, seguridad de entradas y sesiones piloto
Cuatro casos adicionales PASS: P12-05a conserva inventario e historial tras recarga; PA07 usa el control exacto de gestión institucional; PA08 espera la inicialización de ambas pestañas antes de comprobar exclusión mutua; AC13 usa usuarios propietarios y el contrato JSON vigente. AC13 exige 400/UNSUPPORTED_MIME, eliminando la aceptación errónea de HTTP 500. Su título ya no promete comprobar citas ni una bomba ZIP que nunca comprobaba; el verificador matemático conserva su suite de dominio. No se elimina cobertura existente ni se relaja el aislamiento. Saldo: 82/99 fallos históricos cerrados, más 1/7 casos antes interrumpidos. Los recibos individuales contienen título, runId y limpieza verificada.

## Puntajes y aislamiento al volver a entrar
Grading-parameters PASS con el botón vigente «Iniciar nueva prueba»; se mantiene la verificación de 12.5 puntos, descuentos y persistencia. P12-08 PASS A→B→A, respuesta tardía descartada, guardado concurrente aislado y sesión nueva limpia tras logout/login. El fixture declara sus claves sintéticas de límites de acceso y restaura el entorno; sin esa configuración el endpoint público institucional rechaza por diseño con 503. No se desactiva esa protección en producto.

## Cliente sin semillas y autoría restante
Production-client AC0 PASS con sesión institucional real en fixture y configuración criptográfica sintética explícita. Authoring-ui: 10/12 PASS; seis fallos originales cerrados y cuatro casos antes interrumpidos resueltos. Los dos fallos restantes completaron sus aserciones de persistencia/importación y fallaron exclusivamente en el finally al borrar padres con FK RESTRICT; se retira ese borrado parcial y se reutiliza el teardown del esquema completo. Se volverán a ejecutar solo esos dos. EH06 privacidad PASS sin modificar el test: respuestas privadas, criterios y pistas no liberadas no llegan al estudiante. Saldo de este checkpoint: 92/99 y 5/7 cerrados.

## Consola global y residuos de capturas
Los tres casos pendientes AP-11 PASS: filtros A/B y datos parciales/429; navegación operación→auditoría; seis pestañas con contexto institucional. Se espera la petición realmente enviada (no una tabla que ya estaba visible) y se distinguen los dos paneles de métricas actuales. Se trasladan las últimas rutas de captura que escribían en docs/plans a test.info().outputPath: misma captura, dentro del artefacto del caso. Este cambio de destino no invalida las aserciones ya verificadas; CI integrado lo ejercitará.

## Catálogo curricular y traza persistente
PED-CATALOG y PED-CATALOG-IMPORT PASS tras retirar el borrado parcial de la competencia al terminar; el teardown propio del esquema verifica la limpieza integral. Con ello los 7 casos antes interrumpidos tienen resultado final PASS. TC1 PASS con el historial de asignación docente declarado en el fixture: el docente autorizado consulta la traza tras reinicio y los ajenos siguen excluidos. El caso OTP pasó; además se reprodujo de manera determinista el riesgo de capturar ocho dígitos del Message-ID y se corrigió la extracción del cuerpo. Su comprobación posterior está pendiente.

## Tutor: fallo real de recarga y regresión por período
Frontend ca67691 carga primero las matrículas autorizadas al abrir directamente o recargar el detalle del tutor. Antes, una caché sin cargar se interpretaba como matrícula inexistente. AD-06 PASS: dos tutores activos, consultas e historiales independientes y recarga. HA09b-T02 PASS adicional justificado por este cambio compartido: conserva las ediciones y el tutor histórico en solo lectura, sin habilitar interacción. PA13-T01 PASS nuevamente con extracción OTP del cuerpo corregida; SMTP exclusivamente loopback. No se repiten otros casos de autenticación ni los de tutor sin dependencia modificada.

## Cierre focal de los 99 + 7 casos
Los 106 casos tienen resultado terminal PASS (103 títulos originales y 3 sucesores explícitos). El último, empty-cuts, pasó con configuración IA sintética y presupuesto del fixture coherentes con el helper de revisión existente; conserva los negativos de conflicto de revisión, pesos inválidos y autorización. No se cambiaron cuotas reales. TEST-DISPOSITION.json liga cada obligación a su sucesor/recibo; cero casos retirados para ocultar fallos. Pendientes: empaquetado, runtime Linux, recuperación y CI/remotos. Commit de cierre focal: 38135b1.

## Empaquetado y provisión
U7 3/3 PASS; ci/provision-runtime.test.cjs 2 casos PASS: configuración/negativos y provisión idempotente con guards institucional/global reales en PostgreSQL18 efímero; broker no puede leer usuarios. Las 133 migraciones se aplicaron desde cero y el clúster se cerró. Recolección de catálogo sin ejecución: 254 casos, mismo número histórico. Docker no está instalado en este host; la comprobación real de imagen, restart y restore se ejecutará en el runner Linux de CI y no se acredita con los estáticos.

## Limpieza física controlada
Cuatro raíces históricas BL05/BL06 en TEMP se archivaron en el repositorio privado de evidencias, verificando rutas canónicas, ausencia de enlaces y procesos node/postgres que las utilicen. No se perdió evidencia ni se borraron clones sin inventario. No quedaron directorios de clústeres BL04 del runner; sus recibos verifican teardown. PostgreSQL compartido5432, POC y workspace histórico quedan protegidos. Inventario y comprobación antes/después: PRIVATE/CLEANUP-INVENTORY.json y CLEANUP-RESULTS.json.

## Primera comprobación real de empaquetado — CI 48143981188
El build Docker detectó caché de scripts/exec/.build-cache.json heredada del build del host: todas las compilaciones aparecieron como skip, pero apps/api/dist no existía en la imagen. No se ejecutaron las suites API/E2E de esta corrida. Corrección: excluir caché e incremental del contexto, forzar el build de imagen y comprobar hash/presencia de outputs en el runner también para uso local. Se amplía únicamente Criterio2 de runner.test para reproducir la eliminación del compilado con fuente intacta. Además se hacen explícitas en Compose las claves HMAC del acceso institucional, ya requeridas por el flujo vigente. README actualizado al contrato real de instalación. Los 106 casos focales permanecen cerrados; no se reejecutan por este ajuste de empaquetado.

Regresión de caché PASS: runner.test.cjs completo, sin omisiones, PostgreSQL efímero cerrado; reproduce compilado ausente y lo reconstruye idéntico, mantiene reutilización cuando fuente y outputs coinciden. Primer intento falló solo por exigir un número literal de espacios en stdout; se corrigió esa aserción sin debilitar la igualdad binaria del artefacto. Recibo privado: cache-regression-final.log.

## CI 48145331774 — imagen compilada y gate de migración
La imagen ya se construye desde cero. El arranque se detuvo en el gate operativo explícito de la migración 0130 (base llamada daniela, sin la opción de sesión); cleanup Docker VERIFIED. Se reutiliza el gate existente en la URL de migración del único clúster sintético creado vacío por el smoke y se documenta el procedimiento de instalación. No se modifica ninguna migración ni se desactivan sus comprobaciones de ciphertext/consumidores. Las suites funcionales no comenzaron en esta corrida.

## CI 48146549330 — arranque y worker comprobados
PASS: imagen real, migraciones, provisión, guards, APIs healthy, filesystem y worker consumiendo notify una vez sin correo. El fallo posterior fue del orden de restart del controlador: API y plataforma se reiniciaban simultáneamente aunque comparten namespace de red. Se cambia a stop plataforma → restart API → ready → start plataforma → ready, y worker aparte. No cambia código de producto ni evaluadores. Cleanup VERIFIED. Aún no corrieron las suites completas en este intento.

## Cierre integrado definitivo — CI 48147460249
262/262 archivos de API/dominio PASS, cero fallos/omisiones/timeouts. 254/254 casos E2E en 51 specs PASS, cero omisiones, xfail, faltantes o reintentos; correspondencia exacta con la selección congelada. Node22.23.5, Linux, PostgreSQL18 propio. Contenedor: seis comprobaciones PASS, incluidos worker real, reinicio y restauración en otro clúster; limpieza VERIFIED. Imagen sha256:5741553cacebbbc1b3c73732c85e779efa91629a22a25fe47b30ef96292dfeb6. Recibo público estructurado: ../evidence/2026-12-08/CI-FINAL-48147460249.json.

PR1 backend integrado como 8b4a778, mismo árbol que el candidato 7db8025 y el merge sintético probado bce69f7. Frontend ca67691 y Ruwa 4c82dc3 ya alcanzables desde main con checks verdes. El run push 48151978857 repite el mismo árbol: se cancela explícitamente, no se cuenta como PASS ni se usa para ocultar fallos. La finalización documental mantiene el check requerido sin programar suites de producto.

Tres clones recuperados directamente de GitHub, fsck PASS, gitlink y locks exactos, árboles limpios. Hashes de Git blob se separan de los bytes CRLF del checkout Windows. Se completan los títulos sucesores explícitos del catálogo utilizando los recibos conservados. Ninguna prueba de regresión se elimina para reducir el contador. No LIVE, correo real, despliegue ni escritura a PostgreSQL compartido.
