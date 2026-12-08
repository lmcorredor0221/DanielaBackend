# Flujo de contribución de la línea base

## Plan vigente de cierre

Desde la revisión del 8 de diciembre de 2026, consultar primero [el índice de ejecución](recovery/EXECUTION-INDEX.json), [el plan de recuperación actualizado](recovery/RECOVERY-PLAN.md) y [sus órdenes](recovery/RECOVERY-tasks.jsonl). Estas instrucciones gobiernan los pendientes y sustituyen las órdenes antiguas de ejecutar suites sin selección. `origin/BASELINE-*` y el manifiesto preliminar conservan sus cortes históricos; no son la referencia del candidato actual ni justifican repetir lotes cerrados.

Antes de cada prueba, documentar el delta, los consumidores y la decisión REUSE/FOCAL/INTEGRATION/SUITE_JUSTIFIED. La depuración de pruebas se realiza después de estabilizar y demostrar cobertura; una retirada no se cuenta como PASS. Los cambios exclusivos de documentación validan referencias, sintaxis y paridad del árbol de producto, sin otra regresión funcional.

Los repositorios fuente de producto son `DanielaBackend`, `danielaFrontEnd` y `RuwaLanding`. AgenteTT conserva planes y evidencias históricas; desde BL-02 no se hacen cambios de producto en sus copias. El repositorio backend es dueño de API, workers, paquetes, migraciones y pruebas de servidor. El frontend se edita únicamente en `danielaFrontEnd`. Ruwa permanece independiente.

## Cambio de frontend

1. Crear una rama `codex/<lote>` en `danielaFrontEnd`, editar y validar allí.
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
