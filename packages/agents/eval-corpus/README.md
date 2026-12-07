# Corpus histórico de evaluación (H003)

`adversarial.jsonl` contiene 180 casos con la salida de extracción del evaluador guardada como `llmOutput`. La prueba `packages/agents/test/corpus.test.js` reproduce esas salidas en `EvaluationService` localmente. No llama a un LLM, al gateway, a la API ni a la base de datos. Es un replay de regresión del contrato del servicio, no una prueba de integración ni una calibración pedagógica aprobada.

## Campos actuales

- `id`, `category`, `workshopTitle`, `phaseName`, `question`, `studentResponse` y `expectedSolution` describen el caso histórico.
- `rubricCriteria` contiene los criterios de rúbrica; `llmOutput` es la salida guardada que se reproduce.
- `expectedDecision` conserva la decisión histórica esperada (`CLARIFICATION_REQUESTED`, `ESCALATED_TO_TEACHER` o `AUTO_PUBLISHED`).
- `maxAllowedLevel` conserva el tope histórico usado para vigilar propuestas excesivas.
- `assignmentEvalMode` puede indicar la modalidad de evaluación.

El corpus actual no contiene revisión humana acreditada, asignatura/grado consistentes ni evidencia verificable de ayudas e intentos. Por eso la prueba informa etiquetas sin concordar, autonomía ausente y resultados que no se pueden evaluar; no cambia las etiquetas para igualarlas al servicio ni las presenta como verdad docente.

## Interpretación de métricas

- `level: null` / `abstention: true` significa que no se produjo propuesta. No debe convertirse en nivel 1 ni contarse como una nota incorrecta.
- `legacyFalseNegativeFlags` reproduce únicamente el indicador histórico (`maxAllowedLevel === 3` y `(level ?? 1) < 2`). `legacyFlagsThatAreAbstentions` y `legacyFlagsWithUnverifiableMath` permiten ver si esas banderas eran propuestas bajas o abstenciones seguras. No son una tasa de falsos negativos validada.
- `historicalDecisionMismatches` compara el servicio con una etiqueta no revisada. Informa discrepancias por ID, no mide por sí sola calidad pedagógica.
- `falseHigh` solo cuenta casos con una propuesta existente por encima del tope. `badAutoPublish` compara contra la decisión histórica y es un control de regresión, no una validación de publicación persistida.
- `meanPerCaseGroundingRatio` es la media entre casos con ratio; `casesWithGroundingRatio` da ese denominador. `meanAllCaseGroundingRatioWithMissingAsZero` reproduce el denominador anterior imputando cero a casos sin extracción. Ninguna de esas métricas es precisión por cita.
- `expectedHighOutcomeAssessable` excluye casos sin contexto de autonomía verificado, propuesta o verificación matemática disponible. No completar esos campos con valores inferidos o sintéticos.

La prueba de API/worker es independiente y usa el fixture desechable CT00 en `apps/api/test/tutor-math-http-source.test.js`. Ese smoke valida rutas reales con proveedor HTTP controlado, incluyendo abstención matemática. No ejecuta las 180 filas a través de la API. El antiguo `apps/api/test/pedagogical-corpus.test.js` fue retirado: aunque su nombre sugería integración, escribía un usuario con `tenantId='inst_andina'` y luego solo llamaba al servicio con un puerto simulado; no ejercitaba gateway, endpoint ni worker.

## Cohorte de ciclo actual TT11 L3

`workshop-lifecycle.jsonl` es un fixture versionado separado del corpus histórico de 180 filas. Cada caso usa una institución sintética y declara modalidad de creación (`MANUAL`, `AI` o `DOCUMENT`), asignatura/grado, snapshot de taller publicado solo para la prueba, modalidad de conocimiento, fuente autorizada, respuesta, evidencia de intentos/ayudas y expectativas del contrato de ejecución. La creación mixta se representa con su modalidad real y una secuencia de operaciones (documento, edición manual y/o IA); no se inventa un cuarto `creationMode` que el contrato no admite.

El runner `packages/agents/test/helpers/workshop-lifecycle-corpus-runner.js` valida procedencia, nivel de ayuda entregado, revisión pendiente y el límite de fuentes. Luego reproduce una salida fija de extracción en `EvaluationService` sin LLM, gateway, API ni BD. Los resultados prueban invariantes técnicos del servicio: math status, contexto, presencia/ausencia de propuesta y escalamiento; no son etiquetas pedagógicas aprobadas ni una medición de calidad LIVE. Los hashes de snapshot se derivan del contenido sintético y se imprimen en el test.

Todos los casos están `PENDING_REVIEW`, con `reviewerId` y `reviewedAt` nulos. Los campos `expectedRuntimeContract` son oráculos de seguridad/revisión propuestos por ingeniería y no certifican una etiqueta docente. El corpus contiene respuesta correcta dentro del dominio, pasos inconsistentes con respuesta final correcta, matemática no verificable, prosa ambigua, contexto ausente/contradictorio, cita inventada, niveles 1–3 de ayuda, ayuda con solución bloqueada y fuente ajena filtrada en `STRICT_DOCS`.

Límite de cobertura: `EvaluationService` recibe fragmentos RAG ya autorizados y no recibe IDs de fuente permitidos/ajenos; la consulta real se protege antes, en `RagService`. Por eso los casos de límite de fuente se almacenan como `GUARD_ONLY` y el gate funcional es `apps/api/test/rag-scope-source.test.ts`, no el replay offline. De igual manera, el evaluador recibe el total de ayudas del ledger pero no texto de ayudas; la fuga se bloquea antes de persistir en `assertSafeHelp` y su gate es `apps/api/test/help-cycle-source.test.ts`. Los casos guard-only no se cuentan como evaluaciones.

## Revisión y ampliación futura

No editar `expectedDecision`, `maxAllowedLevel` o las salidas históricas solo para hacer pasar el replay. La futura cohorte versionada debe identificar materia, grado, modalidad, procedencia del contenido, evidencia/contexto, resultado esperado por capa y estado de revisión (`PENDING_REVIEW` o `APPROVED` con revisor, fecha y hash). Un agente puede preparar propuestas de etiquetas; únicamente una revisión docente real puede aprobarlas. Los casos matemáticos fuera del dominio exacto se conservan como no verificables hasta ampliar el motor con gramática y pruebas que demuestren que no aprueba razonamientos incorrectos.
