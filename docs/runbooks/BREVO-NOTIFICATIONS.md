# Notificaciones de Daniela mediante Brevo

## Estado de producción — 2026-12-11

Código basado en main `1392362cc374b6c9d869fc99e086169687ba532a`. Frontend conservado.
Integración activada desde `e44a8458fae11e5154152606469461ce2d3a87a2`, incorporado a main
mediante PR #8. Cuenta existente `leanagentbuilder` (`lmcorredor@gmail.com`), plan Free.
Dominio `ruwastudio.co` y remitente `Daniela <contacto@ruwastudio.co>` verificados.
Prueba técnica desde Azure entregada a `contacto@ruwastudio.co`, confirmada en los logs de Brevo.
Véase [recibo de activación](../release/azure-brevo-20261211.md) para alcance y trazabilidad.

El transporte usa Nodemailer ya instalado: AUTH, STARTTLS obligatorio (587), validación
de certificado, tiempos limitados y errores sin credenciales ni respuestas privadas del proveedor.
Las entregas de la cola mantienen idempotencia y aislamiento por tenant. Un resultado SMTP
incierto queda UNKNOWN para conciliación; no se reenvía automáticamente.

## Cuenta y correo corporativo

1. Reutilizar la cuenta Brevo Free existente y su verificación completada.
   No contratar add-ons ni comprar créditos. La cuota gratuita es 300 envíos **al día**, compartida
   por Daniela, todas sus instituciones y Lean Agent Builder; no es 300 por tenant ni por mes.
2. Verificar dominio `ruwastudio.co` y remitente `Daniela <contacto@ruwastudio.co>`.
   Incorporar únicamente TXT de verificación y selectores DKIM que Brevo entregue.
   No usar autenticación DNS automática que reemplace la política DMARC existente.
3. Conservar NS, MX, SPF, DKIM Dynadot y DMARC. Snapshot DNS público leído el 2026-12-11:

| Nombre | Tipo | Valor | Prioridad |
| --- | --- | --- | --- |
| @ | MX | webhost.dynadot.com | 0 |
| @ | TXT | v=spf1 mx include:webhost-mail-out.dynadot.com include:spf.webhost.dynadot.com ~all | — |
| default._domainkey | CNAME | clients._domainkey.webhost.dynadot.com | — |
| _dmarc | TXT | v=DMARC1; p=none; rua=mailto:client-dmarc@dynadot.com | — |

   El TXT adicional existente y los registros web también se conservan.
   Antes de escribir en Dynadot: exportar zona completa, incluidos TTL y NS, y comparar tras guardar.
   Registros añadidos el 2026-12-11, TTL 300 segundos:

| Nombre | Tipo | Valor |
| --- | --- | --- |
| @ | TXT | brevo-code:7a123ac89ec3cd9a670be25688c52fe9 |
| brevo1._domainkey | CNAME | b1.ruwastudio-co.dkim.brevo.com |
| brevo2._domainkey | CNAME | b2.ruwastudio-co.dkim.brevo.com |

   Los servidores siguen siendo `ns1.dyna-ns.net` y `ns2.dyna-ns.net`.
4. Crear una clave SMTP dedicada a Daniela (no una API key). Guardarla como secreto, nunca en Git,
   logs, argumentos visibles o recibos. El usuario SMTP es el que muestre Brevo; puede diferir del login.

## Activación en Azure

1. Guardar revisión/digest/configuración previa de `daniela-prod`.
2. Aplicar **solo** la nueva migración `0134_mt_notification_outbox_dispatch.sql` mediante el
   migrador existente. Amplía el descubrimiento a `notify` cuando se pide explícitamente;
   los tipos por defecto y los permisos de payload quedan restringidos.
3. Publicar desde Git mediante `Azure Daniela release`, con backend exacto y el frontend desplegado.
4. Guardar la clave en Key Vault y una referencia de secreto en Container Apps conforme al patrón
   de identidad ya utilizado. Asignar la configuración únicamente al contenedor `worker`:

| Variable | Valor |
| --- | --- |
| NOTIFICATION_MAIL_ENABLED | true |
| NOTIFICATION_EMAIL_NOT_BEFORE | ISO UTC del momento de activación; conservar en releases posteriores |
| SMTP_HOST | smtp-relay.brevo.com |
| SMTP_PORT | 587 |
| SMTP_SECURE | false (se exige STARTTLS) |
| SMTP_USER | login SMTP entregado por Brevo |
| SMTP_PASSWORD | secretRef: brevo-smtp-key |
| SMTP_FROM | Daniela <contacto@ruwastudio.co> |
| OUTBOX_EVENT_TYPES | lista existente más notify |

   Corte activo: `2026-12-11T13:50:50.387189Z`. No reemplazarlo por la hora de cada release.
   La clave dedicada de Brevo se llama `daniela-prod`; su vencimiento es el 11 de diciembre
   de 2027. Brevo también indica caducidad tras 90 días de inactividad. Rotar de forma
   coordinada con el secreto `brevo-smtp-key` y su referencia versionada en Container Apps.

   Los eventos anteriores al corte, o sin fecha original verificable, generan únicamente
   notificación dentro de la aplicación. No se debe mover el corte en cada despliegue.
   `AUTH_MAIL_*` y `AUTH_ACCESS_MAIL_WORKER_ENABLED` pertenecen al acceso por correo y mantienen
   su configuración: habilitar notificaciones no activa enlaces de autenticación.
5. Confirmar readiness, contenedores sin reinicios, trabajador de `notify` registrado y cola operativa.

## Validación y cuota

- `node ops/notification-mail-smoke.mjs` verifica TLS/AUTH sin enviar.
- Con variables inyectadas de forma privada, `node ops/notification-mail-smoke.mjs --send --to <cuenta-controlada>`
  envía un único aviso técnico sin datos académicos. La autorización de esta tarea cubre la prueba.
- Comprobar la entrega en los logs de Brevo y en el buzón receptor; `ACCEPTED_BY_SMTP`/SENT solo
  significan aceptación, no llegada a la bandeja. No marcar DELIVERED manualmente.
- Hacer una notificación representativa por la cola para un usuario de prueba controlado, conservando
  tenant, preferencias e idempotencia. No cambiar el email de un estudiante para probar.
- Brevo Free impone la cuota del proveedor. Al agotarla puede retener correo transaccional en su cola;
  no se promete entrega inmediata. Revisar crédito y pendientes en Brevo. Rechazos SMTP 4xx tienen
  reintento acotado; 5xx son permanentes y respuestas inciertas se concilian.
- No configurar el webhook público genérico como webhook Brevo: falta un contrato autenticado y
  mapeo específico de eventos del proveedor. La comprobación de entrega de esta fase usa sus logs/buzón.

## Recuperación

Retirar `notify` de OUTBOX_EVENT_TYPES y establecer NOTIFICATION_MAIL_ENABLED=false para detener
nuevos envíos. Una revisión sin tráfico HTTP puede seguir consumiendo colas: detener su worker/revisión
antes de reactivar la anterior. Conservar secreto y datos para diagnosticar; no vaciar outbox.
La migración es aditiva y puede permanecer durante una reversión de imagen. El correo Dynadot
no depende de esta activación; no cambiar su MX/SPF/DKIM/DMARC para revertir notificaciones.

Fuentes: [SMTP Brevo](https://help.brevo.com/hc/en-us/articles/7924908994450-Send-transactional-emails-using-Brevo-SMTP),
[cuota gratuita](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan),
[autenticación de dominio](https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC).
