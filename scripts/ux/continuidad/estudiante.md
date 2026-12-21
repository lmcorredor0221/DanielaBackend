# Prueba focal del recorrido de estudiante

**Quinto delta. FOCAL e INTEGRATION de E069.** En el perfil sin desglose, comprobar la carga, la consulta fallida con reintento, las notas sin comentarios y la ampliación manual de resultados. El vacío solo debe describir notas ya consultadas. Conservar los comentarios recuperados cuando falle una página posterior. Revalidar las tres réplicas y los seis archivos conectados con la compilación final estable y sin usar datos de otras ediciones.

**Cuarto delta. FOCAL e INTEGRATION de E048 y E049.** La captura conectada de student-ui reveló un criterio en blanco y una insignia cero junto a Evidencias cuando la vista solo podía recuperar mensajes. Mostrar los límites de la guía con lenguaje explícito y omitir la insignia cuando no haya registros desglosados. No añadir datos al contrato público. Repetir las 141 operaciones sobre fuentes y la batería conectada sobre dist recompilado, manteniendo las capturas previas.

## Reproducción en DanielaBackend

Requiere el entorno local documentado del proyecto con PostgreSQL, Node, Python, Chromium y Playwright. La prueba de navegador del cliente utiliza el frontend fuente en un servidor temporal de loopback. El ejecutor oficial compila los dos productos y obtiene su propia base temporal. Evitar compilaciones simultáneas durante el recorrido conectado.

```powershell
python -B scripts/ux/continuidad/estudiante.py --users E1 E2 E3
node --test mockup/scripts/student-tutor-history.test.cjs
node scripts/ux/continuidad/estudiante_api.cjs
node node_modules/typescript/bin/tsc --noEmit --project apps/api/tsconfig.json
node scripts/exec/run-e2e.cjs --output test-results/recovery/ux2-estudiante e2e/subject-tutor-profiles.spec.js e2e/student-ui.spec.js e2e/academic-retake.spec.js e2e/review-ui.spec.js e2e/ac02-student-privilege-restrictions.spec.js e2e/ac05-student-anti-spoiler.spec.js
node scripts/ux/continuidad/estudiante_repetir.cjs --final
python -B scripts/ux/continuidad/estudiante_recibo.py
```

El recorrido inicial guardó los resultados de E1 antes de ejecutar los tres contextos en paralelo. La opción `--users E1` permite repetir ese paso. Para repetir sobre una compilación ya terminada sin modificarla, `node scripts/ux/continuidad/estudiante_repetir.cjs` ejecuta student-ui y `node scripts/ux/continuidad/estudiante_repetir.cjs --final` incluye los seis archivos. Ambos invocan el ejecutor oficial y verifican las huellas de dist antes y después. El recibo de output/ux2/estudiante/conectada detalla la selección, las capturas y el cierre por clúster. El informe de alcance distingue UI, API y resultados simulados.

El validador exige que el último lote incluya los seis archivos, sus 21 casos y la misma huella de ambas compilaciones antes y después. Mantiene los fallos históricos en el recibo. Si ya se compiló el producto, omitir el paso de `scripts/exec/run-e2e.cjs` y ejecutar directamente el repetidor con `--final`. Hacerlo después de que las pruebas de acceso hayan terminado de generar `dist/config.json`, cuya modificación también invalida el lote.

## Registro previo de los cambios

**Ajuste de prueba AC0.** La primera ejecución conectada después de recargar buscó la pestaña sin abrir el lienzo, que inicia oculto en modo chat. La captura del fallo muestra el control «Consultar en el Lienzo». Pulsarlo y repetir student-ui íntegro mediante el ejecutor oficial runSpec y un segundo clúster desechable sobre la compilación existente, conservando ambos recibos. Sin cambios de producto en este ajuste.

**Alcance de la vista conectada.** El registro individual de analítica no autoriza lecturas. La guía de estudiante recibe objetivo y modo, sin los criterios privados de autoría. Mantener la proyección pública. En ausencia de registros desglosados, distinguir los mensajes propios en sesión y comentarios publicados en perfil, corroborados por student-ui AC0 y AC2. Repetir el recorrido simulado en tres perfiles sobre este nuevo delta. No atribuir una calificación a un mensaje.

**Tercer delta. INTEGRATION conectada.** Se amplía el alcance a la compilación y al ejecutor oficial de Playwright. Correr subject-tutor-profiles, student-ui, academic-retake, review-ui, ac02-student-privilege-restrictions y ac05-student-anti-spoiler sobre un clúster nuevo sin tocar el laboratorio en ejecución. Comprobar el texto y las fuentes de H23 antes y después de recargar, la guía y las evidencias de la sesión frente a las de PostgreSQL, la nota y la devolución en perfil. Registrar los límites de la vista pública de estudiante sin exponer rúbricas privadas, trazas ni soluciones. Los recibos del ejecutor residen obligatoriamente en test-results/recovery/ux2-estudiante y se extractan a output/ux2/estudiante.

**Segundo delta antes de la corrección.** E051 reproduce en Chromium el contador 0/2 tras rellenar dos respuestas. Corregir la actualización en la propia entrada sin repintar el formulario, sin imponer un mínimo de caracteres a una respuesta numérica ni tocar evaluación. FOCAL sobre escritura, borrado, cambio de modo y conservación de foco. E043, E050 y E069 requieren selectores y vista móvil del ensayo. Se preservan E051-antes y H23-antes.

**INTEGRATION para H23.** En la misma transacción de inserción de mensajes, añadir un identificador del mensaje de respuesta a la operación y consumirlo en history. Cruzar únicamente por la identidad del mensaje, conversación, ámbito, usuario y materia autorizados. Excluir materiales sin verificar o ajenos a la configuración de la conversación. Las respuestas anteriores sin vínculo permanecen sin citas. Ejecutar con withCluster y el runner focal de TypeScript subject-tutor-profiles y academic-offering-tutor-conversations usando PostgreSQL efímero, sin recompilar dist. Conservar el cambio de servidor solo si se verifica el aislamiento.

En la rama codex/ux-daniela-20261221, el punto de partida es c6ae4be195a84ab257eaa3975f1b2fe6aa4ab2a4 del backend y 6f8e505fd2966f0cc4beba6554d523e6ae48ab7c del frontend. El submódulo ya difiere del puntero en el backend. La línea base histórica está cerrada.

**Delta y consumidores.** El recorrido cubre E027 a E073 en materias, ruta, tutor, taller y perfil. Las consultas a la API se sustituyen en el límite HTTP para reproducir estados poco frecuentes con tres identidades sintéticas. H23 afecta a la recuperación y la recarga de la conversación de asignatura. Verificar el contrato y la pérdida de atribución antes de corregir el consumidor del historial. Conservar la separación entre ediciones, mensajes y tutores.

**Decisión FOCAL.** Ejecutar la UI original en Chromium local, con pruebas de navegación, edición, reintento, lectura y cambios de estado, capturas y comprobaciones de solicitudes por función. Usar tres contextos independientes E1, E2 y E3, primero validar E1. Si el contrato permite recuperar las atribuciones, añadir y ejecutar una prueba de regresión específica en el frontend. La simulación cubre el cliente, sin acreditar persistencia real, resultados del modelo, permisos del servidor ni un despliegue. Mantener las evidencias en output/ux2/estudiante, sin modificar dist ni las otras matrices. No se tocan datos reales ni se llama a proveedores.
