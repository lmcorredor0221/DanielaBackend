# Baseline consolidada — 8 de diciembre de 2026

**Resultado: cierre de los cuatro bloques, con 22 lotes efectivos completos y cero obligaciones abiertas del incidente.** La referencia vigente es [BASELINE-CURRENT.json](../BASELINE-CURRENT.json). El plan, sus órdenes y el índice quedaron sincronizados; los registros anteriores conservan su valor histórico.

## Qué se corrigió y por qué había reproceso

El trabajo aprobado se conservó en Git. Los problemas comprobados combinaron contratos de pruebas desactualizados, fixtures incompletos, diferencias Windows/Linux, defectos reales de recuperación de estado y un empaquetado que no se había ejecutado con la misma topología final.

- Se actualizaron sesiones persistidas, permisos docentes, contratos estrictos de API, selectores y sincronización de peticiones. Se preservaron los rechazos de acceso, aislamiento institucional, idempotencia y controles pedagógicos.
- Se corrigieron defectos de producto en recuperación del borrador, normalización del período ausente en la caché y carga de matrículas al recargar un tutor.
- Se recuperaron los valores del replay híbrido desde evidencia con hash verificado. No se fabricaron resultados copiando las respuestas esperadas.
- Se corrigió la caché de compilación: un output ausente invalida el cache aunque la fuente no haya cambiado. La imagen compila desde cero y excluye compilados y cachés del host.
- La instalación declara los roles de mínimo privilegio, las claves de configuración requeridas y el gate existente de migración para una base nueva vacía. Se corrigió el orden de reinicio de las APIs que comparten espacio de red.

Las cifras 99 fallos y 7 casos sin resultado describen la corrida histórica; no se siguen mostrando como pendientes. Sus 106 obligaciones tienen cierre individual. Se reutilizaron 39 recibos del trabajo previo y se resolvieron los pendientes con pruebas focales. La comprobación Linux integrada posterior acredita la combinación final.

## Resultado verificable

[CI 48147460249](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/48147460249), Ubuntu 24.04, Node 22.23.5, PostgreSQL 18 propio:

| Comprobación | Resultado |
|---|---|
| API y dominio | 262/262 archivos o scripts PASS; cero fallos, omisiones o timeouts |
| Navegador | 254/254 casos, 51 specs PASS; cero faltantes, omisiones, xfail o reintentos |
| Imagen y runtime | Seis verificaciones PASS: roles, APIs, filesystem, worker, reinicio y restauración |
| Worker real | Evento procesado una vez y notificación durable, sin correo |
| Recuperación | Roles, datos y blobs restaurados en otro clúster PostgreSQL |
| Limpieza | Clústeres, contenedores y volúmenes de la prueba cerrados; VERIFIED |
| Recuperación desde Git | Tres clones limpios; fsck, árboles, gitlink y locks correctos |

Recibos preservados en Git: [CI completo estructurado](../evidence/2026-12-08/CI-FINAL-48147460249.json), [paridad](PARITY-RECEIPT.json), [clones](../evidence/2026-12-08/CLEAN-CLONE-PARITY.json), [limpieza](../evidence/2026-12-08/CLEANUP-FINAL.json). Los logs privados y backups no se publican.

## Código y referencias

Etiqueta conjunta: **baseline-2026.12.08**, anotada e inmutable en los tres repositorios. Para resolver el commit de una etiqueta anotada, usar `git rev-parse baseline-2026.12.08^{}`. El gitlink del backend debe coincidir con la etiqueta frontend.

| Componente | Fuente aprobada y probada |
|---|---|
| Backend | Candidato `7db8025`; integrado en main como `8b4a778`, mismo árbol `6c1a0284760c0be0222f0077c75105266fb3b37b` |
| Frontend | `ca6769190f5d19d6a6d3ce300ad914944b589bce`; enlazado exactamente como submódulo `mockup`; integrado en main |
| Ruwa | `4c82dc3ad378a64ee9e7cd86ed5238b709c62100`; integrado en main, independiente de Daniela |

La etiqueta backend incorpora después la documentación de este cierre. Esa diferencia es exclusivamente `docs/`: no modifica producto, pruebas, dependencias, workflow ni submódulo. El manifiesto separa el commit de fuente probado de la referencia de release para evitar una referencia circular al propio commit documental. Frontend y Ruwa tienen checks main verdes: 48146672525 y 48146689888.

El push automático del merge backend inició el run 48151978857. Se canceló antes de las suites porque repetía exactamente el árbol ya aprobado por 48147460249. Se registra como **cancelado redundante**, nunca como PASS. La PR documental conserva su check obligatorio, que reconoce el alcance docs-only; no se eluden fallos ni se reducen pruebas.

## Depuración realizada

Se reemplazaron contratos y cinco títulos obsoletos con sucesores explícitos en [TEST-DISPOSITION.json](TEST-DISPOSITION.json). **Cero obligaciones de regresión retiradas** para ocultar fallos. Las capturas usan ahora la salida del runner y no ensucian las fuentes. Cuatro raíces temporales BL05/BL06 se archivaron tras comprobar propietario, rutas y ausencia de procesos; se preservó evidencia única. Las bases propias de cada prueba se eliminan mediante teardown con verificación de propiedad.

El PostgreSQL compartido en 5432, los datos de la POC y el workspace histórico de OneDrive se conservaron. No se afirma haber purgado todos los recursos de la máquina ni se borran recursos de uso desconocido.

## Continuidad e instalación

La copia canónica local es el checkout `recovery-20261207/DanielaBackend`, con `mockup` como submódulo; Ruwa está en su repositorio hermano. El workspace antiguo de AgenteTT conserva historia y no debe usarse para continuar cambios de producto.

Seguir [instalación desde cero](../../runbooks/BASELINE-INSTALLATION.md), [recuperación](../../runbooks/BASELINE-RECOVERY.md) y [procedimiento de contribución](../CONTRIBUTING-BASELINE.md). Cada siguiente lote parte de la etiqueta estable, conserva su delta, prueba solo consumidores afectados y hace commit antes de avanzar. Los cambios de frontend actualizan después el gitlink del backend.

**Límites:** no se hizo despliegue, no se llamó a proveedores IA reales y no se enviaron correos reales. La imagen fue construida y ejecutada en CI, sin publicarla en un registro. El cierre acredita el catálogo y los escenarios documentados; no sustituye la configuración y las comprobaciones operativas de una futura instalación real.
