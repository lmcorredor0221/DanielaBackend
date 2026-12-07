# BL-03 · Pruebas y runbooks del paquete

**Resultado:** PASS para el alcance BL-03; pruebas que requieren base, artefactos limpios o E2E permanecen diferidas a sus lotes.  
**Backend probado:** `codex/baseline-consolidacion` · `ff2ef735bb22c9da49827d90b401a1c4d6152778`.  
**Frontend fijado como submódulo:** `7c711b745a186520d7e35249d81a8f6bbe027b76`.  
**Fecha:** 2026-12-07.

## Qué se completó

- Se portaron a DanielaBackend las dos pruebas de aislamiento de autoría y paridad de diagnósticos, con rutas al submódulo y a `packages/domain`.
- Se añadieron el test del refresco del cliente API, el escáner estático de interpolaciones HTML y el benchmark de analítica. El benchmark quedó catalogado para ejecutarse únicamente con el clúster de BL-04 y los artefactos de BL-05.
- Se adaptaron las pruebas del runner y del worker para exigir URLs de DB idénticas, base desechable loopback y entorno de proceso allowlist con IA simulada y claves vacías.
- Se adaptaron dos runbooks, se añadió el catálogo de pruebas, se documentaron las 61 decisiones del mapa de empaquetado y se enlazaron instrucciones desde el README.
- No se portó el escritor histórico de logs: guardaba texto crudo en una ruta fija del monorepo. Los recibos actuales guardan resultados resumidos y saneados.

## Hallazgo y corrección

El escaneo sobre `mockup/js` encontró que el componente de progreso de incorporación interpolaba `totalUnits` y `completedUnits` en `innerHTML` sin validar ni escapar. En F se restringieron ambos valores a enteros seguros, se limitó el progreso al total y se aplicó el escape del frontend antes de insertarlos. El build de F pasó y el submódulo B apunta al commit que contiene la corrección. El escáner ahora reconoce el alias local de `U.esc`; no se agregaron exclusiones para silenciar el hallazgo.

Dos pruebas heredadas también necesitaban corregir su arnés, no reducir sus aserciones: la prueba de aislamiento no cargaba dos funciones de contexto que el creador usa, y tenía una clave de preparación antigua; la prueba API esperaba que se repitiera automáticamente un `POST`, aunque el contrato solo reintenta `GET` tras refrescar sesión. Se completó el contexto de prueba y se verificó el caso equivalente de `GET` seguido de `422`.

## Verificaciones ejecutadas

| Verificación | Resultado |
| --- | --- |
| `node scripts/tests/test-authoring-context-isolation.mjs` | PASS · 4 escenarios; sin DB ni proveedor |
| `node scripts/exec/run.cjs build domain --only --force` + `node scripts/tests/test-authoring-diagnostics.mjs` | PASS · build focal y paridad UI/dominio |
| `node --test scripts/tests/api-refresh-validation.test.cjs` | PASS · 3 casos |
| `node --test scripts/test-database-boundary.test.cjs` | PASS · 2 guardas; el destino inseguro se rechaza antes de conectar |
| `node scripts/check-html-escape.cjs` | PASS · 42 archivos, cero hallazgos restantes |
| `node --test --test-name-pattern='AC01|AC03' ci/verify-artifact.test.cjs` | PASS · 2 verificaciones estáticas |
| `node --check` de los scripts CJS/MJS añadidos; parseo JSON/TOML y allowlist | PASS |
| `npm run build` en danielaFrontEnd | PASS · 60 archivos estáticos |
| `git diff --check` en B y F | PASS |

La prueba `runner.test.cjs` y los casos AC02/AC04 de artefactos no se ejecutaron todavía: el runner de aceptación aplica migraciones y el worker necesita una base loopback temporal y el build limpio. El benchmark crea fixtures SQL sintéticos en un esquema temporal. Se ejecutan en BL-04/05, nunca contra la base de trabajo.

Playwright E2E es el gate BL-07 después de cerrar regresión en BL-06; no corresponde a BL-03. Los binarios `gitleaks` y `pre-commit` no están instalados, por lo que sus comandos quedaron registrados como pendientes para CI controlado; la configuración TOML fue parseada localmente y permite únicamente `.env.example`.

## Límites de seguridad y efectos

- Cero llamadas a LLM/proveedores, correos, publicación o despliegue.
- No se conectó a PostgreSQL ni se ejecutó SQL contra bases persistentes. La prueba de frontera solo confirmó que el pool rechaza la base no desechable antes de conectar.
- No se ejecutó una instalación limpia (`npm ci`) ni la matriz completa de CI; son gates de BL-05/06/08.
- La revisión de secretos con Gitleaks queda pendiente por indisponibilidad local del ejecutable; no se presenta como escaneo completo.

## Siguiente lote

Continuar con **BL-04**: crear clúster PostgreSQL temporal aislado, controlar procesos y transportes, y ejecutar las pruebas que requieren DB solamente dentro de ese entorno. BL-05 puede avanzar de forma independiente si mantiene su clon y outputs separados.
