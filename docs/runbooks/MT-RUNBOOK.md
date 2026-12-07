# Runbook de operación y reversión de la POC

**Versión:** 1.1 · **Actualizado:** 2026-12-07 · **Ámbito:** piloto multitenant de Daniela.

Este runbook describe la puesta en marcha, operación y recuperación de la POC con las capacidades validadas en MT99. No contiene credenciales ni habilita proveedores, correo, publicación o despliegue externo por sí solo. Los ensayos de MT99 usaron base desechable, proveedores simulados y servicios loopback.

## 1. Responsabilidades y límites

| Actor | Responsabilidad |
| --- | --- |
| Administrador de plataforma | Crea tenants y su primer administrador; configura por tenant el proveedor/modelo IA y los mecanismos de identidad; administra períodos contractuales de licencia y consulta consumo global. Las claves se ingresan y rotan en el canal de administración; nunca se muestran al administrador institucional ni se guardan en documentos. |
| Administrador institucional | Administra usuarios, materias, períodos y ofertas académicas de su tenant; importa el roster, consulta recibos y asigna docentes. No puede leer ni modificar secretos de IA, identidad global ni configuración de otros tenants. |
| Docente | Revisa el material heredado en modo borrador, corrige su edición y decide si la publica para su oferta. La copia no publica contenido ni sustituye la revisión docente. |
| Estudiante | Usa recursos asignados a su tenant/oferta. La licencia del período contractual se activa al aceptar su primera interacción elegible; autenticarse, importar usuarios o copiar recursos no la consume. |

Todas las operaciones administrativas requieren sesión, permiso y tenant correctos. Los identificadores de tenant y recursos no deben aceptarse del cliente como autoridad para consultar otro tenant.

## 2. Antes de habilitar un tenant

1. Identifica el entorno y propietario técnico. En pruebas, confirma que ambas URLs de API apunten exactamente a `plataforma_test_disposable` en loopback. No uses `plataforma_pedagogica` para fixtures ni ejecutes limpieza amplia sobre una base compartida.
2. Antes de cambios de configuración o migración en un entorno persistente, toma y verifica el respaldo conforme al procedimiento de infraestructura. Confirma espacio, versión de Node/runtime y compatibilidad de migraciones; no reduzcas el rol de producción a un usuario propietario o superusuario.
3. En la consola de plataforma crea el tenant con slug único y crea su primer administrador institucional. Entrega la contraseña inicial por un canal seguro fuera del repositorio y exige que el usuario la rote al ingresar.
4. Registra el tenant, administrador responsable, fecha y ticket/propósito en el sistema de auditoría institucional. No incluyas contraseñas, API keys, tokens OIDC, OTP, CSV con PII o secretos en notas o logs.

## 3. Proveedor de IA por institución

1. El administrador de plataforma elige proveedor, modelo y configuración **en el tenant seleccionado**. Verifica el identificador del tenant antes de guardar.
2. Ingresa o rota el secreto desde la interfaz/operación protegida existente. La vista posterior debe mostrar metadatos/redacción, nunca el valor recuperable. Los administradores institucionales no deben recibir permisos de escritura o lectura de claves.
3. Comprueba estado, proveedor, modelo y consumo desde la consola. Una prueba real de proveedor sólo se habilita con autorización y presupuesto del tenant; usa el mecanismo de prueba previsto y no copies la clave a terminales, logs o informes.
4. Si una clave necesita rotación, utiliza el flujo autorizado de rotación de credenciales de plataforma. Confirma el nuevo estado sin mostrar el secreto y conserva el evento de auditoría. No vuelvas a habilitar lectores legacy de claves plaintext.

La suite MT99 probó autoridad, aislamiento, reserva y ledger con proveedores simulados. No acredita disponibilidad, precio, cuota ni conectividad real de DeepSeek, OpenAI o Google.

## 4. Inicio de sesión e identidad institucional

1. El administrador de plataforma configura el proveedor de autenticación en el tenant: issuer/metadata, client ID, secreto cifrado, tipo de proveedor, claims admitidos y restricciones institucionales (por ejemplo, directorio de Entra o dominio de Workspace). Revisa la política de claims antes de activarlo.
2. Verifica que el proveedor A no se muestre ni autentique usuarios del tenant B. Usa primero el IdP de prueba loopback; un IdP institucional real requiere autorización y coordinación con esa institución.
3. Para un piloto, habilita el acceso temporal de baja fricción sólo en el tenant, con fecha inicial/final y canales permitidos. Registra responsable, caducidad y plan de apagado. El correo/OTP/enlace mágico requiere transporte real configurado, dominio y entrega verificados; mientras no exista, no afirmes que se entregan mensajes ni generes invitaciones reales.
4. Para migrar a SSO definitivo, vincula la identidad institucional al usuario ya registrado y valida que se conserva el mismo `user_id`, matrículas, resultados e historial. Prueba login, cierre/revocación del acceso piloto y login SSO antes de apagar el mecanismo temporal para ese tenant.
5. Si falla el cambio, revierte la política del tenant a su versión anterior si sigue vigente, conserva el usuario y la identidad vinculada, revoca sesiones comprometidas y registra el evento. No borres usuarios para “reiniciar” la migración.

## 5. Importación de estudiantes y docentes

1. El administrador institucional prepara CSV UTF-8 con las columnas permitidas y el código de materia/oferta correcto. Límites vigentes del parser: hasta 5 MiB, 5.000 filas de datos, 32 columnas y 64 KiB por celda. No agregues contraseñas, tokens ni información clínica o académica no requerida.
2. Selecciona tenant, oferta y rol predeterminado/mapeos. Ejecuta **vista previa** y revisa filas listas, duplicadas, conflictos y errores; el preview no crea usuarios/matrículas y no consume licencias.
3. Confirma la importación sólo después de revisar el preview. Conserva `requestId` y el recibo durable para recuperar el estado; reintenta con la misma operación/idempotency key si la respuesta fue incierta. No crees una segunda importación por asumir que una espera agotada equivale a fallo.
4. Para un fallo recuperable, consulta el recibo, estado del worker y resultados por fila; usa reintento o cancelación conforme al estado. La PII de staging tiene TTL separado de recibos/hashes/auditoría. Una retención no autoriza borrar usuarios o historial.
5. En la POC actual, no se deben enviar correos reales sin configurar y probar un transporte autorizado. Las pruebas MT99 dejan SMTP vacío y demuestran importación sin envío.

## 6. Períodos y herencia académica

1. Crea el período académico nuevo y la oferta de la materia dentro del tenant. El período académico no es el período contractual de licencias: ambos se administran por separado.
2. Selecciona el período/oferta fuente y destino, revisa el manifiesto y confirma la vista previa versionada. Selecciona explícitamente currículo, talleres publicados, perfiles de tutor, vínculos de conocimiento, borradores y/o estructura que correspondan.
3. El worker copia componentes académicos al destino con IDs/referencias remapeados. La edición destino queda en preparación/borrador; no copia resultados, sesiones, evaluaciones, notas ni matrículas históricas como registros nuevos. No crea licencias ni activa estudiantes.
4. Si una operación se detiene, consulta su recibo/progreso y conserva los componentes completados. Un reintento reutiliza la revisión y el manifiesto confirmados; no edites los snapshots ni repitas con otra clave sin revisar el recibo. Cancela sólo si el administrador decide detener los componentes pendientes.
5. Asigna docentes al destino. El docente revisa contenido, apoyos, evaluación, versión y preparación; corrige o acepta la edición y decide explícitamente publicar. La fuente del período anterior permanece inalterada y consultable bajo autorización de acceso histórico.
6. Para un estudiante recursante, importa/matricula su identidad existente a la oferta del período nuevo. El contexto nuevo y el histórico se separan por tenant/oferta/período; la historia anterior permanece de sólo lectura según permisos concedidos.

## 7. Períodos contractuales y uso de licencias

1. El administrador de plataforma crea un borrador de contrato por tenant con nombre, vigencia, zona horaria y referencia contractual. La referencia académica es opcional; cuando se indica, debe pertenecer al mismo tenant.
2. Revisa la capacidad y sus condiciones y confirma con motivo, fecha efectiva e idempotency key. Las modificaciones posteriores generan revisiones auditables. Los períodos de distintos semestres/años no se sobrescriben entre sí.
3. La licencia utilizada se contabiliza una sola vez por estudiante y período contractual cuando se acepta su primera interacción elegible con taller o tutor. Interacciones posteriores en ese contrato no duplican la activación; otro período contractual tiene su propia activación.
4. Importar usuarios, iniciar sesión, copiar una oferta, crear una matrícula o cerrar un período académico no constituye primera interacción ni incrementa licencias. Verifica contratadas, usadas, disponibles, porcentaje, costo y adopción contra el período seleccionado.
5. Para resolver una discrepancia de capacidad, consulta activación, recibo de interacción, período y evento de auditoría. No borres filas de activación para corregir un indicador; registra una reversión/reconciliación por el flujo auditado correspondiente.

## 8. Diagnóstico y recuperación

- **Respuesta HTTP demorada o resultado incierto:** recupera la operación/recibo por su identificador; no cambies el payload y reintentes con otra clave hasta verificar idempotencia.
- **Importación atascada:** consulta estado, lease y filas pendientes. Un lease expirado se cerca antes de procesar/purgar; no borres staging mientras el worker conserve un lease vigente.
- **Herencia parcial:** conserva progreso confirmado; corrige el componente fallido y reintenta sólo lo permitido por el recibo. No publiques la oferta mientras falten revisiones docentes.
- **Login cruzado o tenant equivocado:** deshabilita temporalmente el proveedor/canal afectado en ese tenant, conserva los registros, revoca sesiones afectadas y verifica identidades y memberships con actor autorizado. No “corrijas” una cuenta moviéndola a otro tenant sin migración auditada.
- **Desfase de consumo:** contrasta recibos de interacción aceptada con activaciones del período; separa llamadas IA de licencias académicas. El ledger de tokens y el registro de licencias miden eventos distintos.
- **Secreto expuesto o sospecha de acceso:** rota la credencial por el canal de plataforma, invalida sesiones/tokens pertinentes, conserva la auditoría y analiza sólo metadatos. Nunca pegues el valor en un ticket o log.

## 9. Reversión y liberación

1. Antes de una versión, verifica artefacto/build, migraciones pendientes, respaldos y los gates focales de las funciones tocadas. Registra hashes de la versión y plan de reversión.
2. Si una regresión aparece antes de activar un tenant, detén el rollout. Si ya hay escrituras, pausa el canal/workers afectados y conserva receipts/historial; despliega la versión compatible anterior sólo si el esquema aditivo y los contratos permiten ambos lectores.
3. Las migraciones ya aplicadas no se deshacen con `DROP` manual ni borrando tablas. Usa una migración correctiva hacia delante o la restauración coordinada del respaldo si la integridad lo exige. Confirma el alcance/tenant y el hash del respaldo antes de una restauración.
4. Repite las pruebas focales de los componentes afectados en una base desechable. Reactiva el tenant únicamente después de comprobar aislamiento, estado del worker, login, operación académica, licencias y auditoría.
5. La validación real con IdP institucional, entrega real de correo, consumo con proveedor IA real, revisión humana docente y cualquier publicación externa son gates separados. Los resultados de MT99 son de fixture; no sustituyen esas validaciones.

## 10. Evidencia técnica y límites de MT99

La ejecución MT99 se hizo sobre `plataforma_test_disposable` y esquemas temporales; los postchecks registraron cero esquemas residuales. Se usaron red loopback, IA simulada, SMTP/IdP externo desactivados y cero publicaciones. La prueba de 5.000 filas usa un aplicador `NOOP` y mide latencia/ledger del worker, no el alta real de 5.000 personas ni su rendimiento con correo o proveedor externo. MT00a no conserva percentiles comparables; el resultado MT99 establece el primer baseline medido. El recibo de MT99 es evidencia histórica del archivo de planificación, no una dependencia operativa de este runbook. Los recibos nuevos generados desde el repositorio backend se guardan junto con su `RESULTS.md` en `docs/release/evidence/<fecha>/<lote>/`.
