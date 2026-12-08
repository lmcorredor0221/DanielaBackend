# Línea base Daniela y Ruwa: diagnóstico y plan de consolidación

Fecha: 2026-12-07, America/Bogota. Estado: **diagnóstico concluido; cierre de baseline pendiente de ejecución**. Alcance: fuentes, empaquetado, evidencias, regresión, recuperación y Git de los tres componentes. No se propone reimplementar ni volver a aprobar funcionalidades ya aprobadas.

## 1. Dictamen

**El trabajo implementado no aparece perdido ni pendiente de integrar entre las ramas examinadas.** Los repositorios publicados contienen la misma fuente de producto que el checkpoint local, con las excepciones intencionales de empaquetado descritas abajo. Los tres `main` remotos coinciden con los locales y no hay cambios de producto sin commit, stashes ni ramas adicionales en los cuatro repositorios examinados.

**Todavía no hay una baseline de solución certificada.** Publicar un árbol limpio y compilarlo no demuestra por sí mismo la regresión completa sobre ese árbol, la correspondencia de la aplicación en ejecución con el commit, ni su recuperación desde GitHub. Falta cerrar esas verificaciones, reconciliar referencias documentales y establecer una versión conjunta de backend, frontend y landing. No hace falta repetir los tres días de implementación.

El problema principal es de cierre e identificación de versiones: conviven dos ubicaciones editables, evidencias históricas de distintos momentos y una publicación reciente sin etiqueta conjunta ni CI. Una carpeta con Git limpio tampoco acredita el esquema, la configuración o los procesos que realmente usa la POC.

Esta ronda realizó lecturas de Git, GitHub, fuentes, configuración no sensible y evidencias, además de crear este expediente. **No ejecutó pruebas de producto, SQL, migraciones, generaciones LIVE, correos, cambios de aplicación ni despliegues.** Los PASS de pruebas citados son evidencia anterior, no resultados nuevos. Las verificaciones Git y de paridad sí son de esta ronda.

## 2. Corte auditado y evidencia reproducible

| Ubicación | Rama y commit observado | Situación |
|---|---|---|
| `AgenteTT` | `master` · `dfc63fc182b7fc152338427ca0356fc29c9ce856` | Checkpoint histórico local; sin remoto deliberadamente |
| `../DanielaRepos/DanielaBackend` | `main` · `71d6555912bd39c318d9399f9c347fb9e25d6226` | Igual a GitHub |
| `../DanielaRepos/danielaFrontEnd` | `main` · `7d52097b775a337d5db8968b741e9560288dfbce` | Igual a GitHub y al gitlink `mockup` del backend |
| `../DanielaRepos/RuwaLanding` | `main` · `adf7812ce6608116ff627472e34062bbe744039c` | Igual a GitHub |

Repositorios: [backend](https://github.com/lmcorredor0221/DanielaBackend), [frontend](https://github.com/lmcorredor0221/danielaFrontEnd), [Ruwa](https://github.com/lmcorredor0221/RuwaLanding).

Se consultaron refs remotas con `git ls-remote`, ramas, worktrees, stashes, tags, estado y `git fsck --no-reflogs`. Los cuatro fsck terminaron con código 0. No hay tags de release. El árbol estaba limpio antes de este diagnóstico; los archivos nuevos del expediente explican el estado posterior. No se examinó arbitrariamente todo el disco ni se afirma que no existan copias ajenas a estas ubicaciones.

El fsck también encontró objetos sin referencia, sin corrupción: en A, 1.336 blobs, 45 árboles y 3 commits; en B, 2 commits; en F y R, uno cada uno. No se confundieron con ramas pendientes. Los tres de A tienen equivalentes alcanzables desde HEAD (`dd57fe6`, `5d84f7b`, `e78d44d`); al comparar sus árboles solo cambian recibos de evidencia y la incorporación de `db/datasets/andina/academic-baseline.json`. Los candidatos anteriores B/F conservan las mismas fuentes de producto; en R, el cambio de `serve.cjs` es el endurecimiento documentado al publicar. No se requiere recuperarlos mediante cherry-pick. Conservar los objetos locales durante el cierre, sin garbage collection ni publicación de historia antigua. Véanse [resoluciones](baseline-audit-2026-12-07/git-unreferenced-resolution.json) y [comparación](baseline-audit-2026-12-07/git-unreferenced-comparison.json).

La paridad se comparó por objetos Git, evitando falsos cambios por CRLF/LF:

| Conjunto | Igualdad local/publicado |
|---|---:|
| API `apps/api/src` | 224/224 |
| Fuentes `packages/*/src` | 151/151 |
| Migraciones | 133/133 |
| Pruebas API | 239/239 |
| Árbol E2E, incluidas fixtures | 64/64 |
| Frontend | 60 iguales; 3 exclusiones explicadas |
| Landing Ruwa | 17/17 |

Los 211 archivos de paquetes citados en el informe de publicación incluían archivos adicionales a `src`; no contradicen los 151 de esta comparación. Los 64 archivos E2E tampoco son 64 casos: la colección anterior identificó **254 casos en 51 archivos de especificación**.

Expediente: [source-parity.json](baseline-audit-2026-12-07/source-parity.json), [repository-state.json](baseline-audit-2026-12-07/repository-state.json), [remote-refs.json](baseline-audit-2026-12-07/remote-refs.json), [evidence-audit.json](baseline-audit-2026-12-07/evidence-audit.json), [mt-task-integration.json](baseline-audit-2026-12-07/mt-task-integration.json), [other-plan-statuses.json](baseline-audit-2026-12-07/other-plan-statuses.json), [github-controls.json](baseline-audit-2026-12-07/github-controls.json), [classic-branch-protection.json](baseline-audit-2026-12-07/classic-branch-protection.json). Todos describen un corte, no un monitor permanente.

## 3. Hallazgos y prioridad

### B01 · Alta: estabilidad final sin demostrar sobre los commits publicados

La publicación acreditó compilación, 98 + 33 pruebas focales, pruebas de transporte/configuración, comprobaciones HTTP y clonación con submódulo. Playwright se **enumeró**, no se ejecutó con DB en esa publicación. MT99 acreditó 9 archivos focales y 6 E2E; IA03b3, 4 archivos focales y 2 E2E. Son alcances concretos, no la suite final completa. La limpieza frontend RC03d registra 67/67 E2E de una versión anterior.

Consecuencia: es incorrecto declarar que la versión publicada falla, pero también que ya está completamente validada. Se necesita una regresión consolidada sobre el candidato exacto. Las ejecuciones históricas se reutilizan para trazabilidad y selección de riesgos, sin presentarlas como pruebas del commit final.

### B02 · Alta: doble fuente editable y versión conjunta ausente

AgenteTT y los repositorios separados coinciden hoy, pero no se sincronizan automáticamente. Un cambio posterior solo en AgenteTT no llega a GitHub. El backend fija correctamente el frontend mediante submódulo; falta un manifiesto que vincule los tres commits con migraciones, dependencias y evidencias. No hay tags.

Decisión propuesta: **los repositorios separados serán la fuente canónica de desarrollo**. AgenteTT conserva el archivo histórico y este diagnóstico; deja de ser una segunda fuente de producto al cerrar el lote BL-02. No se borra ni se fusiona su historia en los repositorios nuevos. El frontend se cambia en su repositorio, se publica y después se actualiza el gitlink del backend.

### B03 · Alta: aislamiento incompleto si se reutiliza el clúster PostgreSQL de la POC

El harness E2E ya exige DB local desechable, igualdad de `DATABASE_URL`/`TEST_DATABASE_URL`, crea esquemas propios y ejecuta cleanup. Se reutilizará. Sin embargo, las migraciones también crean/alteran **roles globales del clúster**: `app_rw`, `platform_rw`, provisioner, capacidades de autenticación y ejecutores de mantenimiento/correo. Una DB distinta en el mismo clúster no aísla esos cambios.

PostgreSQL 18 está instalado y escucha en 5432; Docker no está disponible. Ejecutar la regresión completa en un **clúster temporal separado**, con binarios existentes, directorio propio y puerto loopback libre, evita cambiar roles de la POC. No exige instalar Docker. La ausencia de Docker no impide ejecutar las pruebas locales; el artefacto Docker puede verificarse en CI.

`AI_MODE=simulated` y `e2e/fixtures/network-safety.js` son reutilizables, pero la guarda solo intercepta `fetch` en el proceso donde se instala. No demuestra por sí sola bloqueo de HTTP nativo, SMTP, subprocesses o navegador. El runner aislado debe controlar los transportes efectivamente utilizados y limpiar las variables heredadas de proveedores/correo.

### B04 · Media-alta: faltan piezas de entrega, no fuentes de producto

Las tres exclusiones de frontend son `js/data/seed.js` (semilla legacy intencionalmente excluida), `test-authoring-context-isolation.mjs` y `test-authoring-diagnostics.mjs` (pruebas que dependen del monorepo). Estas dos pruebas deben quedar disponibles desde el backend integrado, adaptando únicamente su ubicación/imports.

Hay 61 rutas de soporte ausentes del backend, inventariadas en `source-parity.json`: CI, configuraciones de escaneo, herramientas de pruebas y scripts históricos/operativos. **No deben copiarse las 61 indiscriminadamente**: algunas son pruebas reutilizables, otras herramientas LIVE, purgas, diagnósticos locales u obsoletas. Cada exclusión debe tener disposición explícita. También faltan en el paquete publicado los runbooks MT y de acceso piloto.

Los cinco archivos comunes distintos son `.env.example`, `.gitignore`, `README.md`, `package.json`, `package-lock.json`; corresponden al empaquetado independiente. Registrar esa excepción, no sustituirlos ciegamente por los del monorepo.

### B05 · Media: trazabilidad desactualizada y estados históricos mezclados

MT tiene **73 tareas PASS y 73 recibos existentes**. El contraste de `writeSet` encontró 554 intervenciones: 548 rutas presentes también en el componente publicado y 6 excepciones:

| Referencia | Resolución |
|---|---|
| HA01a `0105_mt_subject_offerings.sql` | Implementada como `0110_mt_subject_offerings.sql`; lo acredita `evidence/MT/HA01a/run-20261205-ha01a/run.json` y `source-hashes.json` |
| ID01b `0106_mt_identity_claims_policy.sql` | Implementada como `0111_mt_identity_claims_policy.sql`; lo acredita `evidence/MT/ID01b/run-20261206-id01b/run.json` |
| IA02b `scratch/check-demo-deepseek.mts`, `scratch/set-demo-deepseek.mts` | Herramientas locales, no fuente productiva; exclusión explícita, sin ejecutarlas |
| PA15 `MT-PILOT-ACCESS-RUNBOOK.md` | Existe en AgenteTT; pendiente versión saneada en la documentación del backend |
| MT99 `MT-RUNBOOK.md` | Mismo caso |

En el corte BL-00, `MT-EXECUTION-INDEX.json` conservaba el hash del plan `01ac6e0a…`, frente a `4d3d3b43…`, y las rutas HA04b/HA05a/HA05b estaban en base distinta. BL-01 regeneró el índice: las cinco fuentes ahora coinciden y `next=null` con 73/73 PASS. Las tres rutas quedaron relativas al plan, preservando originales e historial en `MT-EVIDENCE-INDEX.json`.

Otros libros de tareas conservan estados `PENDING`, `PARTIAL` o `REABIERTO`; algunos tienen correcciones posteriores en RC/MT y otros son pendientes reales de validación humana o alcance operativo. No se puede convertirlos todos a PASS ni inferir funcionalidades faltantes solo por una etiqueta histórica. Crear mapa de sustitución y alcance con la evidencia más reciente. **73/73 MT no equivale a 100% de todos los planes de Daniela.** BL-01 cotejó AP-07/08/10-06H/11-06/11-07: AP-07 tiene restauración local PASS pero destino remoto pendiente; AP-08 espera validar OIDC privilegiado; AP-10-06H espera login humano; AP-11-06d confirma que el p95 de tres RPC sigue sobre el objetivo previo de 750 ms y requiere disposición como riesgo NFR; AP-11-07 tiene pruebas automatizadas sucesoras PASS, mientras UX-06/07 esperan revisión visual humana. La matriz indica recibos y estado de cada gate. El plan de Ciencias Básicas conserva 2 tareas en curso y 10 por iniciar (curaduría/aceptación de demo): no son código fuente faltante. Estos puntos no invalidan la conciliación documental, pero el riesgo NFR y las aceptaciones pendientes deben aparecer en el manifiesto final; no presentar la entrega POC como irrestrictamente aceptada.

Los documentos saneados durante la publicación tienen hashes nuevos; el manifiesto de redacción conserva la relación con el original. No reescribir evidencias históricas para aparentar que validaron el código actual.

### B06 · Media: estado Git limpio depende también de exclusiones locales

`.git/info/exclude` mantiene fuera del checkpoint 340 rutas personales/comerciales y 29 scripts históricos con conexión incrustada. Eso conserva los archivos y evita publicarlos, pero no es una política compartida/versionada. Hay además 48 rutas generadas ya rastreadas en variantes `artifacts-*`, algunas posiblemente citadas como evidencia; no borrarlas automáticamente.

Los aproximadamente 3.988 archivos rastreados bajo `docs/plans` están en el archivo local, no en los repositorios de componentes. El código sí tiene respaldo remoto; el expediente completo no. Publicar solo documentación/evidencia saneada y necesaria para operar/restaurar, con un índice de lo conservado localmente. No subir toda la historia antigua ni los originales privados para lograr un falso cierre.

### B07 · Media: aplicación efectiva y DB local no atestadas

En este corte no había servicio escuchando en 3000/3001. Hay directorios `dist`, pero su existencia no garantiza que correspondan al commit. `scripts/exec/run.cjs` puede omitir build por hash de fuente; para el cierre debe usarse `build --force` desde instalación limpia. Se reutiliza `apps/api/src/runtime-attestation.ts` para relacionar módulos cargados y archivos, sin exponer secretos ni inventar otro endpoint público.

El `.env` local existe en AgenteTT y no está en el backend separado. Una comprobación anterior utilizó una ruta relativa equivocada y no llegó a conectarse a DB: **no acredita un fallo de credenciales**. En esta ronda no se inspeccionaron valores secretos ni el esquema efectivo de la POC. Se debe verificarlo en BL-09 antes de actualizarlo.

La migración `0130_mt_drop_plaintext_ai_columns.sql` está en el código y probada en desechable; su recibo dice `PASS_QA_ONLY` y conserva una condición operativa diferida. No hay producción. Cerrar esa condición para desarrollo/QA con backup/restauración y comprobaciones reales, sin inventar una ventana de producción ni aplicar ciegamente DDL destructivo sobre la POC.

### B08 · Media: controles remotos ausentes

GitHub devuelve cero workflows, ninguna regla de ruleset sobre `main` y `Branch not protected` en los tres repositorios. El CI de AgenteTT no se publicó. No se puede copiar sin adaptar: usa DB `plataforma_pedagogica_ci` que no satisface la guarda desechable, no configura ambas URLs para E2E, no descarga el submódulo, invoca scripts no disponibles en el paquete y solo selecciona siete E2E antiguos.

## 4. Qué significa cerrar la baseline

Una baseline es un **conjunto inmutable de commits compatibles**, evidencia y procedimiento reproducible, no un único repositorio ni una garantía de ausencia de cualquier defecto futuro. Debe distinguir:

1. **Fuente:** commits backend/frontend/Ruwa, gitlink exacto, lockfiles y migraciones ordenadas con hashes.
2. **Validación:** pruebas ejecutadas contra esos commits, comando, entorno, resultados y límites; sin confundir colección con ejecución.
3. **Ejecución local:** procesos y módulos del commit esperado, puerto público 3000, esquema/configuración compatibles; secretos fuera de Git.
4. **Recuperación:** clonación sin depender de AgenteTT; backup privado recuperable para datos y claves; restauración probada en entorno separado.

Un defecto nuevo de regresión se corrige en un sublote vinculado a la baseline. No reabre la aprobación funcional previa ni justifica retirar funcionalidades para hacer pasar pruebas.

## 5. Paquetes de ejecución

Órdenes ejecutables: [BASELINE-tasks.jsonl](BASELINE-tasks.jsonl). Prefijos: `A` = AgenteTT; `B` = DanielaBackend; `F` = danielaFrontEnd; `R` = RuwaLanding. Las rutas dentro de cada orden son relativas a ese repositorio. Cada lote termina con `RESULTS.md` y recibo JSON bajo `B/docs/release/evidence/<baseline>/<lote>/` una vez habilitado el expediente canónico. Este diagnóstico permanece en A como origen.

| Lote | Trabajo y resultado verificable | Dependencias |
|---|---|---|
| BL-00 · HECHO | Inventario read-only, paridad, refs, recibos, integridad Git y diagnóstico de esta ronda. Reusar los JSON anexos; repetir solo deltas desde los commits observados. | — |
| BL-01 · HECHO | Referencias 0105→0110 y 0106→0111 conciliadas con recibos; HA04b/HA05a/HA05b normalizadas; índice MT regenerado; matriz de 73 tareas y estados separados creada. | BL-00 |
| BL-02 · HECHO | Fijar repositorios canónicos; crear manifiesto de componentes/excepciones y política para residuales. Conservar archivo local y establecer ubicación de evidencia saneada en B. Clasificar 61/61 rutas ausentes; añadir procedencia saneada y actualizar README en B/F/R. | BL-01 |
| BL-03 · HECHO | Empaquetado y catálogo de pruebas/runbooks completados; las 61 rutas clasificadas y pruebas frontend recuperadas. | BL-02 |
| BL-04 · HECHO | Clúster temporal PostgreSQL, entorno sin secretos reales, guardas de salida y cleanup propio verificados. Los huérfanos propiedad de este harness se limpiaron en BL-06 R4. | BL-03 |
| BL-05 · HECHO | Instalación limpia registrada en BL-05 y builds forzados/reconstruidos de B/F/R reutilizados o repetidos sobre el delta actual. | BL-03 |
| BL-06 · PARCIAL | Reconciliar resultados previos por hash y repetir solo los fallos/deltas con evidencia insuficiente. R4 pasó 27 archivos focales y revalidó los 19 fallos del conjunto histórico seleccionado; no se recorrieron de nuevo los 219 archivos del runner. Mantener pendiente lo histórico que siga sin trazabilidad por caso. | BL-04, BL-05 |
| BL-07 · PARCIAL | E2E dirigidos del delta PASS y recibos sin delta reutilizados. No declarar ejecución completa de los 254 casos sin un mapeo de evidencia por caso/commit. | BL-06 |
| BL-08 | Incorporar CI adaptado por componente, pruebas de empaquetado/Docker y protección de main; ningún job usa credenciales de POC. | BL-07 |
| BL-09 | Ensayo de clonación/restauración y puesta en marcha local canónica. Verificar datos/configuración de desarrollo/QA, proceso3000 y compatibilidad de esquema antes de cualquier ajuste operativo. | BL-08 |
| BL-10 | Cerrar manifiesto versionado, commits remotos, tags conjuntos y release con evidencia saneada. Confirmar integridad por clonación del tag. | BL-09 |
| BL-11 | Entregar índice único de baseline y procedimiento de evolución; cerrar solo con criterios completos, dejando pendientes ajenos al alcance explícitos. | BL-10 |

BL-04 y BL-05 pueden ejecutarse en paralelo si usan carpetas/procesos distintos; las suites que modifican una misma DB o roles se ejecutan secuencialmente. No duplicar análisis fuente por cada lote. Corregir una falla genera `BL-xx-Rn` con entrada reproducible, commit y prueba concreta; preservar el fallo inicial junto al resultado corregido.

**Regla operativa R4 para evitar reprocesos:** antes de ampliar una batería, comparar archivos/árboles probados, recibo y delta actual. Reutilizar la evidencia si el comportamiento y los archivos consumidores no cambiaron; reejecutar cada fallo histórico solo si su fixture o módulo fue modificado, o si no existe un resultado atribuible al candidato. El comando sin filtros `run-disposable-tests.cjs --json --no-skip` recorre 219 archivos de forma secuencial; no debe lanzarse como sustituto de la matriz de trazabilidad. Una interrupción deliberada por exceso de alcance no se registra como prueba fallida ni como PASS.

## 6. Regresión obligatoria y reutilización

| Capacidad ya aprobada | Pruebas existentes a incluir, además del resto del catálogo |
|---|---|
| Herencia, repetición y currículo independiente por período | `academic-rollover.spec.js`, `academic-retake.spec.js`, `mt-curriculum-scope.spec.js`; `apps/api/test/academic-offering-*.test.ts` |
| Importación, roles, SSO y acceso piloto | `roster-import.spec.js`, `institutional-user-access.spec.js`, `pilot-*.spec.js`, `platform-pilot-access.spec.js`; identity/roster/mail tests |
| IA solo administrada por plataforma y aislamiento | `mt-ai-authority.spec.js`, `ac03-cross-tenant-isolation.spec.js`, `platform-tenant-auth-lifecycle.spec.js`; `platform-secret-config.test.js`, `platform-isolation-audit-matrix.test.js` |
| Consola, instituciones, licencias y consumo | `platform-console.spec.js`, `platform-tenant-provisioning.spec.js`, `platform-operations-smoke.spec.js`; platform-license/analytics/concurrency tests |
| Autoría, recuperación, aprobación y cancelación | `workshop-ai-authoring.spec.js`, `workshop-document-authoring.spec.js`, `authoring-ui.spec.js`, `review-ui.spec.js`, `p12-*.spec.js`, las dos pruebas frontend recuperadas |
| Evaluación determinística/híbrida, estudiante y tutor | `hybrid-science-evaluation.spec.js`, `andina-ciencias-basicas.spec.js`, `eh06-trig-review.spec.js`, `student-ui.spec.js`, `subject-tutor-profiles.spec.js`, `ac08-scripted-ai-evaluator.spec.js` |
| Robustez, seguridad, UI sin controles demo | `ac01`–`ac14`, `production-client.spec.js`, `admin-crud.spec.js`, `auth-ui.spec.js`; pruebas HTTP/escaping/CSP existentes aplicables |
| Landing y empaquetado | build/HTTP y rutas traversal/dotfiles ya usadas en publicación, enlaces/recursos locales, submódulo, arranque y artefacto Docker |

Comandos base en B, después del preflight aislado:

```text
npm ci
node scripts/exec/run.cjs build --force
npm run build:web
node scripts/exec/run.cjs test --json --no-skip
npx playwright test --list
npx playwright test --workers=1 --retries=0 --reporter=list,json
```

El wrapper BL-04 define las dos URLs de DB idénticas, `NODE_ENV=test`, modo simulado, capturadores loopback, directorios de evidencia y captura el exit code antes de procesar logs. No copiar una URL real a estos documentos. Usar `PLAYWRIGHT_JSON_OUTPUT_NAME` o configuración equivalente para separar JSON y salida humana. Inventariar `test.js`, `*.test.js`, `*.test.ts`, `*.test.cjs` y `*.mjs`: el runner actual no descubre automáticamente todos los tests de scripts/CI/frontend. El catálogo de BL-03 es la referencia, no un conteo de archivos supuesto.

Mantener 254 como referencia inicial de colección, no como cantidad inmutable si se recuperan/agregan casos. Todo cambio de catálogo debe tener razón y diff. Un `SKIP`, timeout o flaky no cuenta como PASS. Si existe prueba opcional de integración externa, no se llama al proveedor: se conserva el caso bajo transporte local o se documenta la limitación precisa; no afirmar cobertura real de proveedor/correo que no se ejecutó.

No volver a correr toda la historia en cada lote. Ejecutar focales del delta; una suite completa al candidato estabilizado. Si una corrección afecta auth/RLS/migraciones/runner o fixtures compartidos, ampliar al conjunto dependiente y repetir el cierre completo del candidato antes de etiquetarlo. Cambios exclusivamente documentales posteriores se acreditan por igualdad del árbol de producto y lockfiles, sin repetir E2E innecesariamente.

## 7. Criterios de aceptación del cierre

- Cada cambio aprobado tiene implementación/commit y evidencia o una limitación documentada; ninguna funcionalidad se elimina para lograr una suite verde.
- Repositorios canónicos limpios, submódulo correcto, HEAD remoto igual al local, tags compatibles y manifiesto resoluble. Ningún cambio de producto queda solo en A.
- Build desde instalación limpia y suite completa aplicable PASS, sin fallos/omisiones inadvertidos. Los resultados distinguen archivos, casos y pruebas de producto de checks de empaquetado.
- Cero llamadas LIVE, correos reales o identidad externa durante validaciones; artefactos escaneados sin valores secretos, backups o datos académicos identificables.
- La aplicación local se inicia desde la ubicación documentada en 3000; supervisor, API institucional, API global y workers usan el commit esperado y privilegios correctos. No se presenta 3001 como nueva URL para el usuario.
- Backup/restauración verificados en un destino desechable separado; versiones de DB y configuración compatibles. Las claves se conservan mediante mecanismo privado existente, sin publicarlas ni incluir sus valores/hashes débiles en manifiestos.
- CI publicado y ejecutado, checks exigidos en main cuando el plan/permisos de GitHub lo permitan. Si esa configuración externa no está disponible, declararlo como limitación y aplicar gate local verificable; no afirmar protección inexistente.
- Evidencia saneada y runbooks recuperables desde remoto, con historial de pruebas previas preservado. Los datos privados tienen respaldo privado, no GitHub público.

## 8. Reversión y prevención

Durante la consolidación, guardar el corte inicial del manifiesto antes de editar. Hacer commits pequeños por lote en `codex/baseline-consolidacion`; no usar `reset --hard`, `clean -fd`, force-push o purgas para maquillar el estado. Un arreglo fallido se revierte con commit inverso. En migraciones, conservar DDL ya liberado; usar nueva migración correctiva o restaurar el backup privado en un entorno separado según ensayo, nunca degradar a ciegas la DB existente.

Las etiquetas cerradas son inmutables. Una corrección posterior produce un nuevo tag/manifiesto; no se mueve el anterior. Para resolver la referencia circular, el manifiesto versionado describe los commits de producto validados; el recibo final de release registra además el commit que contiene el manifiesto y los tags. Un commit exclusivamente documental no altera el árbol de producto validado.

Para cada evolutivo futuro: partir del tag vigente, elegir un único repositorio/ramal canónico, declarar alcance y pruebas del delta, implementar, validar, registrar recibo ligado al commit, publicar sin force y actualizar el gitlink si corresponde. Antes de cerrar el lote, revisar `status`, diferencia local/remoto, evidencia y siguiente tarea. Mantener un único `docs/release/BASELINE-CURRENT.json` en B para descubrir la versión vigente, con enlaces a manifiestos históricos inmutables.

Al abrir un chat nuevo, leer solo ese índice, el recibo del último lote y el diff desde su commit. Reabrir análisis histórico únicamente por cambio de hashes, fallo reproducible o referencia no resuelta. Esto evita volver a auditar miles de documentos y repetir pruebas ya cubiertas sin causa técnica.

**Avance de cierre al 2026-12-07:** BL-00–BL-05 completos; BL-06 y BL-07 tienen regresión dirigida PASS con los límites documentados en [R4](../evidence/2026-12-07/BL-06/R4-targeted-regression.md). La baseline **no está cerrada**: permanecen BL-08 CI/controles remotos, BL-09 clonación/restauración/arranque local, BL-10 commits y tags conjuntos y BL-11 expediente final. Además, BL-06/07 solo pueden declararse completos cuando la matriz de pruebas históricas tenga resolución verificable; no se ejecutará indiscriminadamente la suite de 219 archivos. El trabajo de implementación previo permanece aprobado. Este plan cierra integración, reproducibilidad y entrega; no introduce nuevas funcionalidades de producto. Consulte [los repositorios canónicos](CANONICAL-REPOSITORIES.md) y [la matriz](BASELINE-TRACEABILITY.json).
