# Integración de la importación curricular — 2026-12-11

## Alcance y selección de validación

Integrar el commit local `f10831918eb5e7be2b3d09fc1729c57cdb571490`
con `origin/main` (`823e2562d13487f3d85580181156d0ab765fa3ef`), conservando
la historia y los cambios publicados de carga progresiva y Brevo.
Frontend fijado en `b30dc847d0f62deaccab19e0a01113e22f99f0fa`.

Delta: extracción del programa de una asignatura en fragmentos, recuperación
de respuestas truncadas y combinación de propuestas para revisión docente.
Consumidores: AuthoringImportService, prompt curricular, gateway y endpoint
`POST /api/v1/authoring/parse-document`. No cambia el contrato de aprobación.

Decisión previa: **FOCAL + INTEGRATION**. Compilar y ejecutar la nueva prueba
`authoring-curriculum-import.test.js`, la integración HTTP `academic.test.js`,
`document-authoring-recovery.test.js`, `documents.test.js` y
`packages/ai-gateway/test/preserve-truncated-output.test.js` en PostgreSQL
desechable. Proveedores simulados; sin correos, llamadas IA reales ni despliegue.
REUSE de la evidencia cerrada para módulos ajenos al delta. GitHub exige además
su workflow Baseline de regresión completa antes del merge; se conserva ese gate.

La prueba nueva cubre documentos cortos y >30.000 caracteres, contenido final,
deduplicación, ejecución secuencial, recuperación con encabezados largos,
truncamiento permanente, tamaño máximo, JSON/esquema inválidos, fallo de proveedor,
presupuesto con consumo truncado, límite de colecciones, aislamiento entre tenants
y prohibición de incorporar currículo sin revisión.

## Resultados

- Compilación PASS; cinco archivos de prueba PASS, cero fallos, omisiones o
  timeouts. La nueva prueba ejecuta once escenarios, incluidos dos tenants
  concurrentes. PostgreSQL temporal cerrado por el runner tras la validación.
- Correcciones adicionales de la revisión: el contexto del encabezado se reduce
  junto con el fragmento; cada ejecución del gateway admite un solo intento,
  de modo que la recuperación y su consumo no oculten reintentos internos.
- La primera ejecución detectó la ausencia de ese límite de intentos; después
  de corregirlo, la selección completa anterior pasó. El límite de 1.000.000
  de tokens por operación y las cuotas institucionales existentes se conservan.
  Ese límite es un techo, no una reserva facturada ni el consumo esperado.
- Recibo local saneado: [curriculum-import-validation-20261211.json](evidence/curriculum-import-validation-20261211.json).
  El workflow `Baseline / Backend baseline` de la PR registra la verificación
  Linux/Node 22, artefacto y regresión completa antes de integrarse en `main`.
- El tag `baseline-2026.12.08` conserva su significado histórico. La continuidad
  actual se publica en `main`; no se modifica ni se vuelve a crear la etiqueta.
- Alcance operativo: sincronización Git únicamente. Azure conserva la versión
  previamente desplegada; esta integración no dispara el workflow manual de release.
