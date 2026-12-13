# Edición del catálogo curricular — 11 de diciembre de 2026

Delta: habilitar edición de competencias, conceptos, objetivos y criterios ya
guardados, incluida la reasignación de la competencia de un elemento. Conservar
los identificadores y el contexto de institución, materia y edición académica.
Consumidores: catálogo docente, consulta curricular y referencias de talleres.
No modifica el contenido de las versiones publicadas de talleres.

Decisión de validación previa: FOCAL + INTEGRATION. Extender PED-CATALOG para
editar desde navegador, cancelar, cambiar relaciones y recargar contra PostgreSQL
aislado; extender academic-offering-curriculum-http para validar aislamiento,
entradas inválidas, retiro lógico y persistencia. REUSE para las pruebas ya
aprobadas de importación, worker, correo y despliegue, cuyo comportamiento no cambia.
No se requieren llamadas de IA ni correo reales. Los datos locales del usuario
y Azure no forman parte de los fixtures.

Estado: implementado y validado en local; sin publicación ni despliegue.

Implementación:

- Frontend `mockup/js/views/docente/pedagogy.js`: botón Editar en los cuatro
  catálogos; formulario precargado, selección de competencia, validación del
  contexto al guardar y conservación del formulario ante errores. La respuesta
  guardada se refleja en estado y se vuelve a consultar el catálogo.
- API `apps/api/src/routes/academic.routes.ts`: PUT de competencia y de elemento
  curricular con autorización docente, RLS, validación de materia/edición y
  competencia activa, retiro lógico y auditoría. No modifica identificadores.
- Contratos `packages/contracts/src/api/academic.schema.ts`: esquemas estrictos
  de actualización derivados de los contratos de creación.
- No requiere migraciones nuevas para esta corrección.

Validación final:

| Comando / obligación | Resultado |
| --- | --- |
| `node scripts/exec/run-disposable-tests.cjs apps/api/test/academic-offering-curriculum-http.test.ts` | PASS; build de paquetes y API, actualización, persistencia, aislamiento entre tenants/materias/ediciones, entradas inválidas y retiro lógico |
| `node scripts/exec/run-e2e.cjs e2e/authoring-ui.spec.js --grep 'PED-CATALOG:'` | PASS, 1 caso, sin reintentos; crea y edita las cuatro entidades, cambia relaciones, cancela, conserva el formulario ante 503 simulado, vuelve a guardar y recarga |
| `PED-ASSOCIATIONS` | PASS, 1 caso; conserva lectura de asociaciones canónicas e históricas de talleres |
| `node --check mockup/js/views/docente/pedagogy.js`, build web y `git diff --check` en ambos repositorios | PASS |
| `npm run demo:local:status` y GET del JavaScript servido en puerto 3000 | API y base listas; HTTP 200 con `pedEditCurriculum` y `Guardar cambios` |

Evidencias E2E: `test-results/recovery/2026-12-11T18-43-24-716Z-24556-5556ebe9/01-authoring-ui`
(catálogo) y `test-results/recovery/2026-12-11T18-41-58-931Z-21228-8d31e1e7/01-authoring-ui`
(asociaciones). La segunda carpeta también conserva el fallo de la primera
versión de la prueba de edición: buscaba una fila de competencias tras recargar
cuando la pestaña Objetivos y Criterios seguía seleccionada. Se corrigió el paso
de navegación y se ejecutó nuevamente el caso; no se relajaron las aserciones.
La reproducción inicial sin botones queda en
`test-results/recovery/2026-12-11T18-37-58-811Z-20548-1c54ff27/01-authoring-ui`.

Las pruebas usan datos y PostgreSQL efímeros; no alteraron el catálogo local del
usuario ni hicieron llamadas de IA, envío de correo o cambios en Azure. El
supervisor local se reinició desde el checkout definitivo para servir los cambios.
