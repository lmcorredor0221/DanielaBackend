# RCE03a.2 — Cleanup seguro e idempotente

**Estado del subpaso:** PASS. RCE03a continúa en progreso.  
**Siguiente punto:** RCE03a.3 — inventario de procesos propios y preservación del error de operación.  
**Recibo precedente:** [RCE03a.1 rutas](RCE03a.1-paths.md).

## Brecha confirmada

`stopAndRemove` validaba PID, ruta y puerto cuando encontraba `postmaster.pid`, pero si ese archivo faltaba podía borrar el directorio después de validar solo el marcador. Eso permitía eliminar datos mientras el PID registrado seguía activo o el puerto del clúster todavía tenía un listener. La ruta CLI `cleanup <root>` también asumía que siempre existía el manifiesto, por lo que una raíz ya retirada terminaba en un acceso a `ownership.marker` inexistente en vez de ser idempotente.

## Corrección aplicada

- `assertCleanupTarget` ahora exige nonce de 32 caracteres hexadecimales, PID `null` o entero positivo y puerto válido distinto de 5432.
- `stopAndRemove` exige el nonce del llamador; cuando falta `postmaster.pid`, verifica el PID y el listener registrados antes de eliminar. Si siguen activos o no son verificables, aborta y preserva la raíz. Después de `pg_ctl stop`, vuelve a comprobar que el PID y el puerto hayan quedado libres.
- Se añadió `cleanupRegisteredRoot`, reutilizado por la CLI: una raíz temporal inexistente produce un no-op seguro sin leer un manifiesto inexistente; para una raíz presente mantiene todas las guardas de propiedad y nonce.
- `scripts/exec/baseline-environment.test.cjs` cubre PID vivo, puerto activo, metadatos inválidos, nonce faltante, huérfano muerto con puerto cerrado y raíz inexistente.

## Validaciones

| Comprobación | Resultado | Alcance/evidencia |
|---|---|---|
| U2 focal del entorno | **PASS**, target completo; 0 skips y 0 timeouts. El wrapper aplicó 133 migraciones al PostgreSQL efímero y confirmó su cierre. | `node scripts/exec/run-disposable-tests.cjs scripts/exec/baseline-environment.test.cjs --json --no-skip`; log privado `RCE03a.2-cleanup-u2-green.txt`. |
| CLI cleanup, raíz inexistente | **PASS**: `{stopped:false, removed:false, rootAbsent:true, processInventory:"unavailable-without-owner-manifest"}`; exit 0, sin leer `.bl04-owner.json`. | Prueba local de la ruta `cleanup`; raíz sintética única bajo TEMP, nunca creada. |
| Sintaxis y diff | **PASS**: `node --check` para implementación y pruebas; `git diff --check`. | Local. Git mostró solo avisos LF/CRLF existentes, no errores. |
| U3 runner | **Reutilizado**, no repetido: RCE03a.2 cambia la guarda/teardown del clúster, que U2 acaba de probar; no cambia el contrato de `scripts/exec/run.cjs` ni `runner.test.cjs` cubierto por U3 en RCE03a.1. | Recibo RCE03a.1 U3 PASS. |

## Límites y recuperación

- Si la raíz ya no existe, el manifiesto con PID/puerto también desapareció. El CLI confirma únicamente que el directorio está ausente e informa `processInventory=unavailable-without-owner-manifest`; no declara que no queden procesos huérfanos. RCE03a.3 definirá cómo inventariar procesos propios sin tocar servicios compartidos.
- Los negativos conservan el directorio para inspección cuando la identidad es ambigua; la suite retira únicamente sus fixtures temporales propios en `finally`.
- Sin llamadas LIVE, correo real, publicación, despliegue ni escritura a PostgreSQL compartido. No se repitió E2E funcional ni API.
