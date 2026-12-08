> Revisión histórica conservada. El estado vigente es la [revisión de foco99](FOCUS-99-PLAN-REVISION.md): 13 tareas completas, 9 pendientes; siguiente RCE07a. Las menciones RCE03b/15 pendientes abajo corresponden al corte original.

# Resultado de la revisión del plan de cierre
Fecha: 2026-12-08 · America/Bogota. Alcance: documentación y órdenes; no implementación.

## Qué se corrigió en el plan

- Se mantiene la ejecución en cuatro bloques, con siete filas cerradas conservadas literalmente. Hay 22 tareas en el catálogo: siete históricas cerradas y quince pendientes; no se interpretan como porcentaje de funcionalidad implementada ni como quince suites.
- La siguiente tarea es RCE03b (evidencias e índice), seguida de RCE03a (entorno) y RCE03c (preflight). Las correcciones por causa vienen después.
- Se explicó la diferencia entre fix ausente/revertido, fix incorporado pero no propagado a consumidores, prueba obsoleta, entorno distinto y fallo de producto no diagnosticado.
- Se incorporó la evidencia del CI 47995403908: API 262/262 PASS; E2E 148 PASS, 99 FAIL y 7 sin resultado final; Docker no ejecutado. No se repitió ninguna prueba.
- Se fijó trazabilidad por cambio aprobado, commit efectivo, contenido, fixture, recibo y artefacto. Ascendencia Git o existencia de archivos no sustituyen esa comprobación.
- Se añadió RCE06t: depuración posterior a estabilidad, con KEEP/UPDATE/REPLACE/RETIRE y comprobación de cobertura. Un caso retirado no cuenta como PASS.
- Se detalló la limpieza por inventario exacto y propiedad comprobada; no se eliminan bases por nombre, edad o prefijo ni datos POC, respaldos o evidencia necesaria.
- Se añadió invalidación del artefacto cuando un fix o limpieza posterior cambia lo empaquetado. Antes del cierre se verifica el nuevo digest y los consumidores afectados.
- Se fijaron condiciones de salida para fuente local, remoto, build, imagen, runtime y datos; los informes históricos quedan como antecedentes, no como órdenes vigentes.
- El plan canónico está en docs/release/recovery del backend. La entrada en AgenteTT lo referencia y su JSONL se mantiene como copia generada de lectura.

## Por qué esto evita el reproceso detectado

P13-06 conserva su corrección e237e51 y PASS; la falta de adaptación de otros fixtures se atiende por consumidores, sin volver a implementar P13. Los 28 híbridos se tratan como una causa de contrato de fixture y los dos errores de public.users como preparación de esquema, no como treinta regresiones de producto. Los casos de causa desconocida permanecen abiertos.

Las órdenes antiguas que ordenaban suites completas no gobiernan los pendientes. Antes de ejecutar se exige selección, huella y motivo; las actualizaciones documentales verifican documentos, no vuelven a correr producto.

## Estado de la revisión

El plan quedó actualizado; la baseline no quedó reparada ni cerrada por esta edición. No hubo cambios de producto, suites API/E2E, SQL, limpieza de recursos, llamadas LIVE, correos, commit, push ni despliegue.

La validación documental y los hashes se guardan en PLAN-VALIDATION.json. El expediente privado plan-revision-20261208 conserva los originales previos y el recibo de cambios para reversión.

## Próxima ejecución

[Índice vigente](EXECUTION-INDEX.json) → RCE03b. Se reutilizan el [plan](RECOVERY-PLAN.md), las [órdenes](RECOVERY-tasks.jsonl), la evidencia CI y el diff; no hace falta rehacer el diagnóstico de la corrida.

## Precisión para Luna 6 · Muy Alto

Revisión adicional del 2026-12-08, solicitada para reducir interpretaciones y reprocesos. El perfil es una preferencia para la ejecución posterior; no se cambió el modelo de este chat.

- Permanecen los **22 lotes y cuatro bloques**, con siete filas cerradas literalmente idénticas y quince pendientes. No se añadieron lotes. Las pendientes contienen tres o cuatro pasos internos con resultado verificable y punto de reanudación; no son aprobaciones adicionales.
- Las filas schemaVersion:2 fijan objetivo, alcance, objetos/símbolos, dependencias, precondiciones, acciones, aceptación, pruebas condicionales, evidencias, locks, recuperación y reversión. Las filas históricas conservan su esquema anterior.
- El contrato común y el registro de comandos viven en las secciones 11–12 del plan. El ejecutor lee índice → una fila → checkpoint → diff y solo las referencias necesarias; no relee el ZIP ni rediagnostica el repositorio en cada paso.
- Se verificaron **121 referencias a objetos** y 20 títulos E2E (incluido el generado P11), más los tres selectores híbridos y el corpus de 28 casos. Los archivos futuros están marcados C o ligados a su tarea creadora, no se presentan como ya implementados.
- Se localizaron las dos copias idénticas del recibo original híbrido con los 28 campos actual faltantes. La orden ahora usa results[].actual, conserva results[].requests y cases[].answer, y separa outputs de fixtures históricos.
- Se corrigió la ruta de withPlatformRuntimeRole y se distinguieron tres fronteras: listener HTTP vs proceso/worker; otro DB vs otro cluster; checks del checkout vs runtime de imagen.
- La revisión independiente detectó cinco ambigüedades, todas incorporadas: A1 es un controlador padre explícito separado de U8; R1 prepara clusters desde el padre sin relajar el guard de hijos; plantilla E2E antepone e2e/; JSON usa sus estructuras reales; RCE06a conserva el inventario previo pero permite cleanup de sus recursos sintéticos nuevos.
- Se mantiene la selección por impacto, la prueba de consumidores y los negativos necesarios. Los cambios documentales solo validan documentos. Un fallo de upload/red no obliga a repetir tests; una interrupción retoma el paso/caso pendiente de huella vigente.
- Las pruebas del mismo checkout se serializan por build/caché compartidos. El paralelismo se concentra en lectura y escritura sin conflictos; no se añadió un framework de coordinación.

La validación documental terminó **PASS**: parseo, IDs, dependencias sin ciclos y sin cambios, bloques, campos requeridos, 3–4 pasos por pendiente, comandos referenciados, archivos existentes o creadores previos, títulos, links, hashes y espejo. El siguiente punto es **RCE03b.1**. El primer intento del validador documental suponía que las filas históricas tenían el campo block; se corrigió esa suposición en el validador privado, sin tocar las siete filas preservadas.

El JSONL tiene más precisión, no se usa su tamaño como promesa de ahorro. La optimización esperada proviene de cargar una sola fila, reutilizar recibos y reanudar pasos; no se atribuye un porcentaje de ahorro de tokens o tiempo sin medición de ejecución.

En esta revisión no se modificó código de producto ni se ejecutaron suites, acciones sobre bases de datos, commits o push. La baseline continúa abierta. Originales y validador reproducible: expediente privado luna-plan-20261208; comprobaciones y hashes finales: [PLAN-VALIDATION.json](PLAN-VALIDATION.json).

