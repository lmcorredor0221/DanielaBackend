# RCE04b — evaluación, revisión docente e idempotencia

**Fecha:** 8 de diciembre de 2026  
**Estado:** COMPLETE  
**Alcance:** AC10/E08 y AC11/E09, con datos sintéticos en PostgreSQL efímero. No hubo llamadas a proveedores LIVE, correos reales ni publicación en la POC.

## Resultado

| Caso | Resultado | Run ID | Huella de entrada | Limpieza |
|---|---|---|---|---|
| E09 — sesión, modificación con revisión exacta, publicación y nota visible al estudiante | PASS, 1/1 | `2026-12-08T16-52-33-124Z-20272-94964156` | `9bb6df2dce4b8f622bfd8ec237bfe0a467bc6c17fcf18588a408602b447d70b1` | `verified-by-withCluster` |
| E08 — worker de evaluación en proceso nuevo y replay idempotente | PASS, 1/1 | `2026-12-08T16-54-44-443Z-16508-3893a084` | `4a529a54c333462e2dd82fd19a73ec2e019a42142d2995b0e22877555db31400` | `verified-by-withCluster` |
| E11 — aplicación de candidato, edición y no publicación implícita | PASS, 1/1 | `2026-12-08T17-06-36-558Z-20912-a1dd7faa` | `2cf4d93640c5d98ca2ae1504e2b18b35cc83f5075e96c029e179f1477d557427` | `verified-by-withCluster` |
| E12 — autoría manual, guardado, aprobación y ciclo de nota | PASS, 1/1 | `2026-12-08T17-08-06-610Z-6332-669437d2` | `b4644eb4563d2aad43e7c91b6c65e2afaa62179033554274b376fb6975459510` | `verified-by-withCluster` |

Comandos ejecutados, en orden:

```powershell
node scripts/exec/run-e2e.cjs e2e/ac11-teacher-review-publish.spec.js --grep 'E09: sesión real, modificar con revisión exacta, publicar y mostrar la misma nota al estudiante$' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
node scripts/exec/run-e2e.cjs e2e/ac10-queue-resilience-idempotency.spec.js --grep 'La cola de evaluación es resiliente y procesa idempotentemente tras reinicio$' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
node scripts/exec/run-e2e.cjs e2e/workshop-ai-authoring.spec.js --grep 'Paso 2: Aplicación de candidato IA, edición docente manual y no publicación implícita' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
node scripts/exec/run-e2e.cjs e2e/authoring-ui.spec.js --grep 'D5: autoría manual desde vacío, guardado recuperable, aprobación exacta y ciclo estudiante-evaluación-nota · D04: persistencia de aceptación numérica' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
```

E09 cubrió una sesión estudiantil válida, asignación histórica explícita del docente, evaluación, modificación con `expectedRevision` vigente, publicación y lectura por el estudiante de la nota publicada. La modificación deja la revisión en estado revisado; por contrato el siguiente control es publicar, no volver a solicitar aprobación. El E2E comprobó la nota igual después de recargar.

E08 ejecutó el consumidor del outbox y el replay del evento final mediante procesos Node separados. El primer worker tuvo PID `22992`; el replay, PID `21288`. Ambos trabajos reportaron éxito y el segundo indicó `replayed: true`. El evento `out_final_872729fb044b100765b0a7dcbfff5e6fce88beb1` quedó `PUBLISHED`. Antes y después del replay había una evaluación final y dos ejecuciones de evaluación; las dos ejecuciones corresponden a eventos distintos legítimos (evidencia de pregunta y cierre de sesión), no a una duplicación del evento final. El conteo permaneció `evaluations: 1, runs: 2` tras repetir el evento final.

Recibos incrementales originales:

- E09: `test-results/recovery/2026-12-08T16-52-33-124Z-20272-94964156/01-ac11-teacher-review-publish/cases.jsonl` y `run.json`.
- E08: `test-results/recovery/2026-12-08T16-54-44-443Z-16508-3893a084/01-ac10-queue-resilience-idempotency/cases.jsonl` y `run.json`.
- E08: `test-results/recovery/2026-12-08T16-54-44-443Z-16508-3893a084/01-ac10-queue-resilience-idempotency/e08-process-restart-receipt.json` (identificadores, PID y conteos saneados).
- E11: `test-results/recovery/2026-12-08T17-06-36-558Z-20912-a1dd7faa/01-workshop-ai-authoring/cases.jsonl` y `run.json`.
- E12: `test-results/recovery/2026-12-08T17-08-06-610Z-6332-669437d2/01-authoring-ui/cases.jsonl` y `run.json`.

## Causa y correcciones verificadas

1. **Fixture de autorización incompleto:** asignar `teacher_id` a la sección no crea por sí solo la fila de historial que exige `teacherReadRangesInTransaction`. El fixture E2E ahora crea `section_teacher_assignments`; no se relajó la autorización del producto.
2. **Oráculo de revisión incorrecto:** el test esperaba otra aprobación después de modificar. El estado `MODIFIED` ya registra revisión docente; se corrigió el ciclo para publicar como acción siguiente y verificar su resultado.
3. **Defecto real de producto en el cierre publicado:** el ID `prof_${studentId}_${sectionId}` podía superar el límite `varchar(64)` de `learning_profiles`. `update-learning-profile.ts` conserva IDs cortos y usa un sufijo SHA-256 estable y acotado solo cuando hace falta. E09 verifica la existencia y longitud máxima del ID tras la publicación.
4. **Prueba de reinicio insuficiente:** dos POST y reiniciar solo el listener del mismo proceso no prueban recuperación de worker. E08 consume y repite el evento en procesos propios distintos y confirma PID, evento, resultado y filas persistidas.
5. **Consumidores compartidos del ciclo:** al cambiar el helper, los casos E11/E12 quedaron dentro del alcance de regresión. Sus fixtures no creaban el historial `section_teacher_assignments`, y tampoco acotaban `MATH_TRACE_DIR` al temporal propio. El endpoint auxiliar de trazas intentaba endurecer ACL fuera de la raíz temporal aprobada y el guard bloqueaba correctamente `powershell.exe`; `Promise.all` de la bandeja impedía mostrar la evaluación. Los fixtures ahora declaran la asignación y usan un directorio temporal propio eliminado en `afterAll`. No se amplió la allowlist ni se debilitó el guard.

Durante el diagnóstico hubo ejecuciones focales fallidas que revelaron las causas descritas: ACL fuera del temporal aislado, asignaciones ausentes en fixtures y una expectativa inicial errónea sobre dos eventos legítimos. Se corrigieron los fixtures/oráculos y el ID de producto; E08/E09/E11/E12 terminaron PASS tras esos cambios. No se repitieron las 51 specs históricas ni pruebas ajenas a los consumidores modificados.

## Límites y continuación

El PASS demuestra estos dos flujos sintéticos en Chromium y PostgreSQL efímero, no el comportamiento con datos productivos ni un proveedor externo. La limpieza se verificó por el harness. No se modificó ni publicó una sesión de demo. Sigue vigente el resultado histórico agregado de E2E hasta que otros lotes cierren los residuales; esta evidencia no convierte por sí sola ese gate en PASS.

**Resultado del sublote:** E08/E09 y sus dos consumidores impactados E11/E12 pasan (4/4). No se ejecutaron E10 ni E13 porque no consumen el helper modificado; sus flujos no cambiaron.  
**Siguiente tarea:** RCE04c, restaurar/verificar contratos y fixtures por familia, comenzando por recuperar `results[].actual` del fixture HYBRID desde la fuente preservada, sin derivarlo de `expected`.
