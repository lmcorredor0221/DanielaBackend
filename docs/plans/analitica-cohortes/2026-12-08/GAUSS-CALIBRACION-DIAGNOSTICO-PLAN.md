# Analítica de cohortes y calibración asistida — diagnóstico y plan

Fecha: 2026-12-09. Estado: EJECUCIÓN LOCAL CERRADA; GC01–GC11 PASS. El código y el gitlink probado están integrados en `main` local; no se hizo push ni despliegue. La revisión pedagógica/visual humana y la activación institucional siguen pendientes. El texto adjunto se utilizó como especificación de entrada; la autorización para implementar provino del usuario.

## 1. Objetivo, alcance y punto de partida

### Estado de ejecución actualizado (2026-12-09)

GC01–GC09 implementados y comprometidos; GC10 aprobó la verificación delta integrada; GC11 completó runbook, manifiesto y recibos. Los recibos de cada lote son la fuente de verdad para su alcance y pruebas. GC07 añadió la vista docente de distribución de cohortes de solo lectura; GC08 añadió simulación, aplicación y reversión con recibos recuperables; GC09 propagó la procedencia por rol y configuró la política institucional. GC01–GC11 quedaron integrados por fast-forward en `main` local hasta `1dea418b2368913fb68cb056f43bc9a24dd41ddb` antes del commit documental de cierre; el frontend y el submódulo apuntan a `d672ab1a1c088dafb1fb10a8f2767a293b89afa6`. El tag de release no se movió. No hubo push ni despliegue.

Permitir al docente observar las notas oficiales de un taller de su sección, simular un ajuste pedagógico positivo y aprobarlo expresamente, conservando la nota base, las revisiones, los créditos de recuperación y la auditoría. Dar al administrador institucional visibilidad agregada y al estudiante información exclusivamente sobre su propia nota. La distribución informa la decisión; no sustituye al docente ni acredita por sí sola la validez del instrumento.

Referencia canónica: etiqueta `baseline-2026.12.08` → commit de cierre documental `487e2de92cc2cf09ff8717e5dd5c1eb1f7561718`. El código fuente del backend validado permanece en `8b4a7786447c0063203178224432cf47c7abcc6a` (árbol `6c1a0284760c0be0222f0077c75105266fb3b37b`); el delta hasta 487e2de contiene solo documentación de cierre. Manifiesto: `docs/release/BASELINE-CURRENT.json`; candidato validado `7db8025eb9ce65125d7e7a0ba1a606ee1d23606e`; merge sintético probado `bce69f777eb7b87e480c2883cd959c951de5048d`. Frontend/submódulo `mockup`: `ca6769190f5d19d6a6d3ce300ad914944b589bce`; landing: `4c82dc3ad378a64ee9e7cd86ed5238b709c62100`. Gate CI `48147460249`: 254 casos E2E/51 specs, 0 fallos, 0 skips. El plan toma el tag como frontera de release y el sourceCommit/sourceTree como referencia de producto; no confunde el cierre documental con un cambio de código. No se modifica la landing, la autenticación, los proveedores IA ni el flujo de generación de talleres.

Entregables de planificación: este archivo, GAUSS-tasks.jsonl y CONTEXT.json. Los dos últimos contienen tareas ejecutables y huellas del código examinado. Todas las rutas técnicas son relativas a DanielaBackend; mockup/ corresponde al repositorio independiente danielaFrontEnd. La ejecución futura debe ocurrir en una rama codex/cohort-calibration, no sobre la etiqueta ni sobre los datos de la aplicación local.

**Alcance inicial:** cohorte definida por tenant + período + sección + assignmentId calificable. Una asignación es obligatoria; no mezclar talleres/versiones para fabricar una distribución. Analítica, política, simulación, aplicación, reversión gobernada, trazabilidad transversal y pruebas del cambio. Los cálculos no necesitan LLM ni librerías gráficas nuevas.

## 2. Diagnóstico contrastado con código

| Hallazgo comprobado | Objetos existentes | Consecuencia y tratamiento |
|---|---|---|
| La ayuda promete Gauss pero falta la vista | mockup/js/core/help.js: docente/gauss; core/i18n.js: nav.gauss; index.html no carga gauss.js | Crear la vista y registrarla mediante App.reg. No reconstruir el router. Corregir la ayuda para describir alcance real. |
| Analítica actual calcula dominio de competencias, no distribución de notas oficiales | apps/api/src/routes/analytics.routes.ts: getTenantThresholds, /section/:id y /tenant | Añadir un servicio específico de cohortes; preservar las métricas actuales. No usar learning_profiles como fuente de calificaciones. |
| Existe nota oficial mutable con historial inmutable | db/migrations/0016_tutor_workshop_lifecycle.sql y 0017_grade_revisions_precision.sql; PublishEvaluationUseCase, publishEvaluationInTransaction | Reutilizar grades, grade_revisions, base_score y base_revision_id. La calibración no modifica final_evaluations.final_score ni recalcula evidencias. |
| La escala oficial actual está restringida a 0–5 | packages/contracts/src/assessment-policy.ts: scaleMax literal 5; grade_revisions CHECK 0–5; subject-grade.ts; publicación y LTI | V1 usa explícitamente 0–5 y la precisión/redondeo del snapshot. No basta añadir un selector 0–10/100. Dejar esas escalas fuera de V1 y exigir migración transversal posterior. El motor matemático puede ser parametrizable, pero la API rechaza escalas incompatibles. |
| Recuperación ya modifica grades.score y crea revisiones/outbox | applyRecoveryInTransaction y revertRecoveryCreditInTransaction en application/evaluation/apply-recovery.ts | Una escritura nueva aislada perdería calibraciones en la siguiente recuperación, o alteraría sus presupuestos. Es obligatorio componer ambos ajustes, conservando contabilidades separadas. |
| base_score no equivale siempre a la última nota sin calibrar | publish-evaluation.ts preserva la primera base mediante COALESCE | No calcular reversiones ni recuperaciones desde base_score solamente. Preservar además el componente oficial vigente ajeno a calibración en el snapshot de cada nueva revisión. |
| Auditoría institucional se llama audit_events, no audit_logs | PgAuditRepository.appendWithinTransaction y /analytics/audit-events | Reutilizarla dentro de la misma transacción. No crear un segundo subsistema de auditoría. |
| insight:read también lo tiene estudiante; settings:write también docente | packages/domain/src/security/policy.ts | No confiar solo en esos permisos generales. Agregar permisos específicos y verificaciones de propiedad/rol. El JWT de plataforma no habilita acceso académico individual. |
| La privacidad existente se basa en matriculados y usa una descripción incorrecta de privacidad diferencial | analytics.routes.ts y tenant_analytics_thresholds | En la nueva analítica evaluar el número de notas efectivamente incluidas. Llamarlo umbral de supresión, no privacidad diferencial ni garantía completa de anonimato. No sustituir silenciosamente la analítica previa. |
| Hay controles de períodos, ediciones y docentes actuales/históricos | AcademicOfferingAccessService; section_teacher_assignments; academic_periods.lifecycle_status | Reutilizar pertenencia y ciclo de vida; impedir cambios en períodos cerrados/archivados y durante suspensión. No modificar herencia académica ni sus permisos históricos. |
| Ya hay propagación de revisiones a LMS y notificaciones | outbox_events; LtiSyncService; handlers.ts | Reutilizar eventos idempotentes de revisión. Nunca llamar al LMS, correo o IA dentro de la transacción. |
| Vistas existentes distinguen nota base/efectiva, pero algunas atribuyen toda diferencia a recuperación | EvaluationQueryService, docente/review.js, estudiante/profile.js | Extender DTOs y etiquetas para distinguir recuperación y calibración; no etiquetar un aumento de cohorte como evidencia de aprendizaje. |
| Los runners aislados y la baseline están validados | scripts/exec/run-disposable-tests.cjs, run-e2e.cjs y docs/release/BASELINE-CURRENT.json | Reutilizar infraestructura y evidencias; no abrir otra consolidación ni repetir los 99 fallos históricos cerrados. |

La principal brecha es de integridad del dominio de notas y autorización, no de dibujo del gráfico. El mayor riesgo sería sobrescribir una nota con una simulación antigua, omitir recuperaciones o mostrar información individual a un rol que solo puede consultar agregados.

## 3. Decisiones explícitas para aprobar con el plan

1. **Escala V1:** oficial 0–5. Respetar decimals y HALF_UP del snapshot académico, con fallback documentado 0–5 / 1 decimal para legacy sin política. Si hay snapshots incompatibles en una cohorte, permitir diagnóstico de incompatibilidad y bloquear calibración; no convertir notas históricas implícitamente. Soporte oficial 0–10/100 requiere un evolutivo distinto que cubra contratos, restricciones SQL, evaluación, agregación, LTI y UI.
2. **No perjuicio:** aplicar una calibración nunca reduce la nota oficial vigente y nunca supera 5. La regla se comprueba después del redondeo y dentro de la transacción.
3. **Revertir puede reducir una nota:** restaurar 3,0 después de elevarla a 3,5 contradice una prohibición absoluta de disminución. Propuesta: no perjuicio obligatorio al APLICAR; reversión como corrección excepcional, con política institucional allowDecreaseOnRevert desactivada por defecto, simulación específica, motivo y confirmación del docente. Sin esa habilitación, una reversión que reduzca notas devuelve REVERSION_WOULD_DECREASE y no modifica nada. No presentar una reversión como inocua. La aprobación de esta excepción es una decisión de producto pendiente, no una propiedad ya implementada.
4. **Responsabilidades:** administrador institucional administra la política pedagógica de su tenant y consulta agregados; docente actualmente asignado aplica/revierte en sus secciones; estudiante solo consulta su nota. El superadministrador conserva su responsabilidad de plataforma y no adquiere por esta función permisos de calificación individual.
5. **Activación:** analítica disponible tras despliegue; calibrationEnabled=false por defecto para todos los tenants. Activar únicamente tras validación funcional y decisión institucional. Deshabilitar nuevas calibraciones no borra ajustes existentes ni bloquea la consulta del historial; las correcciones siguen la política de reversión.
6. **Interpretación:** mostrar distribución observada y referencia normal, sin forzar normalidad ni identificar causalmente un taller «mal calibrado». Usar señales descriptivas y contexto de cobertura; una conclusión pedagógica exige revisión docente.

## 4. Contrato de cohorte y cálculos

### 4.1 Fuente y elegibilidad

- Clave completa: tenantId de sesión, sectionId autorizado, período derivado de class_sections, assignmentId publicado/calificable de esa sección. El cliente no decide tenant, estudiantes, notas ni escala.
- Una fila por estudiante/asignación desde grades.is_published=true, asociada a su grade_revision_id y a la sesión de esa revisión. No seleccionar indiscriminadamente la última sesión y no duplicar una nota por varios intentos.
- Exigir evaluación asociada PUBLISHED y revisión coherente. Si hay una nueva revisión pedagógica pendiente, conservar su nota oficial visible en las pantallas actuales, pero excluirla temporalmente de esta simulación/distribución y contarla como publishedWithRevisionPendingCount. No insertar un cero.
- Población elegible: destinatarios de la asignación si hay lista explícita; si no, matrícula de sección. Conservar notas oficiales históricas de estudiantes retirados que sí recibieron esa asignación; informar retiredWithPublishedGradeCount. Un cambio posterior de matrícula no borra historia. Una nota con pertenencia contradictoria se cuenta como inconsistencia y bloquea aplicación hasta corregir origen.
- Contadores disjuntos de elegibles: officialIncludedCount, pendingReviewCount, unpublishedCount, notStartedCount, publishedWithRevisionPendingCount e integrityExcludedCount. pendingCount es la suma documentada de pendientes, sin duplicar. enrolledCount es matrícula activa actual y puede diferir del total histórico elegible; mostrar ambos rótulos.
- Registrar cohortSnapshotHash con IDs de notas/revisiones ordenados, pertenencia y destinatarios, política efectiva, escala/precisión, versión del algoritmo, revisión de asignación y fuente académica. Nunca almacenar nombres/correos en la huella o logs. Una nueva publicación, retiro/alta relevante o cambio de política invalida el preview anterior.
- Consulta agregada coherente en una sola transacción y lectura consistente (una sentencia SQL para población y contexto, o REPEATABLE READ explícito). El historial aplicado guarda el snapshot de población para explicar resultados aunque cambie la matrícula futura.

### 4.2 Matemática determinista

Servicio puro propuesto: packages/domain/src/assessment/cohort-statistics.ts. Funciones computeCohortStatistics, buildHistogram, normalReference y simulateCohortCalibration. Separar cálculo de autorización/SQL.

- n, media aritmética, mediana, extremos y desviación **poblacional**: sigma=sqrt(sum((x-mean)^2)/n). Asimetría de momentos m3/(m2^(3/2)); identificar estimatorVersion en DTO, no mezclar estimadores entre versiones.
- n=0: métricas null, histograma vacío, curva vacía, estado NO_PUBLISHED_GRADES. n=1 o sigma=0: desviación 0, asimetría null y curva omitida con motivo ZERO_VARIANCE; nunca dividir por cero. n<3: asimetría null.
- Histograma de 10 intervalos iguales sobre la escala completa, [a,b) y último [a,max] para contar el máximo exactamente una vez. Guardar límites, count y density=count/(n*width). La curva PDF normal se compara con density, no directamente con recuentos. Usar 101 puntos dentro de la escala; no renormalizarla ni asegurar que sus colas terminan en 0/5. Mostrar bandas mean±sigma recortadas solo visualmente.
- Sin recomendaciones causales automáticas. Señales como cobertura incompleta, valores concentrados, asimetría o dispersión describen datos; umbral de aprobación solo si la institución lo define explícitamente. Los actuales semáforos de dominio de competencias no son umbrales de calidad de un examen.
- Calificaciones y deltas: aritmética decimal exacta en unidades de 10^-4 para decidir y persistir notas; nunca usar floats para decidir disminución, igualdad o idempotencia. Estadísticos/gráfico sí pueden usar double finito con tolerancias de prueba documentadas.
- Modo POSITIVE_DELTA: proposed=before+delta; after=min(scaleMax,max(before,roundWithPolicy(proposed))). Validar delta>=0, finite y precisión máxima. Calcular appliedDelta=after-before, no guardar una subida potencial recortada por el tope.
- Modo TARGET_MEAN: target entre media vigente y máximo. Buscar por bisección discreta el menor delta uniforme cuya media efectiva, tras redondeo y topes, alcance target. Devolver achievedMean y deviation; avisar si el salto de redondeo impide igualdad exacta. No usar solo target-currentMean: con notas al tope no consigue el objetivo. Si no hay cambios, devolver NO_CHANGES y no crear revisiones.
- Fixtures independientes: [1,2,3,4,5] => media/mediana 3, sigma sqrt(2), asimetría 0. Delta 1 => [2,3,4,5,5], media 3,8; pedir media 4 debe resolver el recorte, no informar falsamente 4 para ese vector.

### 4.3 Privacidad y política

minCohortSize efectivo=max(tenant_analytics_thresholds.min_k_anonymity, valor configurado para cohortes), default 5. Supresión sobre n de notas incluidas, no sobre matrícula. En SUPPRESSED no enviar métricas, bins, curva ni impacto individual en estos endpoints. La revisión individual existente continúa disponible al docente autorizado.

El docente autorizado puede consultar el detalle nominal del preview cuando supera el umbral. Admin recibe únicamente agregados: sin IDs de estudiantes, emails, notas individuales, motivos con texto libre ni extremos identificables. No habilitar filtros arbitrarios de subgrupos; aplicar supresión complementaria en resúmenes/bins institucionales para no deducir grupos suprimidos por resta. Un umbral de tamaño no demuestra anonimato absoluto; documentar riesgo residual de inferencia.

Política versionada propuesta: schemaVersion, calibrationEnabled, minCohortSize, allowedModes, allowDecreaseOnRevert, studentHistoryVisibility y límites operativos explícitos. studentHistoryVisibility admite OWN_SUMMARY (por defecto: nota base, oficial, incremento y fecha propios) u OWN_DETAILED (añade historial individual saneado); nunca permite ver terceros ni ocultar la nota oficial vigente. scaleMax es resuelto del contrato vigente, no editable libremente aquí. Cambios exigen expectedRevision y auditoría. Los logs no incluyen vectores completos ni datos personales.

## 5. Persistencia, coexistencia y transacciones

### 5.1 Migración aditiva propuesta

Próximo ordinal observado 0131; verificar solo colisión antes de ejecutar. Archivo propuesto db/migrations/0131_cohort_calibration.sql. No editar migraciones aplicadas.

| Objeto | Diseño y razón |
|---|---|
| cohort_policy_versions (nuevo) | tenant_id, id, revision, policy JSONB validado, created_by_id, created_at; UNIQUE(tenant_id,revision). Append-only, mismo patrón de assessment_policy_versions. No introducir estas opciones en los snapshots de evaluación existentes. |
| cohort_calibrations (nuevo) | Ledger append-only: tenant_id, id, kind APPLY/REVERT, reverts_id opcional, section_id, assignment_id, period_id, actor_id, mode, parameters, reason, policy_snapshot, cohort_snapshot_hash, algorithm_version, request_key, request_hash, created_at. ACTIVE/REVERTED se deriva por existencia de movimiento compensatorio; no se sobrescribe el original. |
| cohort_calibration_items (nuevo) | tenant_id, calibration_id, grade_id, student_id, session_id, before_revision_id, after_revision_id, before_score, after_score, applied_delta y `calibration_delta`; UNIQUE(tenant_id,calibration_id,grade_id). `applied_delta` siempre es el cambio visible `after_score-before_score`. `calibration_delta` registra el movimiento que suma/resta la contribución activa del lote: en APPLY coincide con applied_delta; en REVERT puede diferir cuando una publicación posterior o el tope de escala hace que el movimiento visible sea menor. Revisiones referenciadas y FKs compuestas por tenant. |
| grades (ajuste mínimo) | Añadir UNIQUE(tenant_id,id), hoy no existe, para FK compuesta segura. Mantener score, base_score, base_revision_id y grade_revision. No backfill de calibraciones ni recálculo de notas. |
| grade_revisions (reutilizar) | Nuevos snapshots tipados con kind y composición; no agregar un historial paralelo de notas. Publicar nueva revisión oficial para cada nota efectivamente cambiada. |
| audit_events / outbox_events (reutilizar) | Auditoría transaccional de lote y mensajes por revisión con claves deterministas. Sin efectos externos antes del COMMIT. |

RLS ENABLE+FORCE usando app.tenant_id en todas las tablas nuevas, FKs de tenant a sección/asignación/usuario/revisión. SELECT/INSERT únicamente a app_rw en ledgers; REVOKE UPDATE/DELETE. UNIQUE(tenant_id,actor_id,request_key) para idempotencia y UNIQUE(tenant_id,reverts_id) parcial para una sola reversión. Verificar en servidor que los FKs pertenecen también a la misma cohorte; un FK por tenant por sí solo no acredita sección/assignment. No usar ON DELETE CASCADE sobre el ledger: una purga que destruya este historial debe devolver conflicto explícito. No diseñar aquí borrados de historia ni asumir que existe una política de anonimización que no se ha revisado.

### 5.2 Composición con publicación y recuperación

Crear application/evaluation/published-grade-composition.ts como primitiva compartida y pura donde corresponda. Mantener dos componentes explícitos: nota oficial ajena a calibraciones (incluye decisiones docentes y recuperación ya existente) + suma de incrementos efectivos de calibraciones activas. Resultado=min(maxScale, componenteAjeno+incrementosActivos), con precisión vigente. base_score conserva el significado histórico actual.

- Cada nueva grade_revision registra compositionVersion, nonCalibrationPublishedScore, nonCalibrationSourceRevision, calibrationIds/incrementos y effectivePublishedScore. Si no hay calibraciones, la salida es idéntica a la baseline.
- Publicar/republicar y aplicar/revertir recuperación calculan primero su resultado propio con las fórmulas actuales; después componen calibraciones activas. Los presupuestos de recuperación usan exclusivamente su componente, nunca diferencias de grades.score que contengan calibración.
- Calibración usa la nota oficial efectiva como before y guarda solo el incremento realmente aplicado. No modificar workshop_item_results, learning_profiles, niveles de competencia, final_evaluations ni evidencias para hacer que concuerden artificialmente con un ajuste administrativo.
- Revertir quita solo el incremento objetivo de la composición **actual**, conserva otras calibraciones y recuperaciones y crea una nueva revisión. No restaurar ciegamente before_score si hubo cambios posteriores. Sin movimientos posteriores, la reversión produce exactamente la nota anterior. Si un snapshot legacy no permite resolver la composición de forma inequívoca, devolver COMPOSITION_RECONCILIATION_REQUIRED; no adivinar.
- Reutilizar PublishEvaluationUseCase, applyRecoveryInTransaction y revertRecoveryCreditInTransaction; no llamar a publicación completa desde calibración, pues alteraría perfiles y evaluaciones. Extraer únicamente la persistencia compartida de nueva revisión/proyección/outbox si evita duplicación; preservar invariantes en pruebas de los consumidores.

**Ajuste de esquema descubierto durante GC06:** `0131_cohort_calibration.sql` ya valida `applied_delta = after_score - before_score`; la consulta original también lo usaba para calcular incrementos activos. Esos significados divergen si una publicación posterior cambia la nota ajena a calibración y el tope de escala absorbe parte del incremento. Para revertir solo el lote objetivo y conservar la publicación posterior se requiere `0132_cohort_calibration_revert_delta.sql`, aditiva, con `calibration_delta` en items (backfill histórico `calibration_delta=applied_delta`, NOT NULL y checks por kind). Los compositores consultan `calibration_delta`; la trazabilidad de cuánto cambió la nota conserva `applied_delta`. No modificar 0131 ni activar la política de reducciones en ningún tenant.

### 5.3 Concurrencia, publicación y recuperación de errores

- Preview no persiste notas ni decisiones. Devuelve snapshotHash, policyRevision, algoritmo, impacto y before/after reales. Apply recibe parámetros+hash+reason+requestKey; rechaza listas de notas, estudiantes o scores enviados por el cliente.
- Apply y revert autorizan nuevamente, recalculan dentro de transacción, verifican snapshot/revisiones, bloquean notas en orden estable y confirman todo o nada: ledger, grade_revisions, grades, audit_events y outbox_events.
- Extender withTenant con opción explícita de aislamiento para SERIALIZABLE, conservando READ COMMITTED por defecto; iniciar nivel en BEGIN antes de consultas. Usarlo en las mutaciones de lote, para no dejar una población parcialmente cambiante. Locks existentes de sesión/evaluación y advisory grade deben mantener orden compatible; documentarlo en la primitiva compartida, no introducir un lock global de toda la plataforma.
- Permitir como máximo dos reintentos internos solo para 40001/40P01 tras rollback completo. Recalcular hash y autorización en cada intento; conflicto funcional devuelve 409 y exige nueva simulación. Ningún reintento llama proveedores.
- Idempotencia: misma requestKey+hash retorna recibo existente sin nuevas revisiones/eventos; misma clave con contenido distinto da 409. Consultar replay después de autorización y antes de rechazar una revisión antigua debida al propio replay.
- Registrar COHORT_CALIBRATION_APPLIED, COHORT_CALIBRATION_REVERTED y COHORT_POLICY_CHANGED mediante PgAuditRepository.appendWithinTransaction. Metadata institucional: IDs de lote/cohorte, cantidades, correlación y versión; texto libre y datos individuales permanecen en el ledger con acceso docente.
- Outbox de lti_sync/notify por nueva revisión oficial; comprobar compatibilidad con LtiSyncService. Un fallo de entrega no deshace una nota confirmada; usar los reintentos existentes. No elevar dominio de competencias por una calibración.
- Pérdida de respuesta: conservar requestKey, consultar historial/recibo y permitir reenvío idempotente. No duplicar al hacer doble clic. No decir «falló» cuando el estado es desconocido.
- Límite operativo inicial propuesto: 1.000 notas por operación atómica, validado antes del preview. No truncar ni partir silenciosamente un lote. Si se supera, responder COHORT_TOO_LARGE y mantener disponible la analítica; una futura ejecución masiva requerirá diseño específico.

## 6. Endpoints, permisos y contratos

Contratos nuevos en packages/contracts/src/cohort-calibration.ts y api/cohort-calibration.schema.ts, exportados desde src/index.ts. Schemas Zod strict, números finitos, decimales limitados, reason trim de 5–4.000 caracteres, IDs y requestKey acotados. DTOs nunca contienen secretos ni objetos internos del motor.

| Operación | Contrato / autorización |
|---|---|
| GET /api/v1/analytics/section/:sectionId/gauss?assignmentId=… | CohortAnalyticsDto: contexto, contadores, métricas/null, bins, curva, política efectiva/capacidades y resumen paginado del historial. cohort:read + docente actual de sección o admin solo agregado. |
| POST /api/v1/evaluator/sections/:sectionId/calibrations/preview | {assignmentId,mode,parameters}. Solo docente actual, política activa, notas publicadas y período editable. Devuelve impacto completo autorizado, before/after, hash y avisos. Sin mutación. |
| POST /api/v1/evaluator/sections/:sectionId/calibrations | {assignmentId,mode,parameters,expectedSnapshotHash,policyRevision,reason,requestKey}. cohort:calibrate; autorización docente de recurso; recibo persistido. |
| GET /api/v1/evaluator/sections/:sectionId/calibrations?assignmentId=…&requestKey=… | Historial/recuperación de recibo, paginación por cursor; detalle individual solo docente actual. Filtrado de requestKey por actor y tenant. No existe búsqueda global por claves. |
| POST /api/v1/evaluator/calibrations/:calibrationId/revert-preview | Nueva simulación de reversión sobre composición actual. Muestra disminuciones y bloqueo por política; no muta. |
| POST /api/v1/evaluator/calibrations/:calibrationId/revert | {reason,requestKey,expectedSnapshotHash,policyRevision}. cohort:revert + docente actual + período editable + política de disminución; devuelve recibo. |
| GET/PUT /api/v1/settings/cohort-policy | Lectura administrativa; escritura cohort:policy:manage exclusiva de admin institucional, con expectedRevision y auditoría. Misma autenticación institucional vigente. |
| GET /api/v1/analytics/tenant (extender) | Añadir bloque cohortCalibrationSummary con período seleccionado/alcance explícito, cobertura y supresiones. Sin sustituir maestría existente ni promediar promedios sin ponderar n. Restringir bloque nuevo a admin. |
| /evaluator/sections/:sectionId/results, /reviews/section/:sectionId, /evaluations/:id, /sessions/:sessionId/status, /my-grades | Extender DTOs aditivamente con baseScore, nota efectiva y metadata autorizada de calibración. Alumno: solo su ajuste; admin no recibe detalle nominal nuevo por esta función. |

Permisos nuevos en packages/domain/src/security/policy.ts: cohort:read (admin/docente), cohort:calibrate y cohort:revert (docente), cohort:policy:manage (admin). El permiso no reemplaza pertenencia; 401 no autenticado, 403 rol sin permiso y 404 recurso ajeno para evitar enumeración. No aceptar tenantId del body/query. No reutilizar isSuperAdmin como bypass académico.

Errores verificables: CALIBRATION_DISABLED, INSUFFICIENT_COHORT, INVALID_SCALE, MIXED_POLICY_SNAPSHOT, COHORT_INTEGRITY_ERROR, COHORT_CHANGED, POLICY_REVISION_CONFLICT, IDEMPOTENCY_CONFLICT, NO_CHANGES, REVERSION_WOULD_DECREASE, COMPOSITION_RECONCILIATION_REQUIRED, COHORT_TOO_LARGE y ACADEMIC_PERIOD_CLOSED. Cada error conserva entradas y ofrece acción coherente: corregir parámetros, revisar pendientes, actualizar/simular de nuevo o consultar recibo.

## 7. UX y visibilidad transversal

Vista nueva mockup/js/views/docente/gauss.js con App.reg('docente','gauss',...), App.secSelector(), App.loadTeacherTutorContext, App.store.server y acciones delegadas App.act. Registrar script en index.html. Reutilizar UI.page, UI.kpi, UI.modal, UI.loading, UI.callout y U.esc. Evitar handlers inline incompatibles con CSP y nuevas dependencias gráficas.

Flujo: seleccionar sección/taller → consultar distribución y cobertura → simular ajuste → revisar antes/después y estudiantes afectados → escribir motivo y confirmar → mostrar recibo exitoso y actualizar nota/historial. Cancelar simulación no cambia notas. Aplicar cierra la confirmación y deja mensaje persistente con «Ver historial»; la ubicación y selección permanecen. Reversión presenta su impacto real y requiere una confirmación diferente.

- Cabecera con período, sección, taller, escala, hora de consulta y alcance. KPIs n/eligibleCount, matriculados actuales, pendientes, media, desviación, mediana y rango solo si el rol/umbral permiten mostrarlo.
- SVG con title/desc, ejes y leyenda de unidades, barras y curva diferenciables sin depender solo del color, tabla HTML equivalente. Responsive 360/768/1440 px, teclado, foco visible, mensajes aria-live, zoom 200% y prueba axe. No declarar conformidad WCAG completa solo por pasar axe.
- Estados: carga, vacío, sin asignaciones, sin notas publicadas, muestra insuficiente, error recuperable, política desactivada, período cerrado, simulación vigente/caducada, aplicación en curso, resultado desconocido y éxito. En todos permanece la salida a revisión o al panel del grupo.
- Clave de caché incluye tenant+usuario+rol+período+sección+assignment+versión de política; descartar respuestas tardías de otro contexto. No guardar notas nominales ni previews en localStorage. Aplicar/revertir invalida claves de gauss, resultados, review, perfil propio e institucional según contexto, sin mezclar sesiones entre roles.
- group.js/review.js: acceso directo al taller seleccionado y distintivo «Ajuste de cohorte»; nota base y nota oficial diferenciadas. profile.js/session.js: mostrar al alumno únicamente su nota, su cambio y explicación permitida, sin media/ranking de compañeros.
- admin/analytics.js: resumen agregado y filtros de período, sin detalle nominal. admin/audit.js: eventos y correlación del lote; no exponer automáticamente motivos libres. admin/academic.js: política de cohortes con estado claro, revisión y confirmación al habilitar la excepción de reversión.
- Actualizar core/help.js/core/i18n.js para explicar la normal como referencia y el control docente. core/router.js se reutiliza sin modificación salvo necesidad demostrada. Estilos acotados a la vista en el archivo de estilos existente identificado por index.html; no rehacer el tema de Daniela.

## 8. Ejecución en cuatro bloques y once tareas

Las órdenes completas están en GAUSS-tasks.jsonl. No repetir exploración general: leer CONTEXT.json y únicamente los objetos de la tarea. Si cambia una huella, revisar ese delta antes de reutilizar evidencia. Cada tarea termina con recibo y commit del cambio validado; no acumular producto sin confirmar.

| Bloque | Tarea | Resultado verificable | Depende de |
|---|---|---|---|
| A — Lectura y reglas | GC01 | Contratos y matemática determinista con casos borde | Aprobación del plan |
| A | GC02 | Política versionada, ledger y RLS migrables | GC01 |
| A | GC03 | Consulta real de cohorte y permisos sin exposición indebida | GC02 |
| B — Integridad de notas | GC04 | Composición compartida compatible con publicación/recuperación | GC02 |
| B | GC05 | Preview y aplicación atómica, auditada e idempotente | GC03, GC04 |
| B | GC06 | Reversión gobernada, delta de ledger separado del cambio visible y recuperación de solicitudes ambiguas | GC05 |
| C — Experiencia | GC07 | Vista docente de lectura y gráfico accesible | GC03 |
| C | GC08 | Simular/aplicar/revertir con feedback y conservación de contexto | GC06, GC07 |
| C | GC09 | Integración docente/admin/estudiante y política institucional | GC08 |
| D — Cierre | GC10 | Regresión focal y E2E integrado del cambio | GC09 |
| D | GC11 | Evidencia, Git coordinado, instalación y activación controlada | GC10 |

Paralelización permitida a nivel de trabajo: GC03 (rutas/consultas) y GC04 (escrituras de notas) después de GC02; GC07 en frontend mientras termina GC04–GC06 en backend. No editar simultáneamente exports, evaluator.routes.ts, contratos compartidos o registros de build. Los runners E2E existentes usan un worker: mantenerlos secuenciales por entorno; no crear agentes ni entornos paralelos sin necesidad/autorización. No hay pasos de generación LIVE.

### Estado de ejecución

| Tarea | Estado | Commit de producto | Evidencia |
|---|---|---|---|
| GC01 | PASS | `a254f56b97dc5c3fdb4ae9fbc8abe6c9ffa23c78` | `evidence/GC01/result.json` |
| GC02 | PASS | `4d284eef86a78721eed0e4da96a28fc357da3327` | `evidence/GC02/result.json` |
| GC03 | PASS | `a1e74cef140e35d406a2040a224502ddcd6cd39f` | `evidence/GC03/result.json` |
| GC04 | PASS | `476ce19f1823d8ff1c341025f172bbf8478f240c` | `evidence/GC04/result.json` |
| GC05 | PASS | `63f4f75edbbe2b1a0193a69134a756893ade0537` | `evidence/GC05/result.json` |
| GC06 | PASS | `3b154bc23b141b3a3215419c288674efbd4ea2df` | `evidence/GC06/result.json` |
| GC07 | PASS | `989836b485139e04bb784ead6c5afaab22f4a76f` | `evidence/GC07/result.json` |
| GC08 | PASS | `16a2032e26af0e3a9496bcf3a8aecc42069f3286` | `evidence/GC08/result.json` |
| GC09 | PASS | `5dd8fd1c4c27adc1c5019c88253430cca9ce3689` | `evidence/GC09/result.json` |
| GC10 | PASS | `c6f5937ae1e086592c5bfd53be255edf95e8996d` (candidato verificado; sin delta de producto) | `evidence/GC10/result.json`, `evidence/GC10/coverage.json` |

La verificación de GC03 se ejecutó en PostgreSQL efímero: build correcto, 134 migraciones aplicadas, 3/3 archivos focales aprobados y 0 skips; el clúster se cerró y limpió. No hubo llamadas LIVE, correos reales, E2E nuevo, ni cambios a la base local. El detalle de iteraciones y hashes está en el recibo GC03.

GC04 compone la nota pedagógica vigente con incrementos activos del ledger durante publicación, aplicación de recuperación y reversión de créditos. La contabilidad y los límites de recuperación permanecen basados en evidencias/puntos propios de recuperación. Verificación focal: 4/4 archivos PASS, build de seis paquetes, 134 migraciones en PostgreSQL efímero y limpieza confirmada; el contrato público del caso de uso conserva `effectivePublishedScore` numérico. No se requería E2E en esta tarea. Sin llamadas LIVE, correo real, ni cambios a la base o runtime local. Recibo y primer intento corregido: `evidence/GC04/result.json`.

GC05 añade preview de solo lectura y aplicación transaccional reservada al docente actualmente asignado. La aplicación revalida autorización, política y hash de población bajo `SERIALIZABLE`; usa clave idempotente y hasta dos reintentos ante serialización/deadlock, y escribe ledger, revisiones y proyección de notas, auditoría y outbox en una sola transacción. Las notas sin cambio no generan revisión; un conflicto de política o snapshot y cualquier fallo inyectado dejan cero efectos parciales. La respuesta pedagógica y la nota base quedan fuera del ajuste. Validación focal: 3/3 archivos PASS, 0 fallidos, 0 omitidos, 0 timeouts; el runner reutilizó el build en caché de los seis paquetes, aplicó 134 migraciones en PostgreSQL efímero y confirmó limpieza. El E2E de interfaz sigue planificado para GC10. Cero llamadas LIVE, correos reales o modificaciones de la base/runtime local. Recibo: `evidence/GC05/result.json`.

GC06 añade vista previa, reversión transaccional e idempotente y consulta paginada de historial/recibos con autorización por actor, tenant y rol. La migración aditiva 0132 separa `applied_delta` (cambio visible de nota) de `calibration_delta` (aporte contable del ajuste), lo que permite quitar solo el ajuste objetivo aunque una publicación posterior y el tope de escala hayan alterado la nota. El valor por defecto sigue bloqueando reversión reductora y ninguna institución quedó habilitada para esa excepción. El recibo de reversión se refleja en auditoría y outbox en la misma transacción.

Validación final de GC06: build de seis paquetes reutilizado desde caché; PostgreSQL efímero aplicó 135 migraciones; `cohort-calibration-revert.test.ts` y `cohort-calibration-concurrency.test.ts` PASS (2/2, 0 fallidos/omitidos/timeouts). Se probaron restauración exacta sin cambios posteriores, preservación de publicación posterior al tope, conservación de otras calibraciones, bloqueo por política con cero escrituras, idempotencia y concurrencia, autorización/privacidad de recibos e historial. Regresión adicional tras GC06: GC05 apply, analítica y worker de publicación LTI PASS (3/3, sin omisiones/timeouts). El runner cerró PostgreSQL; cero llamadas LIVE, correos reales, publicación o cambios a la base/runtime local. Commit de producto GC06: `3b154bc23b141b3a3215419c288674efbd4ea2df`; recibo: `evidence/GC06/result.json`. Siguiente tarea: GC07.

## 9. Pruebas por riesgo y reutilización de evidencia

No se han ejecutado suites durante este diagnóstico: no cambió producto. La baseline acredita el comportamiento anterior; no demuestra el futuro cambio. Pruebas nuevas pequeñas y fixtures compartidas, sin duplicar las de publicación/recuperación.

| Riesgo / obligación | Cobertura requerida |
|---|---|
| Cálculo incorrecto | Unitarias de cohort-statistics: vector canónico, pares/impares, límites de bins, n=0/1/2, sigma=0, supresión, no finitos, redondeo/topes, objetivo inalcanzable exacto y no perjuicio. Propiedades con fast-check existente: after>=before, after<=max, determinismo, monotonía y recuento total. |
| Escritura/pérdida de historia | Integración con rol app_rw: ledger/revisión/auditoría/outbox en una transacción; fallo inyectado revierte todo; base_score/base_revision_id inalterados; replay sin duplicación. |
| Coexistencia | Publicar → calibrar → recuperar → revertir crédito → republicar → revertir calibración; secuencias inversas, topes, varias calibraciones y cambio de sesión oficial. Presupuestos de recuperación idénticos con/sin calibración. No cambiar perfiles de aprendizaje al calibrar. |
| Concurrencia | Dos apply iguales/diferentes; apply contra recuperación/publicación/cierre de período/política; doble reversión; alteración de destinatarios y preview obsoleto. Resultado serializable o 409 explícito, nunca lote parcial ni deadlock sin recuperación acotada. |
| Multitenant/RBAC | Dos tenants con identificadores locales coincidentes; otro docente, exdocente, alumno y sesión de plataforma; IDs de otra sección/asignación/revisión; RLS usando rol runtime real, no solo superusuario de fixture. Sin exposición individual en payload/errores/auditoría de admin. |
| Funciones existentes | Reutilizar y ejecutar solo afectados: grade-revision-source.test.ts, recovery-ledger-source.test.ts, evaluation-query-section-results.test.js, subject-grade.test.ts, grading-parameters.test.js, publication-lti-worker.test.js, academic-period-close.test.ts y security-matrix.test.js según archivos intervenidos. |
| UX | Nueva e2e/cohort-calibration.spec.js: lectura, selector, simular/cancelar, aplicar, recargar, reversión, recibo tras respuesta perdida, 409 y cambio de contexto; consistencia review/group/perfil/audit. Extender/regresar review-ui.spec.js y grading-parameters.spec.js solo si sus consumidores cambiaron. Datos sintéticos y transportes locales. |
| Distribución y accesibilidad | Comparar puntos/bins con backend; estados suprimidos sin datos en DOM/red; teclado/foco, tabla equivalente, contraste, 360/768/1440, axe y cero errores de consola del flujo. |
| Instalación | Migración sobre esquema baseline con datos sintéticos y sobre instalación vacía mediante runner existente; permisos runtime, índices, ausencia de backfill destructivo y aplicación independiente de .env local. |

Comandos canónicos: node scripts/exec/run-disposable-tests.cjs <archivos explícitos> --json --no-skip; node scripts/exec/run-e2e.cjs <specs explícitas>. Ambos wrappers construyen/aislan lo que necesitan; no agregar una compilación completa repetida antes de cada wrapper. Registrar BASELINE_PG_BIN/versión Node si se requieren, sin URLs/contraseñas. Nunca apuntar a los puertos/bases de la app local ni cargar su .env.

Al cerrar GC10, ejecutar solo faltantes del mapa de impacto o pruebas invalidadas por un cambio posterior. Un resultado es reutilizable cuando SHA/huellas de implementación, contratos, fixture, configuración y consumidor siguen iguales. Esto es una comparación mecánica de manifiestos, no un nuevo diagnóstico completo. Si CI exige gates adicionales, registrar el motivo y reutilizar sus recibos sin duplicar ejecución local.

## 10. Evidencia, reanudación y reversión técnica

Formato evidence/GCxx/result.json: taskId, estado, parentReceipt, backendCommit, frontendCommit, entradas/blobIds, cambios, comandos, pass/fail/skip, fallos pendientes, DB efímera/cleanup, liveCalls=0, realEmails=0 y siguiente tarea. Evidencia sintética sin estudiantes reales ni secretos. RESULTS.md solo resume recibos; no usar «completo» con pruebas requeridas fallidas o no ejecutadas.

Reanudación: localizar último recibo/commit válido; repetir únicamente comando fallido o dependencias modificadas. Fallo de infraestructura se registra separado del de producto; conservar logs y dejar que el wrapper elimine solo su clúster. No relanzar suites completas por un error de conexión. Fallo lógico requiere corregir causa y prueba que lo reproduce, sin relajar aserciones para obtener verde.

Rollback: deshabilitar nuevas aplicaciones mediante política, conservar consultas y ledger; hacer forward-fix si ya existen calibraciones. No desplegar la antigua lógica de recuperación/publicación encima de notas calibradas: podría sobrescribirlas. Si todavía no hay datos de la función, revertir commits del delta conservando la migración aditiva inerte. Recuperación desde backup se ensaya solo en entorno desechable; no borrar notas ni ledgers como mecanismo de rollback. La reversión pedagógica es un movimiento auditado distinto del rollback de software.

Git: commits separados por repositorio; frontend primero, luego actualizar el gitlink en backend y asociar el SHA probado. No modificar la etiqueta baseline-2026.12.08 ni reescribir historia. Nueva referencia candidata solo cuando las obligaciones del cambio estén cerradas. No desplegar ni habilitar tenants automáticamente en esta etapa.

## 11. Referencias técnicas de apoyo

El histograma describe centro, dispersión y forma; contrastar con una distribución normal no equivale a demostrar que los datos la siguen ni a atribuir una causa pedagógica: [NIST — Histogram](https://www.itl.nist.gov/div898/handbook/eda/section3/eda33e.htm), [NIST — Normal interpretation](https://www.itl.nist.gov/div898/handbook/eda/section3/histogr1.htm).

La definición del estimador de asimetría debe ser explícita: [NIST — Measures of Skewness](https://www.itl.nist.gov/div898/handbook/eda/section3/eda35b.htm). La alternativa textual/tabular del gráfico debe aportar información equivalente: [W3C WAI — Complex images](https://www.w3.org/WAI/tutorials/images/complex/).

## 12. Criterio de terminación

Docente autorizado puede consultar notas reales, simular, decidir y recuperar el resultado de una operación sin duplicarla; una aplicación nunca disminuye notas; una reversión cumple la política explícita y conserva cambios ajenos; admin y estudiante reciben solo su información permitida; historial/auditoría/outbox concuerdan con la nota oficial; publicación, recuperación, períodos y evaluación existente conservan sus invariantes. Pruebas del delta, recibos y SHAs enlazados, sin llamadas LIVE ni correos reales. Validación pedagógica/visual humana pendiente antes de activar calibración en una institución.
