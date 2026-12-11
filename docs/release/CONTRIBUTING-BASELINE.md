# Flujo de contribución de la línea base

## Plan vigente de cierre

Desde la revisión del 8 de diciembre de 2026, consultar primero [el índice de ejecución](recovery/EXECUTION-INDEX.json), [el plan de recuperación actualizado](recovery/RECOVERY-PLAN.md) y [sus órdenes](recovery/RECOVERY-tasks.jsonl). Estas instrucciones gobiernan los pendientes y sustituyen las órdenes antiguas de ejecutar suites sin selección. `origin/BASELINE-*` y el manifiesto preliminar conservan sus cortes históricos; no son la referencia del candidato actual ni justifican repetir lotes cerrados.

Antes de cada prueba, documentar el delta, los consumidores y la decisión REUSE/FOCAL/INTEGRATION/SUITE_JUSTIFIED. La depuración de pruebas se realiza después de estabilizar y demostrar cobertura; una retirada no se cuenta como PASS. Los cambios exclusivos de documentación validan referencias, sintaxis y paridad del árbol de producto, sin otra regresión funcional.

Los repositorios fuente de producto son `DanielaBackend`, `danielaFrontEnd` y `RuwaLanding`. Desde la consolidación local del 11 de diciembre se usa una sola copia por repositorio, descrita en [LOCAL-WORKSPACE.md](../runbooks/LOCAL-WORKSPACE.md). El checkout de `danielaFrontEnd` es el submódulo `DanielaBackend/mockup`, con su propio remoto e historia Git. AgenteTT conserva únicamente archivo histórico; no es una copia de producto. El repositorio backend es dueño de API, workers, paquetes, migraciones y pruebas de servidor. Ruwa permanece independiente.

## Cambio de frontend

1. Crear una rama `codex/<lote>` en el repositorio `danielaFrontEnd` situado en `DanielaBackend/mockup`, editar y validar allí. Trabajar sobre el checkout único, sin nuevos clones/worktrees rutinarios.
2. Revisar diff y publicar/mergear el commit aprobado del frontend.
3. En una rama `codex/<lote>` de `DanielaBackend`, actualizar el gitlink `mockup/` al SHA exacto publicado. No editar/commitear el contenido del submódulo como si perteneciera al backend.
4. Compilar y probar el backend con `git submodule update --init --recursive`; registrar ambos SHAs.

## Cambios de backend o Ruwa

Trabajar en la rama de su propio repo. Cada lote registra objetivo, rutas, pruebas aplicables, resultado y SHA; no se envía credencial ni archivo `.env`. Los cambios de Ruwa no se mezclan con builds de Daniela.

## Cierre de cada lote

- Partir del candidato del índice vigente de recuperación mientras `BASELINE-CURRENT.json` no exista; después, usar ese índice de baseline estable. `BASELINE-CANDIDATE.json` sigue siendo un recibo preliminar hasta reconciliarlo. No reescribir tags ni historia remota.
- Ejecutar pruebas del delta según el plan vigente, el mapa de empaquetado y el catálogo revisado. Antes de release satisfacer los gates con evidencia transferible o pruebas pendientes justificadas; no interpretar «gates completos» como repetir automáticamente todas las suites.
- Capturar `git status`, SHA probado, submódulo, comandos, PASS/FAIL/SKIP y evidencia saneada. Nunca llamar al proveedor IA ni enviar correo real durante suites automáticas.
- Revisar ignore rules: no ocultar archivos necesarios en `.git/info/exclude`; los archivos personales/secretos permanecen fuera de Git.
- Hacer commit pequeño, publicar vía PR/checks cuando estén configurados y verificar la referencia remota. No usar `--force` para corregir historia publicada.

La etiqueta estable conjunta solo se crea cuando los gates aplicables del plan vigente están acreditados. Una limitación externa documentada no habilita declarar estable una función requerida con fallos críticos de seguridad, aislamiento, integridad o instalación.

## Baseline estable del 8 de diciembre de 2026

Punto de partida: `baseline-2026.12.08` y `BASELINE-CURRENT.json`. El cierre está documentado en `recovery/CLOSURE.md`; no reiniciar el diagnóstico de los 99 fallos históricos, ya resueltos. El catálogo conserva 254 casos E2E y sus obligaciones, con títulos sucesores explícitos.

Antes de cerrar un lote, conservar el recibo saneado, commit de producto, hashes de entradas y consumidores. Hacer commit inmediatamente después de validar; no acumular correcciones aprobadas sin versionar. Comparar hashes del blob de Git para paridad Windows/Linux, separándolos de los bytes CRLF del checkout. La caché de build valida también los outputs.

Al integrar una PR, comprobar igualdad del árbol probado y el del merge. Una ejecución automática duplicada sobre el mismo árbol puede cancelarse con motivo y referencia al resultado PASS; nunca se cancela para ocultar un fallo. Los commits solo de documentación conservan el check requerido sin repetir suites de producto. Si cambia código, pruebas, configuración, lock o gitlink, seleccionar las obligaciones afectadas y registrar el motivo antes de ejecutarlas.

Los fallos nuevos se agregan como incidentes del nuevo delta. No reemplazar el saldo actual por cifras históricas ni sumar ejecuciones repetidas como casos distintos. Ninguna retirada de test cuenta como PASS: exige requisito retirado o sucesor que conserve su cobertura.
