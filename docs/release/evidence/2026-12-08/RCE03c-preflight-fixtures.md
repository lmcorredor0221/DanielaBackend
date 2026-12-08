# RCE03c — preflight y contrato de fixtures

**Fecha:** 2026-12-08  
**Resultado del lote:** COMPLETE  
**Limitación transferida:** HYBRID queda `BLOCKED` hasta recuperar `results[].actual` en RCE04c.

## Alcance y cambios

- `scripts/exec/run-disposable-tests.cjs` valida las dependencias y los targets explícitos antes de crear PostgreSQL. Rechaza rutas fuera del backend, archivos inexistentes y directorios sin tests que `run.cjs` pueda descubrir.
- `scripts/exec/run-e2e.cjs` valida CLI, Chromium, entradas de build, huella y fixtures antes de iniciar build, navegador o base efímera. Emite un preflight separado por familia. Para HYBRID exige el contrato del replay; otras familias no dependen de ese fixture y siguen ejecutables si la selección incluye ambas.
- El preflight de la base E2E comprueba que `public` exista en la base desechable propia y que el puerto sea efímero. `search_path=schema,public` no se trata como prueba de que `public` exista.
- `test/fixtures/authoring/validate.cjs` valida IDs únicos y completos, resultados permitidos, respuestas registradas en JSON y SHA-256 de los fixtures sobre UTF-8 normalizado a LF. Nunca deriva `actual` desde `expected`.
- `scripts/tests/authoring-fixture-contract.test.cjs` cubre fixture sintético válido, ausencia de `actual`, IDs, etiquetas, replies, hashes y fronteras de preflight.

El validador solo examina los dos fixtures HYBRID requeridos. Los `fixtureSha256` actuales coinciden bajo la convención UTF-8/LF del manifiesto; CRLF del checkout de Windows no se interpreta como corrupción. Se comprueba el formato de `sourceSha256`, pero no se recalcula contra la fuente histórica: no se encontró `evidence/CB03C-HYBRID/eh03a.json` dentro de `docs/release/evidence` de este checkout. RCE04c debe recuperar esa fuente desde la evidencia preservada y verificarla antes de incorporar los resultados observados.

## Evidencia del fixture HYBRID

- Casos del corpus: **28**.
- Resultados del replay: **28**; IDs coincidentes: **28/28**, sin duplicados.
- Replies JSON registrados: **29**; todos los casos tienen al menos uno.
- Valores observados `actual`: **0/28**. El manifiesto conserva `expected`, pero el replay carece del resultado real del evaluador.
- Hashes de corpus y replay: **PASS** con normalización UTF-8/LF.
- Diagnóstico único del validador: `ACTUAL_MISSING`, con los 28 IDs enumerados en el recibo de familia.

No se modificaron `hybrid-corpus.json` ni `hybrid-replay.json`; no se fabricaron valores para desbloquear la prueba.

## Pruebas ejecutadas

Comando focal protegido:

```text
node scripts/exec/run-disposable-tests.cjs scripts/tests/authoring-fixture-contract.test.cjs scripts/exec/run-e2e.test.cjs --json --no-skip --timeout=900000
```

**PASS:** 2 targets / 2; 0 fallidos, 0 omitidos, 0 timeouts. U5 pasó los casos sintéticos, el diagnóstico de los 28 casos actuales y una consulta real a `public` dentro del PostgreSQL efímero. U1 (`run-e2e.test.cjs`) pasó. Se aplicaron 133 migraciones únicamente en el clúster efímero, que el wrapper cerró de forma verificada. El build reutilizó la caché con huella coincidente.

Las tres primeras ejecuciones de esta batería focal detectaron expectativas incorrectas en los negativos sintéticos (el ID inválido no debía contarse también como ID faltante; el hash solo se comprueba cuando se proporciona el directorio; el reply malformado debía pertenecer a un caso registrado). Se ajustaron las pruebas, no el producto. Luego pasaron cuatro ejecuciones focales consecutivas: las últimas incorporan el chequeo real de `public`, el rechazo de directorios sin tests y el aislamiento entre familias en una selección mixta. En total, las siete invocaciones del wrapper crearon y cerraron sus PostgreSQL efímeros; no se repitieron suites de producto ni E2E.

Negativo del wrapper de pruebas:

```text
node scripts/exec/run-disposable-tests.cjs scripts/tests/rce03c-missing-target.test.cjs
```

**BLOCKED antes de crear la base:** `TARGET_MISSING_OR_OUTSIDE_ROOT`; no se inició PostgreSQL.

Preflight HYBRID:

```text
node scripts/exec/run-e2e.cjs e2e/hybrid-science-evaluation.spec.js --project=chromium --retries=0 --output=test-results/recovery
```

**BLOCKED esperado antes de efectos:** CLI y Chromium disponibles; contrato informa `HYBRID_FIXTURE_ACTUAL_MISSING`. `run.json` conserva `cleanupState=not-started` y `completedSpecs=[]`; no hubo build, Chromium ni PostgreSQL para esa invocación. El recibo local de preflight se preservó como [RCE03c-preflight-HYBRID.json](RCE03c-preflight-HYBRID.json).

U2 y U4 no se repitieron: sus archivos y consumidores no cambiaron. U2 se reutiliza desde el recibo final de RCE03a; U3 tampoco se repitió porque `scripts/exec/run.cjs` y `runner.test.cjs` permanecen intactos. No se ejecutó E14 ni la batería E2E histórica, no hubo llamadas LIVE, correo real, publicación ni escritura en PostgreSQL compartido.

## Siguiente paso

RCE04a puede continuar con su familia de autoría. RCE04c es responsable de recuperar y verificar `actual` por ID, preservar `requests` y `answer`, actualizar hashes y habilitar HYBRID antes de ejecutar E14a/E14b.
