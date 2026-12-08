# Revisión de foco: cierre de los 99 casos E2E

Fecha: 8 de diciembre de 2026. Alcance: planificación e inventario de evidencia; sin ejecución de pruebas ni cambios de código.

## Hallazgo y corrección del rumbo

El recibo CI 47995403908 registra 99 casos FAIL, 7 sin resultado y 148 PASS en 51 specs, 27 de ellos con fallos. El índice publicaba el resultado histórico como si fuera el saldo actual; además, RCE07a/07b estaban después de empaquetado/limpieza. Ese orden impedía medir el avance real del objetivo prioritario. La cifra 128 no está sustentada por este recibo; queda fuera del denominador hasta contar con fuente compatible.

No es correcto concluir que no se solucionó ningún caso: los 28 HYBRID del fallo original coinciden por identidad de título con la corrida posterior PASS. La extracción de las 99 líneas finales fallidas del log ya preservado permite ahora 36 coincidencias exactas con recibos PASS posteriores. Son candidatos a transferencia, no cierres automáticos: hay que comprobar oráculos, fuentes/dependencias y entorno. Otros 63 carecen de coincidencia exacta; pueden incluir renombres. Los siete sin resultado se conservan por spec/ordinal41–47, sin inventar títulos ni suponer nunca-iniciados.

## Cambios realizados

- [Plan](RECOVERY-PLAN.md): prioridad en §0, secuencia revisada, gate por caso y validación integrada final Linux.
- [Órdenes](RECOVERY-tasks.jsonl): se modificaron solo los 9 pendientes. Se conservan literalmente las 6 filas completas del JSONL activo y las 7 históricas del archivo archivado (13 completadas en total). No se agregaron lotes ni se reabrió trabajo aprobado.
- [Registro](E2E-CASE-LEDGER.json): 106 filas con identidad histórica, origen verificable y candidatos de evidencia; los recibos se centralizan para no duplicar contexto.
- [Índice](EXECUTION-INDEX.json): nextTask RCE07a, nextStep RCE07a.1; separa histórico de saldo actual, cierre por caso y gate integrado final.

Orden pendiente: RCE07a → RCE07b → RCE06t → RCE05a → RCE05b → RCE06a → RCE06b → RCE07c → RCE08a.

RCE07a concilia primero los recibos ya disponibles y fija comandos/símbolos por caso. RCE07b corrige causas compartidas y prueba cada obligación original pendiente, incluidos consumidores afectados. RCE06t/05/06 solo avanzan con cero obligaciones abiertas. RCE07c congela el árbol final después de esos cambios y valida una vez el catálogo E2E activo integrado en Linux, con contador de altas/retiradas. RCE08a exige checks remotos verdes antes de main/tag; un push de rama candidata sirve a CI y no declara una baseline estable.

## Criterios que impiden un cierre aparente

99 = cerrados + abiertos de los fallos originales; 7 = cerrados + abiertos de los casos sin resultado. Retiradas aprobadas se informan aparte de PASS y requieren decisión/ausencia de obligación vigente o sucesor de cobertura equivalente. No valen skips, xfail, relajar aserciones, títulos iguales ni representantes para cerrar un grupo. Nuevas regresiones son obligaciones adicionales.

Después de cada grupo se informa el saldo y los IDs cerrados con recibo; no se usa el número de lotes ni el porcentaje de documentación como avance de solución. Un error de construcción de test se corrige en su fixture/oráculo si el requisito vigente lo demuestra; no se asume de antemano que todos los errores sean de pruebas.

## Validación de esta edición

Ver [validación documental](PLAN-VALIDATION.json): parseo de JSON/JSONL, 22 IDs efectivos (7 históricos + 15 activos), 13 tareas completas preservadas, 9 pendientes, grafo sin ciclos, orden coherente, inventario99+7/27specs, recibos candidatos y hashes. Comparación del diff de producto/frontend antes/después. Cero pruebas API/E2E ejecutadas, cero cambios SQL, limpieza, llamadas LIVE, correos, commits o push. Los originales se preservaron en el expediente privado focus-99-plan-20261208 para revertir solo documentos si fuera necesario.

Esta revisión organiza y prepara el cierre; no acredita todavía nuevos casos resueltos ni da por cerrada la baseline.
