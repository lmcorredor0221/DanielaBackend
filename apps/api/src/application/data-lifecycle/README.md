# Ciclo de Vida de Datos y Cumplimiento Normativo (Ley 1581 / Habeas Data)

Este documento detalla la política de retención, exportación y borrado de datos personales de la plataforma pedagógica adaptativa (Tarea `I54`), especificando el tratamiento técnico, los registros conservados y las garantías de aislamiento.

---

## 1. Operaciones de Ciclo de Vida

### 1.1 Exportación de Datos Personales (`GET /api/v1/lifecycle/export-personal`)
- **Base Legal:** Régimen General de Protección de Datos Personales (Ley 1581 de 2012 de Colombia, Art. 8 - Derechos de los titulares) y Habeas Data.
- **Alcance de la Operación:**
  - Extrae en formato JSON estructurado todos los datos personales asociados directamente al titular autenticado:
    - Registro de usuario (`users`): identificador, nombre, correo institucional, rol, estado y fecha de creación.
    - Consentimientos informados (`consent_records`): tipo de consentimiento, estado (otorgado/revocado), IP de registro y timestamp.
    - Matrículas académicas (`enrollments`): asignaturas y secciones cursadas.
    - Sesiones de aprendizaje (`learning_sessions`): turnos, estado y momentos de inicio.
    - Evaluaciones y Calificaciones (`final_evaluations`, `grades`): notas consolidadas, rúbricas y observaciones docentes.
    - Perfiles pedagógicos (`learning_profiles`): nivel de maestría alcanzado por competencia.
    - Archivos subidos (`files`): metadatos de archivos adjuntos (nombre, tipo MIME, tamaño y fecha).
    - Notificaciones del sistema (`notifications`): alertas y comunicaciones recibidas.
- **Datos Excluidos / Secretos:**
  - Se omiten estrictamente: llaves de cifrado (`APP_KEK`), hashes de contraseñas (`password_hash`), hashes de refresh token (`refresh_token_hash`), y rutas de almacenamiento físico interno (`storage_key`).
- **Aislamiento Multi-Tenant y Titularidad:**
  - Estricto aislamiento `tenant_id` y `user_id`. Un usuario A jamás puede observar datos de un usuario B.
  - La auditoría registra el evento `PERSONAL_DATA_EXPORTED` en `audit_events`.

---

### 1.2 Borrado Autorizado y Anonimización (`POST /api/v1/lifecycle/delete-account` / `DELETE /api/v1/lifecycle/user/:userId`)
- **Base Legal:** Derecho de supresión y revocación de autorización (Ley 1581 de 2012, Art. 9 y 15).
- **Tratamiento Técnico:**
  1. **Sesiones e Identidades:** Se revocan y eliminan inmediatamente todas las sesiones activas en `auth_sessions` y credenciales en `auth_identities`.
  2. **Almacenamiento de Archivos (Blobs):** Se localizan todos los archivos físicos subidos por el usuario en `storage/blobs` y se eliminan del disco mediante `blobStore.delete(storageKey)`. Los registros en `files` y `document_jobs` son purgados.
  3. **Comunicaciones y Consentimientos:** Se eliminan los registros de notificaciones, preferencias y consentimientos del usuario.
  4. **PII y Preservación de Integridad Académica Institucional:**
     - Conforme a la normativa educativa colombiana (Decreto 1075 de 2015 / Registro Calificado), las instituciones deben custodiar el historial académico y las actas de evaluación emitidas.
     - Si el usuario cuenta con registros con integridad referencial bloqueada (p. ej., actas de grado o autoría de talleres), la cuenta se **anonimiza de forma irreversible**:
       - `name` = `'Usuario Anonimizado'`
       - `email` = `'deleted_<id>_<timestamp>@anonymized.local'`
       - `status` = `'DELETED'`
     - Si no existen dependencias restrictivas, la fila es purgada en su totalidad.
  5. **Idempotencia:** La ejecución reiterada de la solicitud de borrado devuelve `200 OK` con `alreadyDeleted: true` sin recrear datos ni fallar.
  6. **Auditoría:** Se registra el evento `USER_DATA_DELETED` en `audit_events` sin exponer PII.

---

### 1.3 Ciclo de Vida de Fuentes de Conocimiento (`DELETE /api/v1/lifecycle/source/:sourceId`)
- **Alcance:**
  - Elimina la fuente de conocimiento en `knowledge_sources` y purga en cascada todos sus fragmentos indexados en `knowledge_chunks`.
  - Si la fuente referenciaba un archivo físico en `files`, se elimina el blob del almacenamiento persistente.
- **Garantía Postcondición:**
  - *Una fuente eliminada deja de recuperarse*: los índices de búsqueda vectorial y de texto completo (`search_vector` / FTS en español) dejan de retornar cualquier coincidencia vinculada a dicha fuente.
  - La operación es idempotente (`200 OK` en ejecuciones repetidas).
  - Se audita el evento `KNOWLEDGE_SOURCE_DELETED` en `audit_events`.

---

### 1.4 Purga Periódica de Retención (`POST /api/v1/lifecycle/retention/purge-expired`)
- **Alcance:**
  - Purgado de sesiones de usuario expiradas en `auth_sessions` (`expires_at < NOW()`).
  - Purgado de tareas de procesamiento de documentos (`document_jobs`) finalizadas o fallidas con antigüedad superior a 30 días.
  - Limpieza de contadores de límite de tasa vencidos en `rate_limits` (`reset_at < NOW()`).
- **Auditoría:** Registra `RETENTION_PURGE_EXECUTED` con el balance de filas depuradas.

---

## 2. Resumen de Conservación y Destrucción

| Entidad | Operación: Exportar | Operación: Borrar Cuenta | Operación: Purga Retención |
| :--- | :--- | :--- | :--- |
| **Credenciales / Sesiones** | No exportado (secreto) | **Destruido inmediatamente** | Sesiones expiradas eliminadas |
| **Archivos / Blobs físicos** | Metadatos exportados (sin keys) | **Ficheros físicos borrados** | Jobs antiguos depurados (>30d) |
| **PII (Nombre, Correo)** | Exportado al titular | **Anonimizado irreversiblemente / Borrado** | Conservado según estatus activo |
| **Calificaciones / Rúbricas** | Exportado al titular | Preservado como histórico anónimo | Conservado por deber educativo |
| **Fuentes / Chunks RAG** | N/A | Conservado a nivel de asignatura | Eliminado bajo solicitud explícita |
| **Eventos de Auditoría** | Metadatos de auditoría | Conservado (trazabilidad institucional) | Retención prolongada auditable |

> [!NOTE]
> Las políticas de retención institucional detalladas (plazos contractuales específicos por universidad) se configuran por tenant sin alterar las garantías legales universales de la Ley 1581 de 2012.
