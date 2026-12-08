# Recuperación, consolidación y estabilización de Daniela y Ruwa
Revisión: **2026-12-08, America/Bogota**. Estado: **plan actualizado; baseline aún abierta**.

Este es el plan vigente de cierre, en el repositorio canónico del backend. Sustituye las instrucciones pendientes contradictorias de los planes BL/RCE anteriores; sus resultados históricos y aprobaciones se conservan. Órdenes: [RECOVERY-tasks.jsonl](RECOVERY-tasks.jsonl). Estado y siguiente acción: [EXECUTION-INDEX.json](EXECUTION-INDEX.json). Esta revisión reordena el trabajo pendiente para cerrar los 99 casos E2E fallidos y los 7 sin resultado antes del empaquetado y la limpieza. Ejecución autorizada el 8 de diciembre: consolidar lo probado en commits, depurar pruebas y corregir pendientes hasta cierre; sin llamadas LIVE ni correo real.

## 0. Prioridad vigente: resolver los casos y cerrar la baseline

El objetivo de entrega es una versión que supere los checks vigentes de CI sobre el contenido final, con los errores originales explicados y resueltos, pruebas fieles a los requisitos aprobados y paridad de fuente/artefacto/runtime. No se cierra la baseline por cantidad de lotes terminados.

El [registro por caso](E2E-CASE-LEDGER.json) contiene **99 fallos originales identificados por spec, título, ordinal y línea del log**, más **7 obligaciones sin resultado final** en authoring-ui. Los 27 son archivos/specs con fallos, no otro conjunto de 27 defectos. La cifra 128 no se obtiene del recibo CI verificado; no se inventa una correspondencia ni se usa como denominador de cierre.

Antecedente de la revisión documental (ya conciliado en RCE07a): se encontraron **36 de los 99 con coincidencia exacta de spec/proyecto/título en recibos locales PASS posteriores**, incluidos los 28 HYBRID. Otros 63 no tienen esa coincidencia directa; entre ellos puede haber pruebas renombradas. Estas coincidencias se registran como candidatas: RCE07a revisó aserciones, entradas y cambios posteriores y acreditó las transferencias registradas en el ledger. Por ello, «99 pendientes de conciliación» no significa «99 siguen fallando hoy», y tampoco «ningún caso se corrigió». La comunicación anterior no distinguía estos estados.

Secuencia ya ejecutada: **RCE07a → RCE06t/RCE07b**. Cierre focal: 106/106; siguiente gate vigente: RCE05b (imagen y runtime), seguido de limpieza/paridad/CI. Se adelantan estas dos tareas existentes; en ese corte quedaban **9 lotes**, sin crear 99 tareas ni reabrir los 13 lotes completados. El saldo vigente se obtiene de EXECUTION-INDEX.json y del ledger; esta cifra histórica no se usa como pendiente actual. Se conserva el resultado de RCE03/RCE04 y se usa para reducir las ejecuciones necesarias. RCE05a, RCE05b y la depuración amplia esperan el gate de cierre por caso. El teardown normal de recursos propios de una prueba sigue siendo obligatorio.

### Registro y estados de cierre por caso

- Identidad histórica inmutable: runId, spec, proyecto, ordinal, título completo, ubicación del log y hash de la fuente. Un título renombrado requiere relación predecessor/successor explícita y comparación de obligaciones. Los siete sin resultado no se marcan skipped ni nunca iniciados; sus títulos se resuelven desde el código del corte CI y su orden de colección.
- Diagnóstico: causa comprobada o pendiente, requisito vigente, archivo/símbolo exacto, consumidores y evidencia. Distinguir producto, contrato/fixture/oráculo/selector de prueba, entorno e interrupción. No asumir que todo es error de prueba.
- Ejecución: REUSE_VALIDATED, RUN_FOCAL o SUCCESSOR_REQUIRED, con comando/selector exacto, huella de entradas, recibo y estado de limpieza. Reutilizar PASS exige cubrir las mismas obligaciones y justificar la equivalencia de fuente, fixtures y entorno; igualdad de título sola no basta.
- Estados actuales: OPEN_RECONCILIATION, READY_TO_RUN, OPEN_FAIL, BLOCKED_ENV, INTERRUPTED, VERIFIED_PASS, REPLACED_VERIFIED o RETIRED_APPROVED_SCOPE. Los tres últimos son terminales; RETIRED no suma PASS. Un fallo de producto requerido no puede retirarse ni cerrarse por skip/xfail.
- Antes de cada siguiente grupo, actualizar en índice y recibo: fallos originales cerrados/verificados/retirados/abiertos, los siete sin resultado por separado, candidatos a reutilizar y nuevos fallos detectados. Invariantes: 99 = cerrados + abiertos de la cohorte de fallos; 7 = cerrados + abiertos sin resultado. Cada transición terminal exige evidencia; no inferir cierre de hermanos por un representante exitoso.

### Condiciones de avance

1. RCE07a concilia los 106 registros y emite selección exacta; no repite suites. Empieza por los 36 con recibos y los renombrados de RCE04 para aprovechar el trabajo realizado.
2. RCE07b corrige por causa compartida y verifica cada obligación restante. Un fix de fixture se propaga a los consumidores originales que fallaron; mantener las aserciones de seguridad, persistencia, interfaz y lógica de negocio. No usar sleeps, timeouts mayores o HTTP amplios para fabricar PASS.
3. RCE06t trabaja desde RCE07a en el mismo ciclo por grupo que RCE07b: se actualizan o retiran pruebas obsoletas justificadas antes de volver a ejecutarlas. Solo con cero obligaciones abiertas y cero regresiones nuevas requeridas se habilita RCE05. Los cierres focales pueden ser locales; la paridad Linux/CI permanece como gate distinto, obligatorio para la entrega final.
4. RCE07c ejecuta una validación integrada del catálogo E2E activo sobre el candidato final, en Linux con la misma toolchain y configuración de CI. El punto de partida es el catálogo de 51 specs/254 casos; altas, reemplazos y retiradas justificadas se contabilizan. La corrida integrada se justifica por los 27 specs históricamente fallidos, los cambios compartidos de harness y la paridad Linux no demostrada. Se hace una vez tras estabilizar; una repetición requiere delta o fallo documentado.
5. RCE08a publica la rama candidata después de los gates locales. Los checks obligatorios de GitHub del árbol final deben pasar antes del merge/tag de baseline. Si fallan, queda abierta y se corrige la causa con la evidencia del caso; no se ignora CI ni se ejecuta Azure para validar.

## 1. Dictamen: por qué aparecieron fallos después de aprobar pruebas

No se ha demostrado pérdida del trabajo aprobado en los cortes comparados. La paridad histórica, la integración de las ramas y la igualdad del árbol del candidato con el probado en CI acreditan conservación del código examinado. No bastan para afirmar cobertura total, ausencia de reversiones posteriores ni paridad del entorno en ejecución: esas tres propiedades se verifican por separado.

El problema de proceso fue tratar como equivalentes pruebas de distintos cortes, subconjuntos y entornos. Además, algunas correcciones se aplicaron a un recorrido sin actualizar los fixtures compartidos ni todos sus consumidores; al empaquetar se perdieron datos necesarios en una fixture, y el harness incorporó supuestos Windows que fallaron en Ubuntu. Los documentos quedaron por detrás del código y conservaron instrucciones incompatibles de repetir suites frente a reutilizar evidencia. La responsabilidad de corregir ese proceso es parte de este cierre; no se exige al usuario volver a aprobar funciones ya aprobadas.

La tabla siguiente describe la corrida original. Los fixes y pases posteriores se conservan en los recibos RCE03/RCE04; su transferibilidad por caso se revisa en RCE07a.

| Causa | Evidencia comprobada | Qué debe cambiar |
|---|---|---|
| Cobertura histórica extrapolada | MT99, IA03b3, R4 y RC probaron subconjuntos o cortes diferentes. Enumerar 254 casos nunca equivalió a ejecutarlos. | Recibo por caso/corte y decisión de transferencia, sin sumar contadores de corridas distintas. |
| Corrección incorporada, propagación incompleta | e237e51 contiene la espera de contexto de P13-06; R4 y CI la aprueban. workshop-ai-authoring, authoring-page-context y workshop-lifecycle siguen sin ese delta desde 71d6555. | Cada fix compartido registra consumidores y verifica su adaptación; no reimplementar P13. Los 22 fallos de reapertura siguen siendo una hipótesis de contexto hasta reproducirlos. |
| Fixture perdió parte del contrato al sanearse | Los 28 replay híbridos carecen de actual; el spec lo compara antes de comprobar recarga. Los 28 resultados recibidos coinciden con expected, pero las comprobaciones posteriores no se ejecutaron. | Recuperar el dato de evidencia verificable y validar esquema/procedencia del fixture antes de arrancar navegador; nunca copiar expected como supuesto resultado histórico. |
| Contrato vigente distinto del esperado en pruebas | AC06/07 envían message donde el endpoint estricto admite studentMessage/intent. admin-crud espera edición institucional de credenciales retirada por requisito aprobado. | Actualizar pruebas preservando intención y controles negativos; no revertir la seguridad ni aceptar cualquier HTTP. |
| Aislamiento de test distinto al contrato de plataforma | Setup E2E crea tablas en un esquema aislado; assertPlatformDbRole comprueba public.users/tenants/rate_limits. | Preparación desechable fiel al contrato institucional, conservando el guard de privilegios. |
| Entorno Windows/Ubuntu no equivalente | Sufijos .exe y socket PG ya corregidos. HOME/XDG ausentes y PATH Windows en Linux siguen pendientes. | Un constructor de entorno con pruebas de portabilidad y smoke previo, sin permitir credenciales, shell o conexiones externas. |
| Evidencia insuficiente de fallos | trace:on-first-retry con retries=0; CI sin artifacts; timeout externo corta authoring-ui a 900 s. | Salida incremental por caso/spec, trazas retenidas y cleanup que preserve la causa original. |
| Estado documental atrasado | Manifiesto preliminar y órdenes BL conservan refs/estados previos; RCE03+ aún figuran planificadas pese a evidencias parciales posteriores. | Un índice actual y gates separados; importar recibos y deltas antes de ejecutar, sin convertir progreso parcial en PASS. |

Los 99 fallos E2E son resultados de casos, no 99 defectos independientes ni 99 regresiones de producto. Tampoco se presume que todos sean errores de pruebas: los fallos de estado, persistencia, autorización y recuperación sin raíz demostrada permanecen abiertos.

## 2. Corte vigente y evidencia que se conserva

| Componente/ejecución | Identidad/resultado |
|---|---|
| Backend candidato | b28d98d4abd35130f0127dcc124c3fc843ba4031, codex/recovery-20261207-backend |
| Frontend del gitlink mockup | b7852360ff60311c13a9406b62e3d46e54816587 |
| Ruwa candidato del recibo de cierre | 4c82dc3ad378a64ee9e7cd86ed5238b709c62100 |
| CI backend | [47995403908](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/47995403908) |
| Checkout de CI | a6b914b8eac3ce1d602c7f54defb273652ccbf41, merge sintético del PR |
| Árbol común CI/candidato | 4d6fa3d65698131bdddc5b700aed445df08b008e |
| ZIP recibido SHA-256 | D099B71DDF4912CBFEDF6B5F6440AA0084D945D6D005E235F086A488A4FC181E |
| API/dominio | 262 archivos/scripts PASS = 220 apps/api + 42 packages; cero fail/skip/timeout |
| E2E | 51 specs: 24 PASS, 27 FAIL. 254 casos programados: 148 PASS, 99 FAIL, 7 sin resultado final |
| authoring-ui | Terminación externa a 900 s; los siete sin resultado no se consideran automáticamente nunca iniciados |
| Artefacto Docker | No ejecutado en esa corrida; no hay smoke de contenedor acreditado |
| CI frontend/Ruwa | Recibos previos 47991490128 / 47991499373 PASS; revalidar únicamente si cambia su huella |
| Controles remotos | Recibo previo de protección de main en los tres repos: checks requeridos, up-to-date y sin force/delete. Verificar solo delta al entregar. |

La equivalencia del árbol permite reutilizar la evidencia backend aunque el SHA de merge sea diferente. Los números 239/239, 219, 64/64 y 73/73 de informes anteriores conservan su unidad y fecha: paridad de archivos, catálogo histórico o tareas MT; no reemplazan estos contadores.

Evidencia de entrada: [R4](../evidence/2026-12-07/BL-06/R4-targeted-regression.md), [trazabilidad histórica](../BASELINE-TRACEABILITY.json), [mapa de empaquetado](../BASELINE-PACKAGING-MAP.json) y [catálogo](../BASELINE-TEST-CATALOG.json). El expediente privado log-review-20261208 conserva RESULTS.md, E2E-INVENTORY.json/md y REVIEW-MANIFEST.json. Su localización se mantiene en el índice local, sin publicar logs crudos, secretos ni backups. Se reutiliza este inventario agregado. Esta revisión necesitó una extracción acotada de las 99 líneas finales fallidas del log ya extraído, porque el inventario solo contenía totales por spec; su resultado se conserva en E2E-CASE-LEDGER para no repetir esa lectura.

## 3. Secuencia de cierre con prioridad en los fallos

| Orden | Tareas existentes | Resultado que permite continuar |
|---|---|---|
| Completado | RCE00a–RCE02c y RCE03b/03a/03c/04a/04b/04c | 13 recibos conservados. Los pases focales son evidencia para conciliar; no equivalen a todo el catálogo verde. |
| 1 | **RCE07a** | Identidad y diagnóstico de 99 + 7; transferencia válida de recibos existentes y comandos de los casos aún pendientes. |
| 2 | **RCE07b** | Correcciones y pruebas por causa; cero obligaciones históricas abiertas y cero regresiones requeridas nuevas. |
| 3 | RCE06t | Catálogo depurado con cobertura preservada; retirada justificada y reversible, nunca para ocultar fallos. |
| 4 | RCE05a → RCE05b | Contrato de instalación y artefacto ejecutable construidos sobre código estabilizado. |
| 5 | RCE06a → RCE06b | Inventario, preservación y limpieza controlada; evidencia por caso preservada fuera de los recursos eliminados. |
| 6 | RCE07c | Validación E2E integrada final Linux, recuperación y paridad fuente/imagen/runtime. |
| 7 | RCE08a | Commits/refs exactos, CI remoto verde, baseline versionada, recuperable y cerrada. |

Se conservan 22 IDs: 13 completados y 9 pendientes. Se preservan las 6 filas completas del JSONL activo y las 7 históricas del archivo archivado, sin modificarlas. El catálogo efectivo tiene 22 IDs; el JSONL activo contiene 15 filas (6 completas y 9 pendientes), no 22. Los cuatro bloques son agrupadores: el bloque 2 ahora incluye RCE07a/07b para cerrar el resultado global; el bloque 3 espera ese gate; el bloque 4 conserva RCE07c/08a. El orden autorizado es executionOrder del índice, no el número lexical del ID.

RCE03b resolvió observabilidad del runner; RCE03a estabilizó entorno y cleanup; RCE03c introdujo preflight; RCE04a/04b/04c corrigieron recorridos y fixtures. Los detalles y recibos siguientes se conservan. RCE04c cerró 35 casos focales únicos y los nueve clústeres efímeros limpiaron correctamente. El resultado histórico CI sigue inmutable en su recibo, mientras el estado vigente se actualizará por caso en E2E-CASE-LEDGER e índice. No se vuelve a ejecutar RCE03/RCE04 por haber cambiado el orden del plan.

### RCE03c — preflight y contrato de fixtures (8 de diciembre de 2026)

U5 y U1 pasaron en una ejecución protegida: 2 targets PASS, 0 fallidos/omitidos/timeouts; el clúster PostgreSQL efímero aplicó 133 migraciones y se cerró verificado. Durante el ajuste se hicieron siete ejecuciones focales protegidas: las tres iniciales detectaron expectativas incorrectas en negativos sintéticos; las cuatro siguientes pasaron consecutivamente, y todos los clústeres efímeros quedaron cerrados. El fixture sintético cubre contrato válido, falta de `actual`, IDs, resultados, replies y hashes UTF-8/LF. El E2E HYBRID se ejecutó solo en modo preflight y quedó `BLOCKED` antes de build, Chromium o PostgreSQL; `ACTUAL_MISSING` agrupaba los 28 IDs en ese punto. El manifiesto `fixtureSha256` coincidía tras normalizar CRLF a LF; no se alteraron corpus ni replay. Una selección mixta bloquea HYBRID de forma aislada y deja ejecutables las familias sanas. **Resolución posterior RCE04c:** se recuperó `evidence/CB03C-HYBRID/eh03a.json` desde las dos copias preservadas en el workspace; ambas tienen SHA-256 `b7c86241f4cefa23a3a6a27a72682fa34b8e3ac35f10c32cf1fcb44fbf18a62b`. El replay recibió 28 `actual` por coincidencia exacta de `id`, sin derivar de `expected`; el hash de replay UTF-8/LF es `c13ea32b708d54b7b3b8a2870386b0c395caa71f124f41ddbf246e494bc6e2ea`. E14a/E14b aprobaron los consumidores HYBRID. No se repitieron suites API ni las 51 specs E2E históricas. Evidencia de bloqueo inicial: [RCE03c-preflight-fixtures](../evidence/2026-12-08/RCE03c-preflight-fixtures.md), recibo [preflight HYBRID](../evidence/2026-12-08/RCE03c-preflight-HYBRID.json) y [resultados focales](../evidence/2026-12-08/RCE03c-focal-results.json); resolución: [RCE04c contratos/residuales](../evidence/2026-12-08/RCE04c-contracts-residuals.md).
### RCE04a — reabrir borrador y recuperar diagnóstico (8 de diciembre de 2026)

E01 y E02 pasaron (2/2) con `scripts/exec/run-e2e.cjs`, en Chromium y PostgreSQL efímero; cleanup `verified-by-withCluster`. El GET de `generation/latest` respondía 200 pero la vista podía perder la recuperación por invalidación del epoch del contexto del creador; además, la reapertura esperaba una carga opcional de fuentes antes de mostrar el estado guardado. `recoverLatestAuthoringOperation` ahora acepta la respuesta únicamente si siguen coincidiendo el ID del borrador y la clave completa del contexto (tenant, usuario, periodo, offering, sección y borrador), incluso si cambió el epoch; `openAuthoringDraft` abre la vista e inicia la recuperación antes de esperar fuentes opcionales. El fixture espera a `loadTeacherTutorContext()` antes de sembrar la sección sintética, eliminando la carrera entre el montaje y el contexto E2E. E01 verificó progreso persistido 1/3 y reanudación desde Q2 sin duplicar Q1/Q2; E02 verificó que `retry-design` conserva editor, evidencia y límites después de recargar, con publicación no ejecutada. Los 409 de hash/revisión incorrectos son respuestas negativas esperadas cubiertas por aserciones. Se reutilizaron los controles existentes; no se modificó la política de publicación ni se relajaron permisos. No se repitieron los otros 51 specs. Evidencia: [RCE04a autoría](../evidence/2026-12-08/RCE04a-authoring-reopen.md). **Siguiente lote al cierre de RCE04b: RCE04c.**

### RCE04b — evaluación, revisión docente e idempotencia (8 de diciembre de 2026)

E08 y E09 pasaron (2/2), y se ejecutaron solo los dos consumidores del helper de ciclo que cambió: E11 y E12 (2/2). Total focal: 4/4 PASS, Chromium y PostgreSQL efímero; todos los clústeres cerraron con `verified-by-withCluster`. E09 probó sesión real, modificación con `expectedRevision` exacta, publicación, evento de auditoría y la misma nota visible al estudiante tras recarga. Tras una modificación, el estado `MODIFIED` ya cumple la decisión docente; publicar es la acción siguiente y no se exige una aprobación redundante. E08 consumió el evento final del outbox y lo reprodujo en un segundo proceso Node con PID distinto; una evaluación y dos runs legítimos permanecieron estables antes/después del replay, que se reconoció como `replayed: true`.

El flujo reveló un defecto real: el ID derivado `prof_${studentId}_${sectionId}` podía superar `varchar(64)` durante publicación. `update-learning-profile.ts` mantiene el ID histórico cuando cabe y genera uno SHA-256 determinista acotado cuando lo supera; E09 verifica el perfil tras publicar. En los consumidores CT12/U42 se completaron los fixtures requeridos por el contrato vigente: historial explícito en `section_teacher_assignments` y `MATH_TRACE_DIR` dentro de temporal propio. Sin este directorio, la ruta de trazas intentaba aplicar ACL a una carpeta ajena a la raíz desechable; el guard bloqueaba el subproceso PowerShell y la bandeja no cargaba su `Promise.all`. La solución acota el fixture y limpia el temporal; no amplía la allowlist ni cambia autorización de producto. E11/E12 pasaron después del ajuste. E10/E13 no se repitieron: no consumen el helper modificado y el caso E09 ya cubre la publicación y lectura de nota del estudiante.

Comandos y fingerprints, detalle de fallos focales intermedios y recibos: [RCE04b evaluación/revisión](../evidence/2026-12-08/RCE04b-evaluation-review-restart.md). No se reejecutó la suite histórica de 51 specs, no hubo llamadas LIVE ni correos reales, y no se publicó en la demo. El gate E2E agregado histórico conserva sus 27 fallos y 7 casos sin resultado hasta resolver las familias pendientes; este PASS focal no lo sobreescribe. **Siguiente lote al cierre de RCE04b: RCE04c; cerrado según el recibo siguiente.**

### RCE04c — contratos y fixtures residuales (8 de diciembre de 2026)

RCE04c cerró con 35 casos E2E únicos PASS: E14b cubrió 28 respuestas HYBRID y E15–E21 cubrieron siete contratos/consumidores; E14a añadió tres casos representativos que se solapan con E14b. Los nueve recibos registran `cleanupState: verified-by-withCluster` y cero fallos de limpieza. Se restauró `results[].actual` por ID exacto desde una fuente sintética con hash verificado; los requests y el corpus quedaron intactos. E14b también cubrió el rechazo recuperable de una salida truncada del proveedor simulado.

El lote detectó correcciones necesarias en vez de errores de infraestructura: el inicio de tutor no declaraba un esquema estricto de cuerpo; AC06 usaba el campo legado incorrecto, un fixture de pregunta con forma incompatible y carecía de configuración local de proveedor; EH06 validaba `status` en el snapshot fuente aunque ese campo no existe, lo que provocaba además que un retry golpeara inserts de seed no idempotentes; el helper de login E21 omitía el paso actual de acceso institucional por correo. Se corrigió el esquema del endpoint, se alinearon fixtures/helpers con los contratos vigentes, se hizo idempotente el setup de referencias E2E y se aisló el destino de salida HYBRID para proteger los fixtures de origen. No se cambió `assertPlatformDbRole` ni se habilitaron campos de privilegio.

En E17 hubo tres corridas iniciales fallidas por desajustes del harness/fixture/payload; quedaron diagnosticadas y la cuarta pasó. E19 reutilizó la evidencia CI vigente de `mt-ai-authority.spec.js` (2/2) y ejecutó solo `CONFIG-7`; no se repitieron pruebas cuya dependencia no cambió. Detalle, recibos, hashes y decisiones: [RCE04c contratos/residuales](../evidence/2026-12-08/RCE04c-contracts-residuals.md). No hubo llamadas LIVE, correos reales ni publicación. **Siguiente lote en aquel corte: RCE05a; sustituido por RCE07a en la revisión §0.** El cierre global queda sujeto al registro por caso, no al contador histórico.

## 4. Integridad: cambio aprobado → fuente → prueba → artefacto

Ampliar los índices existentes; no crear un inventario paralelo de todo el proyecto. Una fila por cambio aprobado o fix posterior:

`changeId, requirementId, approvalRef, repository, effectivePaths, originalCommit, incorporatedCommit, candidateTree, sourceHashes, disposition, predecessor, successor, receiptRefs, testIds, fixtureFingerprint, environmentFingerprint, artifactDigest, verificationStatus`.

Separar tres estados: **aprobación funcional**, **incorporación en código** y **verificación efectiva**. Un archivo presente o un commit antecesor no demuestra que su contenido no haya sido revertido después. Comprobar el delta efectivo y sus sucesores. No volver a preguntar por aprobaciones existentes; si falta una referencia, recuperar los índices conocidos y declarar la brecha documental.

Disposiciones de integridad: INCORPORATED, EQUIVALENT_IMPLEMENTATION, MISSING_CONFIRMED, UNRESOLVED. No usar MISSING por una ruta renombrada sin resolverla. Un fix repetido exige primero buscar el commit, la prueba que lo protegía y sus consumidores. Registrar una de: fix perdido/revertido, fix presente pero parcial, contrato/fixture obsoleto, entorno nuevo, defecto de producto o incierto.

Ejemplo reutilizable: P13-06 → R4 causa/recibo → e237e51 contenido en b28d98d4 → espera catálogo/sección → CI integrado PASS. Los 22 fallos de otros recorridos no reabren esta aprobación ni justifican borrar sus botones.

RCE03b importa los recibos posteriores a RCE02c y produce la vista actual, sin volver a ejecutar RCE01. La matriz histórica permanece inmutable; las nuevas filas referencian sus predecesoras.

## 5. Pruebas: selección, vigencia y retirada

### Puerta previa a cualquier ejecución

Registrar: caso, candidato, recibo anterior, diferencia relevante, dependencias/consumidores, entorno, decisión y motivo. Decisiones: REUSE, RUN_FOCAL, RUN_INTEGRATION o RUN_SUITE_JUSTIFIED. No ejecutar una suite para recuperar un mensaje perdido ni para actualizar un estado documental.

| Delta | Acción |
|---|---|
| Solo documentación | Validar JSONL, referencias, DAG, hashes y diff; no ejecutar pruebas de producto. CI debe reconocer este alcance sin falsear el check requerido. |
| Fixture/selector local | Reproducir un caso representativo y luego sus consumidores. Mantener todas las obligaciones del requisito. |
| Endpoint/contrato | Focal de contrato + consumidores y negativos; no cambiar códigos esperados sin revisar significado. |
| Helper compartido, auth, RLS o migraciones | Determinar dependencias afectadas; ampliar cobertura y justificar integración final. |
| Runtime/lockfile/build/entorno | Verificar configuración y empaquetado primero. Si las entradas relevantes de API permanecen iguales, conservar sus PASS con equivalencia demostrada; no suponerla por fuente idéntica. |
| Fallo conocido sin delta | Mantenerlo abierto usando el diagnóstico; repetir solo para probar una hipótesis nueva o verificar el arreglo. |

Una modificación HOME/XDG del navegador no ordena por sí sola repetir 262 archivos API; modificar pool, esquema o autorización sí puede invalidar sus consumidores. Tras estabilizar habrá **una validación integrada final del catálogo E2E activo que ejecutará CI**, en RCE07c, con selección congelada y los 51 specs históricos como referencia de inventario; no se relanza por cada commit documental. Una ejecución completa adicional requiere nuevo delta material o evidencia contradictoria explícita.

### Depuración durante la corrección: RCE06t

| Disposición | Condición |
|---|---|
| KEEP | Requisito y oráculo vigentes, aporta cobertura útil. |
| UPDATE | Entrada, preparación, selector o contrato cambió legítimamente; conserva la misma protección. |
| REPLACE | Sucesor probado cubre cada obligación y riesgo del anterior, incluyendo negativos, UI y persistencia cuando corresponda. |
| RETIRE | Comportamiento retirado por decisión previa o duplicidad demostrada sin cobertura única. |

Antes de retirar: ID estable, requisito, aserciones/obligaciones, motivo, sucesor o decisión de alcance, recibo del sucesor sobre el candidato, referencias de CI/package/scripts y diff. No equivalen UPDATE y RETIRE: los 28 híbridos requieren reparar fixture, no eliminar pruebas; el guard de plataforma permanece. El antiguo editor institucional de claves se sustituye por checks de lectura y gestión exclusiva de superadmin.

Para REPLACE o duplicidad se exige sucesor con cobertura equivalente y PASS verificable. Para RETIRE por comportamiento oficialmente eliminado se exige la decisión previa, comprobar que no queda obligación vigente y reconciliar consumidores; no se inventa un sucesor para una función que ya no existe en el alcance.

Reconciliar: **catálogo inicial + altas − retiradas = catálogo activo**. Informar PASS, FAIL, interrumpido, skipped, sin resultado, REPLACED y RETIRED por separado. Una retirada no cuenta como PASS. Una API no reemplaza automáticamente un E2E que prueba DOM, sesión o recarga. El número de casos no es una meta a mantener ni reducir artificialmente.

La retirada se hace dentro del grupo corregido, en commit separado y reversible después de verificar cobertura equivalente o eliminación aprobada del requisito; conservar recibos históricos. No se exige reparar primero el test obsoleto. Los casos con causa desconocida o funcionalidad requerida que aún falla no se pueden retirar para cerrar.

### Casos con brechas de intención

AC10 debe reiniciar realmente el proceso propio y verificar una sola evaluación persistida; dos POST no prueban resiliencia. AC11 debe preparar revisión real, comprobar publicación, auditoría y vista de estudiante; aceptar 404 no prueba ese flujo. Corregir estos oráculos es cerrar una brecha de cobertura, no volver a implementar la función.

## 6. Entorno, evidencia y limpieza

Reutilizar baseline-environment.cjs, baseline-egress-guard.cjs, run-disposable-tests.cjs, run-e2e.cjs, fixtures globales, ops/backup.cjs y ops/restore.cjs. No incorporar otro framework.

Preflight: Node y locks fijados, binarios PG por plataforma, puerto dinámico no 5432, URLs idénticas, esquema/roles correctos, HOME/XDG y raíz Chromium coherentes, rutas absolutas, transporte local, IA simulada y SMTP sin credenciales. Verificar el guard con controles negativos; no ampliar allowlists a HOME/tmp ni permitir shell para arreglar CI.

Evidencia: runId único, SHA/árbol/gitlink, selección y huellas, resultado incremental por caso, logs saneados, trace en fallo aunque retries=0, capturas fuera de fuentes y subida CI aun con error. Un fallo de teardown no oculta el inicial. Un timeout conserva resultados y verifica que no queden procesos propios; no se eleva el límite de 900 s como sustituto del diagnóstico.

**Limpieza posterior a estabilidad y preservación**:

1. Inventariar rutas, bases, esquemas, roles, procesos, configuraciones, scripts, outputs y dependencias. Clasificar KEEP, ARCHIVE, DELETE_OWNED, UNRESOLVED; incluir owner lógico y del SO, nonce, host, puerto, PID, data directory y referencias.
2. Excluir siempre datos POC, bases de aplicación, PostgreSQL compartido de 5432, claves, fuentes aprobadas, backups necesarios y evidencias únicas. Una base llamada test o disposable no autoriza borrarla.
3. Preservar recibos y manifiestos fuera del destino. Si contiene datos que deban conservarse, comprobar restauración antes de cualquier borrado; un git bundle no respalda DB, claves o untracked.
4. Reutilizar assertCleanupTarget/stopAndRemove y el teardown de schemas. Sin postmaster.pid, verificar igualmente ausencia del PID del manifiesto y del listener; identidad incierta, permisos insuficientes o enlace simbólico → conservar y registrar, nunca borrar a ciegas.
5. Eliminar solo el inventario exacto aprobado como desechable. Verificar rutas finales dentro de la raíz propia y evitar borrado por prefijo, antigüedad, git clean o GC global.
6. Retirar scripts/configuraciones obsoletos con sustituto y búsqueda de consumidores; actualizar package/workflow/runbook en el mismo sublote. No borrar migraciones aplicadas ni recibos históricos.
7. Registrar antes/después, rollback y comprobación de recursos activos. Un recurso no identificado queda explicitamente pendiente; no ocultarlo para afirmar ambiente limpio.

No se exige disponibilidad de producción: no existe. Las pruebas son de desarrollo/QA. La configuración real de la POC se verifica por separado; jamás afirmar que el smoke sintético valida datos o procesos reales.

## 7. Paridad local, Git y despliegue

| Nivel | Evidencia mínima de cierre |
|---|---|
| Fuente local | Repos B/F/R limpios; cambios incorporados y efectivos; gitlink F exacto; locks/migraciones con hash. |
| GitHub | Commits alcanzables en refs previstas, checks sobre el contenido final, ramas protegidas según recibo; tags inmutables. Comparar delta desde merge-base, no inferir pérdida por diff entre extremos divergentes. |
| Build/imagen | Instalación limpia desde Git con submódulo, sin AgenteTT, OneDrive, .env, dist o TEMP heredados; manifiesto y digest de imagen. |
| Runtime | Imagen/artefacto construido realmente arrancado, API institucional, API global, workers y storage previstos; health/readiness y atestación existente runtime-attestation.ts. |
| Datos | Versión PostgreSQL objetivo declarada, migraciones/roles/RLS/flags compatibles, persistencia tras reinicio, restauración sintética comprobada. |
| Flujos | Login y aislamiento, borrador/edición/recarga/aprobación, tutor/evaluación y recuperación, administración/licencias; sin proveedores externos. |

Resolver PostgreSQL 16 de Compose frente a 18.x del ensayo antes de elegir el artefacto; no degradar datos existentes. Reutilizar Dockerfile y ci/verify-artifact.test.cjs, corrigiendo su alcance: AC02 inspecciona checkout, no filesystem de imagen; AC01–03 no acreditan AC04 ni arranque/worker. No denominar smoke de contenedor a una inspección estática.

Todo cambio posterior a RCE05b que afecte contenido, dependencias o arranque de la imagen invalida ese recibo de artefacto, aunque provenga de limpieza RCE06b o de un fix RCE07b. Antes de RCE07c hay que reconstruir y verificar el artefacto afectado y sus consumidores; no repetir los otros gates sin delta. Un cambio exclusivamente documental que no entra en la imagen no invalida el digest. Si la documentación sí se empaqueta, verificar el nuevo contenido y digest sin atribuirle un cambio funcional inexistente.

Un push no equivale a despliegue. Evitar disparar Azure como prueba sustitutiva; verificar triggers/gates antes de publicar. Las validaciones de este plan no usan proveedor LIVE, IdP externo ni correo real. La integración externa no ejercitada queda como límite, sin inventar PASS.

## 8. Criterios finitos de salida

**Gate de estabilidad previo a empaquetado y depuración**: RCE07a/RCE07b completos; los 99 fallos y 7 sin resultado tienen disposición terminal verificable por caso; cero abiertos/desconocidos/bloqueados/interrumpidos y cero regresiones nuevas requeridas. Un representante PASS no cierra todos los consumidores. RETIRED se informa aparte con decisión aprobada; una obligación vigente exige PASS del caso o sucesor equivalente.

**Gate final**:

- Cero cambios aprobados requeridos MISSING_CONFIRMED/UNRESOLVED y cero fixes sin incorporación comprobada; referencias faltantes se resuelven usando evidencia existente.
- Los 99 + 7 están conciliados por ID, con recibo y delta; el catálogo activo pasa la validación integrada final de RCE07c en Linux/CI. Cero FAIL/skip/timeout/xfail o ausencia de resultado requerida, sin pérdidas de cobertura ni contadores inflados por sumar corridas. Los 148 PASS históricos se revisan por impacto y se reutilizan en las fases focales; la corrida integrada final verifica la interacción del catálogo vigente.
- Paridad fuente, remoto, artefacto y runtime demostrada; instalación/restauración independientes del archivo histórico.
- Cleanup controlado acreditado, sin procesos propios huérfanos; recursos ajenos excluidos y pendientes explicados, sin exigir purga de datos necesarios.
- Manifiesto conjunto, runbooks, recibos saneados y tags recuperables. No secretos/PII/backups en repos públicos.
- Cierre de RCE08a y cumplimiento, mediante las tareas RCE, de los subgates heredados de BL06–11; no se modifican ni reabren sus snapshots históricos. El cierre no se decide por porcentaje de archivos verdes. Los subgates actuales PASS no se repiten por estado atrasado.
- No nuevos evolutivos hasta cerrar. No se exige garantía de cero defectos futuros: se exige este alcance concreto, trazable y reproducible.

Si una familia sigue fallando tras dos cambios focales sin evidencia nueva, detener parches sobre ella y revisar la hipótesis/arquitectura con datos. Esto no habilita un ciclo sin límite ni su retirada. Se puede avanzar en análisis independiente sin declarar cerrado el gate dependiente.

## 9. Prevención y reversión

Cada fix produce un registro único: fallo observado → causa → cambio → consumidores → prueba del caso original y negativos → commit → gitlink/artefacto → recibo sucesor. No cerrar solo por probar el archivo modificado si cambió una dependencia compartida.

Antes de siguiente lote/chat leer EXECUTION-INDEX, último recibo y delta. No releer miles de documentos. Después de cada grupo actualizar el índice y el saldo por caso; la publicación del candidato ocurre en RCE08a tras los gates locales y main/tag esperan CI verde. La aprobación funcional se hereda, la evidencia se vincula a huellas.

Reversión: commit inverso del sublote concreto, recreación de fixtures propios o restauración ensayada en destino independiente. Nunca reset hard, force push, cambio de tags ni downgrade SQL ciego. Preservar el estado fallido y el corregido.

Los cambios exclusivos de documentación se verifican por sintaxis, referencias, igualdad del árbol de producto y diff. No deben disparar una regresión de producto automática innecesaria. RCE03b implementó detección de alcance compatible con el check obligatorio: solo un diff no vacío compuesto enteramente por `docs/**` omite build y suites; cualquier cambio de código, tests, fixtures, lockfiles o workflow mantiene el gate.

## 10. Trazabilidad de esta revisión

- No se reabren las siete filas cerradas RCE00a–RCE02c; se conservan literalmente en JSONL.
- Se actualizan las tareas pendientes; RCE06t, ya incorporada, cubre depuración con criterios de no regresión.
- Los documentos origin/BASELINE-* y el manifiesto preliminar conservan su fecha y función de antecedente; este índice gobierna los pendientes.
- La entrada histórica en AgenteTT apunta aquí. Su JSONL es una copia generada de lectura; se edita solo la versión canónica del backend.
- El expediente privado plan-revision-20261208 conserva originales, hashes, validación documental y comparación de filas cerradas. No se ha ejecutado el plan en esta revisión.

<a id="luna-contrato"></a>
## 11. Contrato de ejecución breve para Luna 6

**Esta revisión conserva 22 lotes: 13 completados y 9 pendientes, reordenados por §0/§3.** No añade lotes. Durante la corrección se ejecutan solo pruebas focales justificadas; RCE07c reserva una validación integrada final en Linux sobre el candidato consolidado, sin repetirla por cada grupo. Cada pendiente contiene de 3 a 4 pasos internos con comprobación y reanudación; no son nuevos gates de aprobación. Perfil previsto: **Luna 6 / Muy Alto**. Es una preferencia de ejecución, no un cambio automático de modelo realizado por el documento.

### Entrada única y lectura mínima

1. Leer EXECUTION-INDEX.json, la fila nextTask del JSONL, el último checkpoint de esa tarea y el diff desde su inputFingerprint. Leer este contrato una vez por chat y solo las entradas de §12 citadas por la tarea.
2. Las secciones 1–10 son el diagnóstico de referencia; no releerlas, ni el ZIP, ni todo RESULTS.md en cada paso. Los símbolos de objects son puntos de entrada comprobados, no una orden de reanalizar el repositorio.
3. Antes de editar, declarar el objetivo del paso, objetos M/C/D, prueba seleccionada y resultado esperado. Un archivo R solo se promueve a M con causa reproducida, símbolo y consumidores registrados; un fallo distinto exige una ampliación explícita del checkpoint, no un parche oportunista.
4. Reutilizar un paso cerrado cuando entradas y outputs coinciden. Cuando cambien, invalidar únicamente ese paso y sus dependientes efectivos. Las siete filas históricas no se alteran ni se vuelven a ejecutar por actualización documental.
5. Al terminar el lote: recibo, índice y siguiente paso. No repetir el diagnóstico para redactar el informe.

Lectura de una sola orden, desde B (PowerShell; no ejecuta pruebas):

~~~powershell
$recoveryIndex = Get-Content -LiteralPath 'docs/release/recovery/EXECUTION-INDEX.json' -Raw | ConvertFrom-Json
Get-Content -LiteralPath 'docs/release/recovery/RECOVERY-tasks.jsonl' |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object id -eq $recoveryIndex.nextTask |
  ConvertTo-Json -Depth 30
~~~

### Rutas y formato de las órdenes

| Alias | Resolución en este entorno |
|---|---|
| B | C:/Users/Messi/.codex/worktrees/recovery-20261207/DanielaBackend |
| F | C:/Users/Messi/.codex/worktrees/recovery-20261207/danielaFrontEnd; comprobar igualdad con gitlink B/mockup antes de probar |
| R | C:/Users/Messi/.codex/worktrees/recovery-20261207/RuwaLanding |
| A | C:/Users/Messi/OneDrive/Documentos/ChatGPT/AgenteTT; archivo histórico de lectura, no fuente para construir |
| PRIVATE | C:/Users/Messi/.codex/baseline-audits/2026-12-07-recovery-close |

PRIVATE:FAILURE-LEDGER resuelve DanielaBackend/FAILURE-LEDGER.jsonl. El inventario CI está en log-review-20261208/E2E-INVENTORY.json. CLEANUP-INVENTORY.json y CLEANUP-RESULTS.json son salidas nuevas en PRIVATE, no entradas ya existentes. Los nuevos recibos de ejecución se guardarán en PRIVATE/execution/<runId>/<taskId>/; en Git solo índices y resúmenes saneados. Un clon/worktree nuevo se crea bajo C:/Users/Messi/.codex/worktrees/<nombre>/<repo>, rama codex/*, y se adjunta al chat con create_attachment; no reemplazar el checkout del usuario.

Las 13 órdenes completadas conservan literalmente su contenido; las 9 pendientes usan schemaVersion:2:

| Campo | Significado operativo |
|---|---|
| objective / scope | Resultado y frontera de intervención. |
| dependsOn / entry | Lotes cerrados necesarios y precondiciones específicas. prepareWith permite lectura previa, no saltar gates. |
| objects | Ruta exacta + símbolo/anchor. R: leer, M: modificar si necesario, C: crear si ausente/reutilizar si existe. D se permite únicamente tras inventario de retirada. C no significa que el archivo ya exista. |
| steps[].id / do / done | Acción verificable; clave estable taskId.stepId, con family cuando aplique. done es el punto de control, no una petición de aprobación adicional. |
| checks[].ref / when / assert | Referencia a §12; condición de ejecución y oráculo que debe mantenerse. No ejecutar todas las referencias si when es falso. |
| acceptance | Condiciones de cierre del lote; los controles comunes no se duplican en cada fila. |
| evidence.common=CP / extra | Checkpoint común definido abajo y recibos particulares. |
| parallel | locks excluyentes; prepareWith permite trabajo de lectura; writeWith solo el alcance anotado y sin archivos compartidos. |
| recovery / rollback | Reanudación del fallo e inversión del cambio puntual. Nunca reset hard, force push o borrado global. |

El JSONL es una orden para el agente, no un motor de workflows. No implementar un intérprete, framework, scheduler ni sistema distribuido de locks para ejecutarlo. Un coordinador y los checkpoints bastan.

### CP: evidencia mínima y continuidad

Un único state.json por lote/run, actualizado mediante archivo temporal y rename atómico; results.jsonl append-only para intentos/resultados. Campos mínimos:

~~~text
taskId, stepId, family?, state, inputFingerprint, exactTargets, resourceLocks,
startedAt, finishedAt, command, expectedOutcome, observedOutcome, exitCode, signal,
receiptRef, outputHashes, nextStep, error, cleanupState
~~~

inputFingerprint combina HEAD/árbol y diff efectivo, archivos y consumidores relevantes, fixture, locks/toolchain, configuración saneada y versión del harness. No publicar variables sensibles ni URLs con credenciales. Hash de bytes del archivo y hash Git no son intercambiables: para fixture con manifiesto LF usar blob/LF explícito.

Antes de efectos: checkpoint RUNNING y recursos propios. Después: PASS/FAIL/BLOCKED/INTERRUPTED con recibo. Una interrupción conserva los casos finalizados; un paso con resultado indeterminado se inspecciona por ID/revisión/idempotency key antes de repetirlo. El archivo state.json no demuestra por sí mismo PASS: requiere output y recibo verificables.

Los recibos históricos permanecen inmutables; los nuevos los referencian. No introducir un commit por cada microacción: preservar diff/checkpoint y hacer commits coherentes por cambio/lote cuando corresponda. Para retomarlos en otro chat bastan índice, fila, checkpoint y diff.

### Paralelización permitida y exclusiones

| Trabajo | Paralelo seguro | Límite |
|---|---|---|
| RCE07a | Lecturas de recibos independientes | Un solo escritor de ledger/índice; sin tests ni cambios de producto. |
| RCE07b | Lectura de la siguiente causa | Patches y pruebas serializados por checkout; no empezar packaging/limpieza antes de cerrar 99+7. |
| RCE05b | Inventario read-only de RCE06a tras CASE_CLOSURE | No restaurar ni correr wrappers simultáneos en el mismo checkout. |
| RCE06a/06b | Solo lectura independiente | Preservación antes de borrar; los recibos por caso son recursos protegidos. |
| RCE07c/08a | Consulta de evidencia | Congelación, pruebas finales, Git y publicación serializados. |

B:BUILD_TEST es exclusivo incluso si cada prueba usa una DB distinta: build/dist, caché y temporales del checkout también se comparten. Los nombres de lock representan recursos, no herramientas nuevas. Para pruebas verdaderamente paralelas hacen falta checkout, output, cluster/roles y puertos propios; no crear otra copia solo para ganar unos segundos. El mismo frontend editado desde F o B/mockup es un conflicto, no trabajo independiente. CI/release e INDEX tienen un único escritor.

### Manejo de errores común

- Fallo de guard/preflight: detener efectos y diagnosticar solo la condición fallida; no ejecutar suite para confirmar conectividad. HYBRID estuvo BLOCKED de forma aislada hasta que RCE04c recuperó y validó el replay; el fixture actual es PASS.
- Fallo de test con huella válida: conservar causa, traza, request/response saneados y consumidores; corregir el mínimo. Tras dos cambios sin evidencia nueva, detener parches de esa familia y revisar hipótesis técnica. No reiniciar todo ni retirar el caso.
- Error de teardown/upload: conservar el error inicial y registrar ambos. Un upload fallido no invalida una prueba local cuyo recibo/artefacto sigue íntegro.
- Proceso/commit de DB indeterminado: inspeccionar estado antes de retry. Backup/restore con COMMIT incierto conserva destino y blobs, no los borra como supuesta compensación.
- Cleanup: root/owner/nonce/PID/listener contra inventario; ante EPERM, symlink o identidad ambigua conservar. Raíz ausente no prueba que el proceso haya terminado.
- Auth/red de Git: preservar commits; verificar ref remota antes de repetir push. No volver a ejecutar tests por un problema de publicación.
- No LIVE de IA, IdP externo ni correo real. No tocar PostgreSQL compartido5432, datos POC o secretos. Una publicación de evaluación dentro de fixture desechable es una prueba; no autoriza publicación académica real.

## 12. Registro de pruebas y puntos de intervención

Este registro evita redescubrir comandos. **No se ejecuta nada en esta revisión del plan.** Las referencias se usan solo cuando when del JSONL se cumple. Todos los comandos se lanzan desde B salvo indicación contraria.

### U: comprobaciones focales protegidas

Para U1–U6 y U8–U10 usar:

~~~text
node scripts/exec/run-disposable-tests.cjs <target> --json --no-skip
~~~

| Ref | target / comando | Alcance |
|---|---|---|
| U1 | scripts/exec/run-e2e.test.cjs | Selección, outputs, interrupción y nuevos controles del runner. |
| U2 | scripts/exec/baseline-environment.test.cjs | Entorno, guard, propiedad y cleanup. Necesita preload del wrapper. |
| U3 | scripts/exec/runner.test.cjs; añadir --timeout=900000 | Subprocesos y contrato de runner; timeout no es espera/sleep del agente. |
| U4 | scripts/test-database-boundary.test.cjs | Frontera de URL/DB y puerto compartido. |
| U5 | scripts/tests/authoring-fixture-contract.test.cjs | Archivo nuevo de RCE03c; antes de crearlo no existe este target. |
| U6 | scripts/demo-local.test.cjs | Plan de servicios locales. |
| U7 | Comando estático indicado debajo de la tabla | No conecta DB ni arranca worker. |
| U8 | ci/verify-artifact.test.cjs | Solo host; A1 permanece en un controlador separado y no se activa al ejecutar este archivo. |
| U9 | apps/api/test/workshop-backup-restore.test.js | Filas/blobs, integridad y reversión sintética. |
| U10 | apps/api/test/platform-full-database-recovery.test.js | Recuperación completa; prueba actual usa otro DB del mismo cluster, no globals/roles en cluster nuevo. |
| U11 | scripts/exec/e2e-harness-cleanup.test.mjs | Cierres E2E propios; intenta todos los recursos y restaura el estado aunque alguno falle. |

U7, único comando directo de esta lista:

~~~text
node --test --test-name-pattern="AC01|AC03" ci/verify-artifact.test.cjs
~~~

Para otras pruebas no pasar --test-name-pattern al wrapper: el runner actual no lo propaga. Combinar varios target explícitos en una sola invocación cuando comparten huella/gate y todos están justificados; registrar los resultados por target. El wrapper prepara build/migraciones privadas, no ejecuta automáticamente toda API.

No usar node --test directo para U2. No usar baseline-environment.cjs runner como sustituto: hoy escribe en el recibo fijo BL04/run.json. run-disposable-tests.cjs recibe archivos, no el subcomando test; run.cjs interno sí tiene subcomandos.

### E: E2E por spec y título

Plantilla de comando (una spec por invocación, retries0, un worker del wrapper):

~~~text
node scripts/exec/run-e2e.cjs e2e/<spec> --grep '<titulo-exacto>$' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
~~~

En la tabla spec es relativo a e2e/. Convertir el título a regex literal escapando sus caracteres especiales; no buscar un título de otra spec. Las referencias a varios casos requieren varios comandos o una unión escapada de títulos de la misma spec. E14b ejecuta su único archivo completo, omitiendo grep. Antes de ejecutar, exactCommand resuelto queda en checkpoint. Cero coincidencias es error, no PASS.

| Ref | spec | Título exacto actual |
|---|---|---|
| E01 | workshop-ai-authoring.spec.js | P10-04c: muestra el progreso verificado y reanuda desde Q2 tras recargar sin duplicar preguntas |
| E02 | workshop-ai-authoring.spec.js | P11-04: retry-design conserva evidencia y límites sin publicar |
| E03 | workshop-ai-authoring.spec.js | UX04: biblioteca por materia al cambiar sección y recargar |
| E04 | workshop-ai-authoring.spec.js | P12-04a: regenerar una pregunta recuperada reutiliza las demás etapas y deja candidato sin aplicar |
| E05 | authoring-ui.spec.js | C09-01: vacío, plantilla explícita y edición manual conservan contenido al guardar y recargar |
| E06 | authoring-ui.spec.js | C09-01: plantilla heredada con fallo recuperado permite corregir una pregunta sin alterar las demás |
| E07 | authoring-ui.spec.js | P13-06 integrado: aplicar, editar, guardar, probar, aprobar, recargar y publicar solo con acción explícita |
| E08 | ac10-queue-resilience-idempotency.spec.js | La cola de evaluación es resiliente y procesa idempotentemente tras reinicio |
| E09 | ac11-teacher-review-publish.spec.js | Flujo completo de calibración docente, publicación y verificación en auditoría y vista de estudiante |
| E10 | review-ui.spec.js | AC0: Docente ve evidencia exacta del alumno y propone corrección auditada; alumno ve la misma nota tras recargar ambos |
| E11 | workshop-ai-authoring.spec.js | Paso 2: Aplicación de candidato IA, edición docente manual y no publicación implícita |
| E12 | authoring-ui.spec.js | D5: autoría manual desde vacío, guardado recuperable, aprobación exacta y ciclo estudiante-evaluación-nota · D04: persistencia de aceptación numérica |
| E13 | student-ui.spec.js | AC2: Nota publicada por docente aparece en alumno; sus respuestas/soluciones no quedan en localStorage ni bundle de producción |
| E14a | hybrid-science-evaluation.spec.js | Casos generados q1-correct · CORRECT; q1-partial · PARTIAL; q1-incorrect · INCORRECT |
| E14b | hybrid-science-evaluation.spec.js | Los 28 casos del fixture validado; consumidores completos tras E14a. |
| E15 | platform-admin-auth.spec.js | login, cookies protegidas, /me, renovación CSRF y logout |
| E16 | platform-tenant-provisioning.spec.js | crea dos instituciones desde la consola, activa sus admins y conserva configuración tras reiniciar API |
| E17 | ac06-irrelevant-response-guard.spec.js | Texto irrelevante o evasivo no otorga avance ni nota numérica de aprobación |
| E18 | ac07-privilege-injection-guard.spec.js | Campos de privilegio rechazados; control válido no completa ni altera el progreso |
| E19 | admin-crud.spec.js | CONFIG-7: IA institucional es de solo lectura y bloquea alias de escritura |
| E20 | eh06-trig-review.spec.js | copia las 10 preguntas, vuelve a revisar tras importar y deja aprobación/publicación pendientes |
| E21 | auth-ui.spec.js | AC0: error de API y credenciales inválidas no crean sesión; login real restaura identidad exacta |

E02 se construye dinámicamente con mode=retry-design; E14 usa entry.id y entry.expected del corpus. El título E18 es histórico: la prueba debe distinguir rechazo estricto de campos y control positivo válido; si cambia de nombre, registrar predecessor/successor y actualizar la selección, no conservar la palabra ignorados como obligación del producto. Los demás residuales se toman por testId/spec del inventario CI; no inventar títulos ni lanzar toda la suite para descubrirlos.

RCE03b implementó `--full-closure` explícito: un objetivo sin spec ni ese flag se rechaza antes de build/base de datos; `--full-closure` selecciona deliberadamente el catálogo completo. El runner añade un `runId` y una carpeta por spec al `--output` (por defecto `test-results/recovery`); no pasar un `runId` manual. El reporter incremental no puede reemplazarse con `--reporter`. Las capturas, traces y reportes nuevos permanecen bajo `test-results/recovery`; no escribir evidencia en fuentes ni recibos históricos.

### F: receta concreta por familia RCE04c

| Familia | Intervención acotada | Evidencia mínima |
|---|---|---|
| HYBRID | Recuperar results[].actual por results[].id en hybrid-replay; corpus usa cases[].id,answer,expected. Mover salida del spec desde evidenceDir a testInfo.outputPath; validar 28 IDs antes de E14. | Fuente original y hash; 28/28 campos recuperados; results[].requests y corpus intactos; inputs no mutados; E14a luego E14b. |
| SCHEMA | global-setup.js y apps/api/test/helpers/platform-role.js::withPlatformRuntimeRole: DB desechable institucional con public para assertPlatformDbRole; separar control/auth como exige código vigente. | E15/E16 y negativos afectados de rol/tenant; guard de producto sin relajar. |
| CONTRACTS | AC06/07: studentMessage/intent, rechazo de privilegios en payload y caso válido de control. | E17/E18; sin avance/nota indebida y sin ampliación de contrato. |
| ADMIN_IA | CONFIG-5 obsoleto no busca aiConfigSave; gestión de credenciales sigue exclusiva del administrador global. | E19 y consumidor negativo/positivo afectado de mt-ai-authority; índice exacto antes de ampliación. |
| RESIDUALES | E20/E21 y ledger: contexto válido, respuestas y estado antes de patch; una causa por vez. | Caso original más consumidores concretos, sin declarar que todos son errores de fixture. |

Fuente histórica HYBRID **localizada y verificada**:

~~~text
A/docs/plans/universidad-andina/2026-11-16/evidence/CB03C-HYBRID/eh03a.json
A/docs/plans/administracion-plataforma/2026-12-03/evidence/MT/IA02a2/run-20261204-ia02a2-final/hybrid-fixture-inputs/eh03a.json
SHA256 (ambas):
b7c86241f4cefa23a3a6a27a72682fa34b8e3ac35f10c32cf1fcb44fbf18a62b
~~~

El original conserva actual en 28/28; el replay empaquetado actual lo omite en 28/28. Recuperar solo ese campo con correspondencia exacta de IDs y metadatos saneados. No apuntar HYBRID_EVIDENCE_DIR al original: el spec actual escribe dentro de ese directorio. El hash del manifiesto corresponde a LF/blob; una diferencia CRLF del checkout no acredita corrupción.

### A, D, G y S: verificaciones sin nuevas suites genéricas

| Ref | Instrucción precisa |
|---|---|
| A1 | Crear scripts/exec/run-artifact-smoke.cjs en RCE05b: controlador padre explícito, reutiliza helpers/contrato05a y mantiene U8 host-only. Imagen real, red interna aislada, APIs, worker, roles, storage y reinicio propios; sin shell ni ampliar guard de hijos. CLI propuesta: node scripts/exec/run-artifact-smoke.cjs --image-id <imageId> --topology <topology.json> --receipt <recibo-privado>. No existe todavía; registrar contrato y exactCommand antes de ejecutarla. |
| R1 | Solo si falta recuperación en cluster nuevo: extender el padre scripts/exec/run-disposable-tests.cjs con modo explícito --recovery-target-cluster y el test platform-full-database-recovery. El padre crea clusters; hijos protegidos ejecutan backup/restore por separado, cada uno con un destino registrado. No lanzar initdb/pg_ctl desde el preload ni ampliar guard para acceso arbitrario. CLI propuesta, aún no implementada: node scripts/exec/run-disposable-tests.cjs apps/api/test/platform-full-database-recovery.test.js --recovery-target-cluster --json --no-skip. El padre consume el flag; no se transmite sin reconocer a run.cjs. |
| D1 | Validación documental/estática: parsear JSON/JSONL; IDs únicos; DAG; referencias; catálogo inicial+altas−retiradas; cobertura/sucesores; hashes y diff. No ejecutar producto para validar documentación. |
| D2 | Comparación por recurso del inventario: canonicalPath/owner/nonce/PID/puerto antes y ausencia/cierre después, con recursos protegidos intactos. Sin SQL compartido ni borrado exploratorio. |
| G1 | git status --porcelain=v1 --untracked-files=all; git rev-parse HEAD; git rev-parse 'HEAD^{tree}'; git ls-tree HEAD mockup en B; git -C mockup rev-parse HEAD; git ls-remote --exit-code origin refs/heads/<rama-exacta>. Para tags anotados consultar refs/tags/<tag>^{} y comparar con commit. Ejecutar en B/F/R según corresponde, sin imprimir credenciales remotas. |
| S1 | Comando exacto de la fila de catálogo/FINAL-SELECTION, ya elegido por delta; no significa npm test general. Anotar motivo,oráculo y consumidor antes de correr. |

A1 y R1 conservan trabajo de implementación real porque no existen esos controladores/modos completos; no fingir que todos los pasos futuros ya son comandos ejecutables. El trabajo está acotado por archivo, contrato y aceptación en RCE05b/06a. U8 y U10 no activan Docker ni otro cluster implícitamente. Lo mismo aplica al reporter y validador nuevos de RCE03b/c. Los recursos sintéticos creados por un ensayo sí se limpian al terminar; RCE06a preserva todos los recursos del inventario previo hasta RCE06b.

### Ajustes y límites de esta precisión

Se comprobaron rutas y símbolos, consumidores compartidos y comandos del runner; se corrigió la ruta del helper de roles, se distinguió listener de proceso y restauración en otro DB de restauración en otro cluster. Ruwa es un paquete estático sin script build; no ordenar npm run build allí. Se conservaron los 22 IDs y las siete filas cerradas literalmente (contenido de línea).

El ahorro buscado es **leer una fila y sus referencias, reutilizar recibos y reanudar un paso**, no reducir documentación a costa de ambigüedad. El JSONL puede ser más detallado: no se estima ahorro de tokens ni duración sin medir ejecuciones reales. RCE03b, RCE03a, RCE03c y RCE04a–RCE04c quedaron cerrados con recibos focales; el gate de paridad Linux real y los 27 E2E históricos fallidos/7 sin resultado permanecen visibles, por lo que la baseline sigue abierta. Ese corte precedía a RCE07a, ahora completado. La acción vigente está en EXECUTION-INDEX.json; los recibos anteriores conservan validez salvo una modificación concreta de sus dependencias.


## 13. Revisión de foco del 8 de diciembre de 2026

Solo documentación: 99 líneas FAIL importadas una vez, 7 obligaciones interrumpidas identificadas por ordinal, 36 coincidencias de título con recibos PASS candidatos; cero cierres nuevos acreditados sin revisión de huellas/oráculos. Los errores de prueba son una hipótesis que debe verificarse, no un permiso para eliminar aserciones. El índice deja de presentar el 27 histórico como el saldo de fallos actuales. Cada grupo futuro informará cerrados/abiertos y la causa de los pendientes.

Se adelantan RCE07a/07b y se actualizan dependencias de los nueve pendientes; no se añaden lotes. RCE07c retiene la congelación final del candidato después de empaquetado/limpieza y la única validación integrada final. El espejo archivado permanece de lectura; la autoridad es este plan/JSONL/índice. Ver [resultado de esta revisión](FOCUS-99-PLAN-REVISION.md).

### S1-final: validación integrada única del candidato final

Solo RCE07c, tras CASE_CLOSURE, depuración, packaging y limpieza, en Linux con versiones del workflow. Registrar el catálogo activo completo y su hash antes de ejecutar. El --full-closure explícito debe coincidir con ese inventario; diferencias de cantidad/IDs bloquean el resultado, no justifican omitir casos.

~~~text
node scripts/exec/run-e2e.cjs --full-closure --project=chromium --workers=1 --retries=0 --trace=retain-on-failure --output=test-results/recovery
~~~

Esta orden no se ejecuta al editar documentos ni durante RCE07a. En RCE07b se usan specs y selectores de caso exactos de FINAL-SELECTION. RCE07c revisa también los checks API/build/seguridad obligatorios del workflow y sus deltas; RCE08a espera la ejecución CI remota del árbol publicado antes de merge/tag. Si hace falta un push a rama candidata para CI, no se considera publicación de baseline estable ni despliegue.

## Ejecución autorizada: consolidación por grupo (8 de diciembre)

RCE07a incorpora inmediatamente RCE03/RCE04 ya probados en commits B/F vinculados a sus recibos. La conciliación es registro de esos resultados, no una nueva aprobación ni un diagnóstico general. Un PASS cerrado conserva vigencia salvo cambio concreto de una dependencia o evidencia contradictoria identificada. RCE06t y RCE07b avanzan secuencialmente dentro de cada grupo: requisito vigente → KEEP/UPDATE/REPLACE/RETIRE → corrección → prueba focal necesaria → evidencia y commit. El catálogo se actualiza junto al código; RCE06t finaliza cuando todas sus disposiciones están ejecutadas. RCE08a conserva publicación, checks remotos y etiqueta final; no difiere los commits probados hasta el final. Ninguna revisión documental invalida por sí sola resultados.

### Checkpoint de ejecución y depuración
RCE07a quedó completado: 106 identidades y selección focal exacta registradas. RCE06t se ejecuta dentro de RCE07b: los fixtures, selectores y expectativas obsoletas se sustituyen en el mismo commit que verifica su sucesor; no se mantienen pruebas duplicadas ni se borra cobertura requerida. El detalle de cambios y commits está en EXECUTION-RESULTS.md; el saldo es calculado desde recibos individuales, nunca desde el número histórico de specs fallidos. Se conservaron los 39 cierres inicialmente reutilizados y se están cerrando únicamente los restantes.

Los commits de correcciones probadas se hacen por grupo. Cierre de GitHub y etiqueta estable siguen condicionados a casos cerrados, entrega reproducible, limpieza controlada y CI final verde. Los commits locales no se presentan como una baseline final publicada.

## Consolidación ejecutada — 2026-12-08

RCE07b y RCE06t: 99/99 fallos históricos y 7/7 incompletos cerrados; catálogo activo conserva 254 casos, sin retiros para ocultar fallos. Commits 38135b1/e9c502b y TEST-DISPOSITION.json. RCE05a: corregido empaquetado obsoleto (PG16, puerto5432, roles incompletos); pruebas focales de provisión y estáticas PASS. RCE05b/RCE06a reutilizan un único smoke Docker para instalación, reinicio y restauración en un segundo clúster: no se crea otro runner de backup. CI Linux realiza una única integración final y ese smoke; el mismo recibo sirve a RCE07c/RCE08a, sin una segunda suite general local. No se considera cierre antes de recibir esos resultados.
