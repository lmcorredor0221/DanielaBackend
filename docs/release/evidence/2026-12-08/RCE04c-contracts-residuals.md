# RCE04c — contratos y fixtures residuales

**Fecha:** 8 de diciembre de 2026  
**Resultado:** COMPLETE · E2E focal 35 casos únicos PASS  
**Alcance:** HYBRID, esquema de inicio de tutor, contrato AC06/AC07, preparación de fixtures y consumidores de configuración/autenticación afectados.

## Resultado

Se recuperó el fixture HYBRID usando `results[].actual` de la evidencia sintética preservada, emparejando por `id` exacto y sin derivar respuestas de `expected`. Las dos copias de `eh03a.json` tienen SHA-256 idéntico: `b7c86241f4cefa23a3a6a27a72682fa34b8e3ac35f10c32cf1fcb44fbf18a62b`. El replay ahora contiene 28/28 resultados observados válidos: 13 `CORRECT`, 8 `PARTIAL` y 7 `INCORRECT`. No se modificaron el corpus ni los requests sanitizados.

Hashes de fixture con la convención UTF-8/LF: replay `c13ea32b708d54b7b3b8a2870386b0c395caa71f124f41ddbf246e494bc6e2ea`; corpus preservado `54c0e859d896ebdd4294d2c370ea97b9eb57f827b350f01e017ca39d021187ba`. La validación del manifiesto y los preflights de E14a/E14b aceptaron los 28 IDs, outcomes y replies registrados. Se cambió el destino de salidas de la spec HYBRID a `testInfo.outputPath` para que una ejecución no pueda sobrescribir los fixtures de origen.

## Pruebas focales protegidas

Todas las ejecuciones listadas terminaron `PASS`; el runner registró `cleanupState: verified-by-withCluster` y `cleanupFailures: null` en cada recibo.

| Check | Resultado | Recibo |
|---|---:|---|
| E14a — tres respuestas representativas CORRECT/PARTIAL/INCORRECT | 3/3 PASS | `test-results/recovery/2026-12-08T17-14-14-690Z-2120-fd4535db/run.json` |
| E14b — corpus HYBRID completo | 28/28 PASS | `test-results/recovery/2026-12-08T17-15-05-187Z-15764-ed8b668e/run.json` |
| E15 — autenticación de administrador de plataforma | 1/1 PASS | `test-results/recovery/2026-12-08T17-20-56-202Z-11288-521938a1/run.json` |
| E16 — aprovisionamiento de tenant | 1/1 PASS | `test-results/recovery/2026-12-08T17-21-28-566Z-1296-d45f6246/run.json` |
| E17 — rechazo de respuesta irrelevante y no avance | 1/1 PASS | `test-results/recovery/2026-12-08T17-30-57-729Z-18716-30394733/run.json` |
| E18 — rechazo de campos de privilegio y control positivo | 1/1 PASS | `test-results/recovery/2026-12-08T17-31-43-383Z-4292-3430051e/run.json` |
| E19 — `CONFIG-7`, IA institucional de solo lectura | 1/1 PASS | `test-results/recovery/2026-12-08T17-32-55-302Z-7136-35124843/run.json` |
| E20 — revisión de Trigonometría desde el estado guardado | 1/1 PASS | `test-results/recovery/2026-12-08T17-35-36-799Z-5424-2ad8903e/run.json` |
| E21 — error de API desde el flujo actual de acceso por correo | 1/1 PASS | `test-results/recovery/2026-12-08T17-36-57-147Z-9420-1290d92b/run.json` |

E14a es un subconjunto representativo de E14b: hubo 38 ejecuciones exitosas contando la repetición deliberada, que cubren 35 casos únicos. E14b incluye el caso negativo de salida truncada del proveedor de replay; el 503 esperado se valida como error recuperable y no consume intentos ni pistas. El estado PASS del lote no cambia el inventario histórico agregado: siguen registrados 27 specs E2E fallidos y 7 casos sin resultado final de la corrida anterior.

## Causas y correcciones

- HYBRID estaba bloqueado porque el replay saneado había perdido `actual`. Se restauraron únicamente los outcomes reales por ID desde la evidencia preservada y se mantuvieron intactos los requests y el corpus.
- El contrato de inicio de sesión de tutor no declaraba un esquema de cuerpo estricto. `POST /sessions/start` ahora acepta únicamente `assignmentId` no vacío y limitado a 128 caracteres; no se debilitó la validación del endpoint de turnos.
- E17 inicialmente usaba el campo obsoleto `message`, un fixture incompatible (`phase.question` frente al contrato legacy `phases[].items[]`) y no configuraba el proveedor local del harness. Se alineó el payload, el fixture y la configuración sintética; tres ejecuciones diagnósticas fallidas quedaron explicadas antes del PASS final: `2026-12-08T17-25-57-098Z-16352-558719dd`, `2026-12-08T17-27-28-213Z-19024-c2a3295c` y `2026-12-08T17-28-59-997Z-2416-0af566ca`.
- E18 comprueba que los campos de privilegio adicionales se rechazan por el esquema y que un inicio/turno legítimo no cambia el estado de la sesión ni completa una actividad automáticamente.
- El caso E20 afirmaba que el fixture fuente tenía `status: IN_REVIEW`, campo que no existe en ese snapshot. Se eliminó esa aserción inválida y se hizo idempotente el seed de referencias frente al reinicio del worker; la revisión y el intento de publicación siguen verificados por sus estados persistidos y por el 409 esperado.
- El helper de E21 asumía un formulario de contraseña inmediato, pero la pantalla actual comienza por correo y selección del acceso institucional. El helper sigue ese flujo existente antes de ingresar las credenciales de prueba.
- El setup E2E solo crea y retira las tablas canario mínimas que él mismo crea. `withPlatformRuntimeRole` conserva parámetros de conexión y ajusta `search_path` sin cambiar `assertPlatformDbRole`.
- E19 reutiliza el recibo CI que ya aprobó `mt-ai-authority.spec.js` (2/2); solo se ejecutó el check afectado `CONFIG-7` en `admin-crud.spec.js`.

## Límites y seguridad del ensayo

Se usó `scripts/exec/run-e2e.cjs`, Chromium y PostgreSQL desechable aislado. No se hicieron llamadas LIVE, envíos de correo, publicación en la demo, cambios de datos de negocio ni escrituras al PostgreSQL compartido del puerto 5432. No se reejecutaron las 51 specs históricas ni las demás pruebas de los specs E20/E21, porque los cambios y la evidencia disponible justificaban solo las selecciones indicadas.

**Siguiente tarea:** RCE05a — contrato de instalación y topología. La baseline completa continúa abierta.
