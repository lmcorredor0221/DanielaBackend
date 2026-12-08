# RCE04a — Reapertura y recuperación de autoría

- Fecha: 2026-12-08 (America/Bogota)
- Estado: **PASS**, lote cerrado
- Alcance: representantes E01 y E02; no suite completa de autoría
- Entorno: runner protegido, PostgreSQL efímero propio, Chromium, Node v25.7.0, Playwright 1.65.1
- Run: `2026-12-08T16-16-56-788Z-11924-c1cc4e96`
- Fingerprint: `21b9dcb0a57ac0c109c35a5ff099db2ac7a55755307198b8c316e01406fe86ee`
- Limpieza: `verified-by-withCluster`

## Causa

En la reproducción previa, la API de `generation/latest` respondía HTTP 200, pero al reabrir no aparecía el progreso ni el editor de diseño recuperado. La recuperación del cliente descartaba respuestas cuando el epoch del contexto cambiaba, aunque siguieran seleccionados el mismo tenant, usuario, periodo, offering, sección y borrador. La reapertura también esperaba la carga opcional de fuentes antes de abrir la vista y consultar el estado persistido. En el fixture, la siembra de sección podía competir con la carga asíncrona de contexto iniciada por el montaje.

## Corrección

- `mockup/js/views/docente/creator.js`: recuperación asociada al ID de borrador y a la clave íntegra del contexto; el cambio de epoch por sí solo ya no descarta una respuesta del mismo borrador y contexto. La vista se abre y consulta `generation/latest` antes de esperar las fuentes opcionales.
- `e2e/fixtures/authoring-page-context.js`: espera y completa `loadTeacherTutorContext()` antes de sembrar la sección sintética.
- Se conservan las comprobaciones de tenant/usuario/periodo/offering/sección/borrador. No se alteran permisos, política de revisión ni publicación.

## Pruebas ejecutadas

Comando exacto:

```powershell
node scripts/exec/run-e2e.cjs e2e/workshop-ai-authoring.spec.js --grep 'P10-04c: muestra el progreso verificado y reanuda desde Q2 tras recargar sin duplicar preguntas|P11-04: retry-design conserva evidencia y límites sin publicar' --project=chromium --retries=0 --trace=retain-on-failure --output=test-results/recovery
```

| Caso | Resultado | Evidencia comprobada |
|---|---|---|
| E01 / P10-04c | PASS, 11.5 s | Tras recargar y reabrir el borrador, muestra `1 verificadas · 2 redactadas · 1 sin iniciar`, reanuda en Q2 y completa Q3 sin volver a generar Q1/Q2. |
| E02 / P11-04 `retry-design` | PASS, 8.3 s | Reabre el editor de diseño con evidencia y límites; retry queda disponible; errores 409 de hash/revisión adulterados se rechazan; borrador permanece DRAFT y no se publica. |

Total: 2 casos, 2 PASS, 0 FAIL, 0 omitidos, 0 timeouts. El runner reporta `PASS`; no hubo llamada LIVE a proveedor ni envío real de correo. Los logs HTTP 409 corresponden a negativos intencionales que el E02 afirma como rechazados.

## Reintentos previos y alcance

Tres ejecuciones anteriores del par E01/E02 fallaron al reabrir, antes del ajuste. La traza ubicó el límite en la recuperación del estado cliente tras una respuesta exitosa, no en pérdida del registro del servidor. Tras corregir el ciclo, ambos representantes pasan juntos. No se repitió la suite histórica completa ni se cerraron consumidores no alcanzados por estos dos flujos; E03–E07 se ejecutan solo si RCE04b/c o un delta concreto los requiere.

## Archivos y recibos

- Fuente frontend: `mockup/js/views/docente/creator.js` (submódulo F).
- Fixture: `e2e/fixtures/authoring-page-context.js`.
- Spec cubierta sin cambio: `e2e/workshop-ai-authoring.spec.js`.
- Resumen protegido: `test-results/recovery/2026-12-08T16-16-56-788Z-11924-c1cc4e96/run.json`.
- Selección: `test-results/recovery/2026-12-08T16-16-56-788Z-11924-c1cc4e96/selection.json`.

No se hizo commit/push, llamada LIVE, correo real, publicación académica, escritura en PostgreSQL compartido ni purga de datos de negocio.
