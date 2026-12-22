# Delta previo · analítica y revisión docente D087–D144

## Alcance

Rama compartida codex/ux-daniela-20261221 en el checkout canónico. El punto de partida del backend es c6ae4be195a84ab257eaa3975f1b2fe6aa4ab2a4 y el del frontend 6f8e505fd2966f0cc4beba6554d523e6ae48ab7c. Al iniciar, el backend indicaba un gitlink de mockup distinto y el árbol del frontend estaba limpio. El índice de recuperación conserva la línea base cerrada. Este lote aborda decisiones sobre E2, desempeño intermedio, y dos posibles defectos nuevos.

- H25. Verificar en review.js si una corrección hereda el motivo de una decisión previa sobre la misma evaluación.
- H26. Verificar en gauss.js si el recibo y el historial de un ajuste o una reversión exponen el identificador que devuelve el servicio.
- Consumidores. Panel docente, detalle de estudiante, seguimiento del grupo, refuerzo, cierre, configuración de evaluación, revisión de entregas y distribución de notas. Cambios de producto limitados a las dos vistas con defecto reproducido. Sin tocar dist, API ni datos reales.

## Decisión previa de prueba

FOCAL. Ejecutar primero cada reproducción con aserción negativa sobre el original y después sobre la corrección, conservando resultados separados. Las pruebas dedicadas deben cubrir la decisión explícita y la consulta por teclado del identificador. Ejecutar las verificaciones de sintaxis y diferencias limitadas a los archivos modificados.

INTEGRATION. Ejecutar en Chromium mediante Playwright contra index.html, cargador, rutas y vistas reales de mockup servidas por HTTP de bucle local. Las respuestas de interfaz se controlan con datos sintéticos. Registrar por función la interacción, aserciones y captura. Comprobar los cambios observables y las peticiones emitidas. No se infiere validación del servidor, entrega de correo, calidad del proveedor ni ejecución espontánea de una persona.

REUSE. Las sesiones históricas Y y Z y los casos de regresión permiten identificar escenarios y formas de respuesta. No se vuelven a contabilizar como pruebas nuevas. Sin ejecución de lotes de recuperación ya cerrados ni reconstrucción de artefactos.

## Ampliación focal previa a corregir H26

La prueba D137 con dos talleres sintéticos de la misma sección mostró las cifras del primero bajo el título del segundo y no emitió la segunda consulta. El segundo taller estaba configurado con supresión de datos. El generador común de claves no considera assignmentId. El mismo patrón afecta historial, recibos y órdenes de ajuste. Se delimita la corrección al módulo gauss.js, manteniendo los identificadores previos de solicitudes inciertas solo para su propio taller. Prueba focal de alternancia, privacidad, identificación exacta tras recarga y recuperación con la misma clave. Las vistas ajenas al módulo no se modifican.

## Segunda comprobación previa de H25 y H26

La primera ejecución de las 58 capacidades pasó tras separar operaciones y motivos. El anexo Notas.md también solicita que la decisión nueva se revise junto a la anterior y que un acuse incompleto no se presente como una confirmación. Se amplía el escenario focal al cambio de 3 a 4 y retorno a 3, discrepancia de versión, cancelación, respuesta perdida o incompleta y correspondencia de la reversión con el ajuste original. La ampliación no cambia el mecanismo de calificación ni la política del servidor.

El coordinador solicita además la batería oficial de preservación en PostgreSQL efímero, con las dos especificaciones cohort-calibration y grading-parameters. El runner oficial genera una nueva compilación y requiere un subdirectorio en test-results/recovery. Se ejecutará cuando quede libre la compilación compartida, conservando un extracto en output/ux2/analitica.

## Comprobación negativa previa de BL-04

En review.js una respuesta fallida de una de las dos consultas auxiliares se transforma en una lista vacía y un aviso compartido. Antes de editar esa lógica, reproducir una denegación 403 en intervenciones y otra en trazas. Comprobar por separado que el recurso no disponible se anuncie como tal, que el recurso hermano siga disponible y que funcione el reintento. Sin cambiar las ACL ni la protección de trazas. El entorno local puede seguir denegando la consulta real.

## Repetición y evidencia

Desde el backend canónico, con Node, Playwright y Chromium instalados, la serie directa se ejecuta sin empaquetar. Sirve index.html y los recursos de mockup por bucle local. Las peticiones a rutas de API se interceptan y las conexiones externas se rechazan. El modo previo sustituye únicamente review.js y gauss.js por los originales del commit indicado al inicio. El resto del frontend procede del checkout compartido. Las dos primeras invocaciones deben devolver un código de salida no nulo por las discrepancias conocidas del original. La tercera debe terminar en cero.

```powershell
node scripts/ux/continuidad/analitica.cjs --antes
node scripts/ux/continuidad/analitica.cjs --antes --bl04 review
node scripts/ux/continuidad/analitica.cjs
```

La matriz completa se encuentra en output/ux2/analitica/casos.csv. Cada fila tiene un JSON con sus acciones y aserciones, y una captura JPG con el mismo identificador. El archivo ejecucion.json contiene las solicitudes, errores y huellas de los recursos servidos. Las llamadas por módulo sirven para aislar problemas y vuelven a escribir los recibos de esas funciones. Después de una llamada por módulo, repetir la serie completa para un cierre coherente.

Los comandos siguientes ejecutan por separado la batería oficial y verifican el resumen. El primero reconstruye dist, por lo que debe coordinarse con los demás usos de esa compilación. El segundo recibe el identificador de la sesión del primero. El ejemplo apunta a la ejecución conservada.

```powershell
node scripts/exec/run-e2e.cjs --output test-results/recovery/ux2-analitica e2e/cohort-calibration.spec.js e2e/grading-parameters.spec.js
node scripts/ux/continuidad/analitica-resumen.cjs 2026-12-21T22-35-41-911Z-26484-0aa384eb
```

El resumen exige 58 identificadores consecutivos, una captura por función, todas las aserciones aprobadas y cero recursos de API sin contrato. Compara las huellas de review.js y gauss.js con lo servido en la ejecución directa e incluye los estados terminales de las dos especificaciones oficiales en output/ux2/analitica/preservacion.json.

## Resultados y alcance

- **D087–D144.** Las 58 funciones pasaron con Chromium 159.0.8154.6, 458 aserciones, 368 acciones registradas incluidas 84 capturas, y 260 peticiones controladas. No hubo errores de página ni rutas de API sin preparar. Esto valida la interfaz en las condiciones ensayadas. La ejecución no mide la comprensión espontánea de personas ni demuestra el comportamiento de un proveedor de IA.
- **E2.** El docente distingue una evaluación pendiente de una nota publicada de 3/5 y comprueba el nivel 2/3 junto a las evidencias asistidas e independientes. El diagnóstico sintético atribuye la recomendación a la autonomía. La prueba valida la selección de E2, el taller con práctica guiada y dos comprobaciones, la apertura privada del tutor y la recuperación de la entrega pendiente sin otra aprobación. En un taller anterior, el contraste admite el paso de 2,5 a 3 y su reversión conserva las dos evidencias. Los datos de cada módulo se reinician en un contexto independiente.
- **H25.** En antes/D126.json consta la justificación heredada. D126.json comprueba el motivo vacío al iniciar una revisión, los espacios, el resumen de nota, nivel, estudiante, taller y motivo, la vuelta al formulario, la conservación del texto ante error y el bloqueo del reenvío de una versión superada. Se verifican dos publicaciones sucesivas y el conflicto de otra decisión que solo modifica el nivel.
- **BL-04.** Antes/D129 y D130 reproducen avisos contradictorios ante un 403. Tras la corrección solo se anuncia como fallida la consulta afectada y la lista vacía aparece tras una lectura válida. La carga satisfactoria de las trazas es simulada. Los permisos, el aislamiento y las ACL no cambiaron. La prueba oficial de atribución por roles sustituye la respuesta de la consulta de trazas por diseño.
- **D134.** El bloqueo de apertura en frío quedó en antes/D134.json y antes/D134.jpg. La corrección de autoría corresponde al lote del docente. La serie completa valida la entrada en el borrador desde la revisión. Este incidente no se inyecta en el modo previo de las dos vistas de analítica.
- **H26.** Antes/D137 y D141 registran la mezcla entre talleres y el recibo vacío. D137, D141, D142 y D144 comprueban el umbral de privacidad, la consulta por teclado, la asociación de la reversión, el identificador, el motivo, el taller y la recuperación de una respuesta incompleta o perdida. Al no encontrar un recibo, consultar y cancelar no envían otra orden. No se ensayó un historial de más de 50 operaciones.
- **Preservación conectada.** El runner oficial registró 6 de 6 casos de cohorte y 1 de 1 de parámetros en la sesión 2026-12-21T22-35-41-911Z-26484-0aa384eb. Las siete terminaciones constan sin reintento en los dos cases.jsonl. Esta serie tiene su propio denominador, independiente de las 58 funciones. La comprobación de sintaxis y git diff --check de las dos vistas pasó. Git mostró la advertencia habitual de conversión de finales de línea de review.js en Windows.
