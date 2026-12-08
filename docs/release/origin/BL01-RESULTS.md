# BL-01 — conciliación documental

**Resultado:** PASS, documentación únicamente · 2026-12-07.

Se reutilizaron los 73 recibos de MT y los inventarios BL-00. Las órdenes HA01a e ID01b ahora apuntan a `0110_mt_subject_offerings.sql` y `0111_mt_identity_claims_policy.sql`, según sus recibos y hashes. No se renombraron ni ejecutaron migraciones. Las referencias de HA04b, HA05a y HA05b quedaron en formato relativo al plan; la ubicación anterior se conserva en `MT-EVIDENCE-INDEX.json` bajo `scopeAdjustments.BL-01`. Los hashes históricos `rawTaskSha256` no se reescribieron.

Se regeneró `MT-EXECUTION-INDEX.json` con el generador existente de IM01c, adaptado solo para fecha 2026-12-07 y el caso final esperado `next=null` con 73/73 PASS. El recibo de origen del generador está en `refresh-execution-index.mjs`. `BASELINE-TRACEABILITY.json` relaciona cada orden con writeSet efectivo, commit publicado, recibo y gate E2E directo/consumidor. Del writeSet corregido, 550/554 rutas existen en el componente publicado; las cuatro locales/omitidas son dos scripts diagnósticos de IA y dos runbooks aún por empaquetar (no lógica de producto). Se revisaron los estados de AP y del plan histórico de Ciencias Básicas conservándolos calificados; BL-01 no los convirtió en PASS ni afirma que sean defectos de integración.

Validaciones documentales: 73/73 recibos resolubles; 48 órdenes con gates de consumidor apuntan a tareas PASS, 23 pruebas directas, una regresión no bloqueante y una deferida a HA09c (incluida HA05c0); hashes de las fuentes indexadas coinciden; los enlaces/JSON parsean y no se detectaron secretos mediante el escaneo de patrones definido.

No se ejecutaron pruebas de producto, llamadas LIVE, correos reales, SQL, migraciones ni escrituras remotas. Esta orden solo cierra trazabilidad. La regresión final de la versión publicada sigue pendiente de BL-04–BL-09. Además, AP-11-06d documenta que el p95 de tres RPC analíticas supera el objetivo previo de 750 ms; queda registrado como riesgo no funcional abierto, no oculto por el estado PASS de MT. **Siguiente lote: BL-02.**


### Pendientes de otros planes que se preservan

La matriz también separa cinco grupos abiertos: destino remoto de recuperación AP-07; validación privilegiada OIDC AP-08; login humano AP-10-06H; NFR de analítica AP-11-06d (p95 de tres RPC excede el objetivo previo de 750 ms; el experimento alterno fue rechazado por benchmark); y revisión visual humana AP-11-UX-06/07. La regresión/export de AP-11-07 tiene evidencia sucesora PASS. La preparación de contenido de Ciencias Básicas mantiene 2 tareas en curso y 10 pendientes. Son riesgos/validaciones de POC explícitos, no evidencia de que el código aprobado falte en GitHub. La baseline final debe presentar esas condiciones con claridad.
