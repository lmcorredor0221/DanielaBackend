# Operación de calibración de cohortes

## Alcance y estado inicial

La calibración permite que un docente asignado proponga y, tras una decisión explícita, aplique un ajuste positivo a las notas oficiales publicadas de una cohorte. No recalifica las respuestas, no cambia el aprendizaje registrado y no sustituye el juicio pedagógico.

La funcionalidad queda **deshabilitada por defecto por institución**. La implementación está limitada a la escala oficial 0–5, a una sección y asignación publicadas por operación, y a los permisos descritos aquí. La supresión de grupos pequeños reduce la exposición de agregados; no constituye privacidad diferencial ni anonimato garantizado. La revisión pedagógica y visual humana y la activación explícita por institución siguen pendientes.

## Roles y controles

- **Administrador institucional:** configura la política de su tenant en **Estructura académica → Ajustes de cohorte**. El backend versiona cada cambio mediante `expectedRevision`. El administrador consulta métricas agregadas y suprimidas; no puede simular ni aplicar una calibración individual.
- **Docente actualmente asignado:** consulta cohortes de sus secciones, simula, aplica con motivo y revisa el historial. Debe confirmar el impacto antes de aplicar. Cancelar no escribe. Una respuesta incierta se recupera con la misma clave de solicitud; no se crea una clave nueva para reintentar.
- **Estudiante:** consulta únicamente sus notas base y efectiva y el resumen propio permitido por la política. No recibe notas, distribución ni ranking de otros estudiantes.
- **Superadministrador de plataforma:** no obtiene acceso a calificaciones individuales por esta función.

## Configuración institucional

1. Ingresar con el rol de administrador institucional del tenant objetivo.
2. Abrir **Estructura académica → Ajustes de cohorte** y verificar la revisión vigente.
3. Configurar el umbral de supresión y métodos autorizados de acuerdo con la política académica institucional. El valor inicial del sistema es `minCohortSize=5`.
4. Mantener `calibrationEnabled=false` hasta completar revisión humana y autorización de la institución. Para activar, seleccionar expresamente la opción habilitada y guardar la revisión.
5. Mantener `allowDecreaseOnRevert=false` salvo aprobación institucional separada. Si se habilita, el cambio se versiona y el docente aún debe revisar y confirmar cada reversión reductora con motivo.
6. Confirmar la revisión persistida tras recargar. Un conflicto de revisión exige recargar y volver a revisar la política; nunca debe repetirse el guardado con una revisión antigua.

Valores iniciales del repositorio: calibración deshabilitada, mínimo de cinco estudiantes, máximo de 1.000 notas por operación, métodos `POSITIVE_DELTA` y `TARGET_MEAN`, historial de estudiante `OWN_SUMMARY` y disminución por reversión deshabilitada.

## Flujo docente

1. Seleccionar la sección y una asignación publicada concreta. La población se limita al tenant, período, sección y asignación autorizados.
2. Consultar la distribución y los contadores de cobertura. Las notas no publicadas, revisiones pendientes e inconsistencias se informan por separado; no se convierten en ceros.
3. Elegir el método permitido y solicitar una simulación. Revisar población, notas antes/después, redondeo, límites y resultado no alcanzable cuando corresponda.
4. Cancelar si el impacto no es adecuado. La cancelación no crea ledger ni cambia notas.
5. Para aplicar, confirmar el impacto vigente e ingresar un motivo. El servidor revalida autorización, política y snapshot dentro de una transacción. No aplicar una simulación obsoleta.
6. Si la respuesta se pierde, consultar/recuperar el recibo con la misma clave idempotente. No inferir que hubo rollback ni enviar otra operación independiente.
7. Consultar el historial. Una reversión siempre requiere su propia simulación y motivo; si puede reducir notas, la política debe permitirlo explícitamente.

La publicación oficial de una evaluación y los créditos de recuperación mantienen sus reglas existentes. La calibración conserva la nota base, crea revisiones auditables y no cambia la evidencia de aprendizaje ni los presupuestos de recuperación.

## Endpoints y superficies

- `GET /api/v1/settings/cohort-policy` y `PUT /api/v1/settings/cohort-policy`: consulta y versionamiento de la política institucional.
- `GET /api/v1/analytics/section/:sectionId/gauss?assignmentId=…`: analítica de la sección y asignación según rol.
- `POST /api/v1/evaluator/sections/:sectionId/calibrations/preview`: simulación sin mutaciones.
- `POST /api/v1/evaluator/sections/:sectionId/calibrations`: aplicación explícita, transaccional e idempotente.
- `GET /api/v1/evaluator/sections/:sectionId/calibrations`: historial o recuperación autorizada de recibo.
- `POST /api/v1/evaluator/calibrations/:calibrationId/revert-preview` y `POST /api/v1/evaluator/calibrations/:calibrationId/revert`: simulación y reversión gobernada.
- `GET /api/v1/analytics/cohort-calibrations`: resumen institucional agregado por período, con supresión.

## Migraciones, respaldo y reversión operativa

La línea base incluye las migraciones aditivas `0131_cohort_calibration.sql` y `0132_cohort_calibration_revert_delta.sql`; el conjunto validado contiene 135 archivos de migración. La instalación usa el migrador existente (`npm run db:migrate`) después de configurar el entorno de base de datos correspondiente y verificar el respaldo según el procedimiento institucional.

Las tablas de política y ledger están aisladas por tenant y el ledger es append-only. **No eliminar las tablas, filas, revisiones ni eventos para revertir una versión.** Ante un incidente, primero deshabilitar `calibrationEnabled` para detener nuevas operaciones y conservar historial, recibos y auditoría. Corregir el código con un commit nuevo y migraciones compatibles hacia adelante. Si se debe neutralizar una calibración ya aplicada, usar el flujo de reversión gobernada; nunca editar notas directamente en SQL ni borrar el ledger.

La referencia previa de la línea base sigue disponible en el historial Git local. El cierre GC11 no publica ni despliega y no reescribe ni mueve etiquetas existentes.

## Verificación segura

Las pruebas deben usar los runners aislados y datos desechables, sin llamadas LIVE, proveedores de IA/IdP, correo real, publicación ni alteraciones a la base local:

```powershell
node scripts/exec/run-disposable-tests.cjs apps/api/test/cohort-visibility.test.ts apps/api/test/evaluation-query-section-results.test.js apps/api/test/grading-parameters.test.js --json --no-skip
node scripts/exec/run-e2e.cjs e2e/cohort-calibration.spec.js
```

Los recibos `docs/plans/analitica-cohortes/2026-12-08/evidence/GC01` a `GC10` documentan el alcance probado y evitan repetir suites si los archivos consumidores no cambiaron. Validación humana de los criterios pedagógicos, revisión visual en la demo y autorización de activación por tenant no quedan sustituidas por las pruebas automatizadas.
