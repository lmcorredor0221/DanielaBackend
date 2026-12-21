# Continuidad de la autoría D145–D258

## Delta antes de ejecutar

- 21 de diciembre de 2026. Rama compartida codex/ux-daniela-20261221. Backend c6ae4be195a84ab257eaa3975f1b2fe6aa4ab2a4 con gitlink c9091ab y frontend activo 6f8e505fd2966f0cc4beba6554d523e6ae48ab7c, sin cambios en su árbol al revisar. Ambos remotos corresponden a los repositorios oficiales. SHA256 inicial de mockup/js/views/docente/creator.js C60A7D9D0573B326D3436E2E6059E37CA4C4629B37D87C3BD430E0B16B9E3C7A.
- Índice de recuperación cerrado, sin órdenes pendientes. FOCAL sobre H22. Primero ejecutar el editor real de evaluación, con plan activado, dos criterios y dos tarjetas. Sólo si se reproduce el bloqueo modificar ese editor. Consumidores afectados por la captura y la edición de componentes, evaluación manual de actividades, edición de documento importado y revisión de propuestas generadas. Repetir tras cada cambio focal con controles de pesos, asociaciones y plan escrito explícitamente.
- INTEGRATION frontend local sobre los 114 controles de creador (incluidos los 43 pendientes). Se cargan las fuentes JS reales en Chromium con Playwright y se simulan el usuario, el contexto académico y las respuestas externas. La instrumentación extrae los eventos, la decisión del controlador, la vista y el estado de edición. No acredita el servidor, modelos, correo ni la calidad pedagógica de contenido generado. Los casos invocados directamente como componentes se registran por separado.
- Cada ejecución tendrá su carpeta de evidencias. Inspección de selectores, reejecución de fallos y comprobación completa con los mismos scripts, sin compilar dist, modificar servicios ni escribir en datos reales.

Comando en DanielaBackend con Python y Playwright instalados, `python scripts/ux/continuidad/autor.py`. Para un subconjunto, pasar los números de caso separados por espacios. `--probe` inspecciona sin crear un resultado validado.

## Ampliación focal D134 y D150

El caso de apertura del borrador sin entrar antes al editor falla en `output/ux2/analitica/antes/D134.json`, con traza en `ejecucion-review.json`. El flujo de revisión solicita preguntas guía mientras se abre el borrador. Si inicializa un espacio ajeno durante esa carga, el control de identidad invalida la petición. FOCAL en la inicialización del catálogo dentro de creator.js. Reproducir desde revisión, conservar el rechazo a respuestas obsoletas y volver a abrir un borrador desde su propio editor. Repetición de D134 en el escenario review del responsable de analítica.

El caso H22 D219 falló en `20261221T221729421358inicial` y pasó en `20261221T221759295834corregido`. En lo sucesivo repetir con validaciones negativas y un plan explícito de dos componentes.

## Ampliación focal H11 y H20

Antes de intervenir, repetir con el mismo título editado, el estado de selección y la revisión que debe figurar al guardar de nuevo. En B/019–022 la respuesta documental no incluyó fases y la guía contenía dos instrucciones numeradas. Reproducir D156 con esa respuesta sintética del servicio y el texto leído. Exigir aviso individual de pendientes y que la rúbrica alternativa no quede preseleccionada. No modificar la extracción del servidor. Comprobar también la incorporación de una pregunta realmente reconocida y el consentimiento individual.

## Resultados focales del creador

Las rutas de ejecución de este apartado parten de `output/ux2/autor/`. Cada identificador tiene el mismo nombre en JSON y en su captura JPEG.

| Control | Antes | Después | Qué comprueba |
| --- | --- | --- | --- |
| D134, D150 | `../analitica/antes/D134.json` | `../analitica/D134.json`, D150 en el lote final | Una apertura desde revisión con el catálogo frío ya no inicializa otro espacio vacío durante la consulta. Sigue activo el control de vigencia de la solicitud. |
| D156, H20 | `20261221T223453475582anterior_H11_H20` | `20261221T223638597340despues_H11_H20_H22` | Se reparte la revisión de la guía B/019–022 en dos líneas numeradas pendientes y se desmarca la rúbrica sugerida. |
| D156, compatibilidad D7/D8 | `20261221T223933221138compatibilidad_prev` | `20261221T223955358583compatibilidad_post` | En una guía sin porcentajes con al menos una pregunta literal y sin rúbrica previa, se conserva la selección que necesitan los recorridos de `e2e/workshop-document-authoring.spec.js`. |
| D181 y D182, H11 | `20261221T223453475582anterior_H11_H20` | `20261221T223638597340despues_H11_H20_H22` | Al guardar otra revisión, el recibo muestra por separado la aplicada y la actual. Al aplazar se conservan selección y texto editable. Restaurar sigue recuperando la sugerencia original. |
| D219, H22 | `20261221T221729421358inicial` | `20261221T221759295834corregido` | Dos criterios de 50 % con una evidencia común y dos logros diferenciados quedan vinculados en ambas estructuras. Una previsualización automática anterior ya no descarta la tarjeta nueva. |
| D219, peso editado | `20261221T223509597970` | `20261221T223638597340despues_H11_H20_H22` | Si el plan ya existe, la validación lee el peso editado en la tarjeta. El 60 % total y el requisito duplicado se rechazan, el reparto coherente 45/55 se acepta. |
| D219, un logro | `20261221T224036557818unico_antes` | `20261221T224053100076unico_despues` | Se puede aplicar, abrir y volver a guardar un solo componente al 100 %. El campo agrupado opcional se omite. Contratos en `packages/contracts/src/activity-plan.ts` y `packages/contracts/src/item-assessment.ts`. |

### Límites de las comprobaciones

La respuesta de lectura de D156 reproduce en memoria los 508 caracteres de la guía B y una extracción sin fases con rúbrica inferida. La muestra de archivo que llega al cliente es sintética. La prueba no ejecuta un analizador de DOCX ni atribuye al servidor la detección de las consignas. El aviso usa las primeras 50 líneas numeradas cuando la propuesta no contiene preguntas y hay texto para cotejar. Se mantienen como líneas para revisar manualmente, pueden ser elementos de cualquier lista. Si hay porcentajes en el texto, incluso fuera de una rúbrica, se solicita selección explícita. El recuperador histórico que no recibe texto no puede mostrar este contraste.

La conservación de H11 usa memoria del editor ligada a la misma operación, espacio de trabajo, borrador y revisión. No guarda los cambios aplazados en el servidor, ni promete restaurarlos tras recargar o salir del editor. La prueba comprueba otro identificador de operación por separado. El recibo refleja la revisión local cargada por el editor. El diagnóstico H22 se comprueba en la edición y reapertura local de una pregunta, sin afirmar publicación o validación remota.


## Cierre del historial y lote completo

D185 en `20261221T224246030838historial_antes` reprodujo la contaminación entre dos propuestas. La B consultada desde el historial se mostraba mientras la operación pendiente seguía siendo A. Tras aplazar, A retenía el texto reservado para B. En `20261221T224323592838historial_despues` la consulta fija la operación inspeccionada y separa la memoria por sesión académica, espacio de trabajo, operación, huella, borrador y revisión. El lote final incluye también la obsolescencia de la revisión y el cambio de grupo antes de aplicar o descartar.

El 21 de diciembre de 2026 se ejecutó `python scripts/ux/continuidad/autor.py --tag cierre` sobre las fuentes con SHA256 de creator.js `E8B8ED07C1F5428154E040A8E4FAA01997FC4D6E05D74D11F82423ADB841B959`. Chromium 145.0.7632.6. Salida definitiva en `output/ux2/autor/20261221T224346358524cierre/`, con copia de la matriz en `output/ux2/autor/casos.csv`. Las carpetas anteriores documentan el desarrollo y las pruebas focales, sin sustituir la última ejecución completa.

- Pasaron D145–D258, 114 casos distintos. 109 usaron controladores del componente real y 5 usaron eventos de la interfaz con servicios simulados. En los 114 se cargó el frontend local. Hay 258 aserciones, 774 eventos, 353 peticiones simuladas y 120 capturas. Se verificaron enlaces de la matriz, aserciones, presencia de capturas, sintaxis del creador y ausencia de errores de navegador.
- Los únicos cuatro fallos de transporte introducidos de forma deliberada fueron la revisión obsoleta D152, la interrupción de lectura D155 y dos respuestas inciertas al publicar D257. Los controladores se recuperaron sin repetir la publicación.
- `D156-lineas.jpg` muestra las dos instrucciones. `D182-reabierta.jpg` muestra el título al reabrir. En esta captura el botón Restaurar propuesta tiene poco contraste visual, sin medición colorimétrica. `D185-historica.jpg` identifica el texto reservado para la operación B. `D219-tarjetas.jpg` y `D219-plan.jpg` ilustran el reparto y la reapertura.
- Para repetir los hallazgos basta `python scripts/ux/continuidad/autor.py 150 156 181 182 185 219`. Los casos de componente invocan algunos controladores directamente, por lo que este resultado no mide descubribilidad o autonomía docente ni acredita el servicio desplegado.
