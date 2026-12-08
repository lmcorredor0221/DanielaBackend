# Recuperación y depuración de la baseline

Git conserva código y evidencias saneadas, no datos ni secretos. Para recuperar una instalación se requieren, por separado: referencia backend, gitlink frontend, backup PostgreSQL, blobs, claves de cifrado y credenciales de runtime.

Orden: provisionar un clúster PostgreSQL 18 nuevo; restaurar roles con sus privilegios y la base; restaurar blobs; reprovisionar secretos por canal privado; comprobar guards de roles, migraciones, `/readyz` y trabajo durable; habilitar tráfico solo después de comparar los datos esperados. No ejecutar migraciones de un commit distinto sobre la única copia del backup.

RCE05b acredita la brecha de recuperación en clúster nuevo mediante `scripts/exec/run-artifact-smoke.cjs`: usa dos contenedores PostgreSQL independientes, `pg_dumpall --roles-only`, `pg_dump -Fc` y `pg_restore --exit-on-error`. Roles, esquema, datos de aplicación y hashes de blobs se verifican antes de eliminar recursos sintéticos. Los backups sintéticos nunca se publican. Esto complementa, sin repetir indiscriminadamente, las pruebas de recuperación de taller y rollback ya existentes (`workshop-backup-restore.test.js` y `platform-full-database-recovery.test.js`).

Limpieza local: inventariar únicamente raíces conocidas; archivar evidencia única y clones antiguos antes de retirar residuos. Cada movimiento/borrado usa una ruta canónica comprobada y no sigue enlaces. Los clústeres temporales del runner tienen nonce y marcador propios; únicamente `baseline-environment.cjs` puede cerrarlos mediante su contrato de propiedad. No se eliminan migraciones ni se ejecuta `git clean` general.

El PostgreSQL compartido en 5432, la POC y el workspace histórico de OneDrive están protegidos en esta recuperación. No confundir los directorios de logs/clones antiguos con bases activas. Conservar recursos de propietario o uso desconocido y registrarlos como excluidos.
