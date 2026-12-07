# Flujo de contribución de la línea base

Los repositorios fuente de producto son `DanielaBackend`, `danielaFrontEnd` y `RuwaLanding`. AgenteTT conserva planes y evidencias históricas; desde BL-02 no se hacen cambios de producto en sus copias. El repositorio backend es dueño de API, workers, paquetes, migraciones y pruebas de servidor. El frontend se edita únicamente en `danielaFrontEnd`. Ruwa permanece independiente.

## Cambio de frontend

1. Crear una rama `codex/<lote>` en `danielaFrontEnd`, editar y validar allí.
2. Revisar diff y publicar/mergear el commit aprobado del frontend.
3. En una rama `codex/<lote>` de `DanielaBackend`, actualizar el gitlink `mockup/` al SHA exacto publicado. No editar/commitear el contenido del submódulo como si perteneciera al backend.
4. Compilar y probar el backend con `git submodule update --init --recursive`; registrar ambos SHAs.

## Cambios de backend o Ruwa

Trabajar en la rama de su propio repo. Cada lote registra objetivo, rutas, pruebas aplicables, resultado y SHA; no se envía credencial ni archivo `.env`. Los cambios de Ruwa no se mezclan con builds de Daniela.

## Cierre de cada lote

- Partir del candidato descrito en `BASELINE-CANDIDATE.json`; no reescribir tags ni historia remota.
- Ejecutar pruebas del delta según `BASELINE-PACKAGING-MAP.json` y el catálogo de BL-03; antes de release ejecutar los gates completos del plan de consolidación.
- Capturar `git status`, SHA probado, submódulo, comandos, PASS/FAIL/SKIP y evidencia saneada. Nunca llamar al proveedor IA ni enviar correo real durante suites automáticas.
- Revisar ignore rules: no ocultar archivos necesarios en `.git/info/exclude`; los archivos personales/secretos permanecen fuera de Git.
- Hacer commit pequeño, publicar vía PR/checks cuando estén configurados y verificar la referencia remota. No usar `--force` para corregir historia publicada.

`BASELINE-CANDIDATE.json` es provisional. La etiqueta estable conjunta solo se crea cuando BL-04 a BL-10 pasan o cada limitación queda explícitamente aceptada y documentada.
