# BL-02 · Fuente canónica y política de entrega

**Estado:** PASS · **Fecha:** 2026-12-07 (America/Bogota)

## Resultado

- Se designan `DanielaBackend`, `danielaFrontEnd` y `RuwaLanding` como las fuentes canónicas de producto. `AgenteTT` conserva el archivo histórico y los planes; no se elimina ni se traslada su historia.
- Se documenta el orden de cambio integrado: editar/publicar frontend primero y actualizar luego el gitlink `mockup` del backend al SHA exacto.
- Se inventariaron las 61 rutas del monorepo que no están en el backend. El mapa registra para cada ruta su disposición, motivo y lote de revisión. **61/61 tienen disposición y razón; 0 pendientes de clasificación.** No se copiaron scripts o pruebas automáticamente.
- Se copiaron al backend documentos de procedencia seleccionados y sus hashes: informe de publicación, plan/órdenes de baseline, trazabilidad, paridad de fuentes y recibo BL-01. El paquete omite el archivo completo de planes/evidencias, `.env`, credenciales, respaldos y el inventario local de exclusiones.
- Se registraron hashes de las 133 migraciones, lockfiles y gitlink en `BASELINE-CANDIDATE.json`. Su estado continúa preliminar porque la regresión, restauración y gates humanos están pendientes.
- Los 48 archivos de artefactos de pruebas rastreados permanecen en el archivo local con ruta, hash y tamaño en `LOCAL-RESIDUAL-INVENTORY.json`. Se preservaron también las 369 entradas de `.git/info/exclude` sin copiar sus valores.
- Los README de los tres componentes describen su responsabilidad y el flujo de releases coordinados. El procedimiento agéntico queda en `CONTRIBUTING-BASELINE.md`.

La primera corrida del contador señaló cuatro rutas como “sin asignar” por un chequeo auxiliar que usó el campo equivocado. La reconciliación directa verificó cada ruta contra su registro por nombre exacto; no faltaba ninguna. Se corrigió el recibo para reportar 0 pendientes.

## Validación de BL-02

| Control | Resultado |
|---|---|
| Rutas ausentes conciliadas con mapa | 61/61 PASS |
| Disposición y motivo por ruta | 61/61 PASS |
| Integridad SHA-256 del bundle de origen | PASS |
| Escaneo de valores sensibles/paths locales del bundle | PASS |
| Archivos de producto, esquema y dependencias modificados | 0 |
| Residuales purgados | 0 |
| Pruebas de producto o E2E ejecutadas | 0 (no corresponden al lote documental) |
| DB, IA LIVE, correo real, deploy o escritura remota | Ninguno |

Se validó documentación y empaquetado; este lote no certifica compilación ni regresión funcional. Esas pruebas corresponden a BL-03 en adelante.

## Commits y estado

Los hashes finales de los commits locales se registran en el recibo de AgenteTT después de cerrar este lote. Se conservan las ramas `codex/baseline-consolidacion` en B/F/R. No se publicaron ramas ni se escribieron remotos.

## Evidencia

- [`run.json`](run.json)
- [`BASELINE-PACKAGING-MAP.json`](../../../BASELINE-PACKAGING-MAP.json)
- [`BASELINE-CANDIDATE.json`](../../../BASELINE-CANDIDATE.json)
- [`BASELINE-TRACEABILITY.json`](../../../BASELINE-TRACEABILITY.json)
- [`origin/INDEX.json`](../../../origin/INDEX.json)
