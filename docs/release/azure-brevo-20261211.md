# Activación de notificaciones Brevo — 2026-12-11

## Fuente y despliegue

- PR de implementación: https://github.com/lmcorredor0221/DanielaBackend/pull/8 (fusionado).
- Backend publicado: `e44a8458fae11e5154152606469461ce2d3a87a2`; merge de main: `ffe78e76535129012fddb132ae66e3921cd03059`.
- Frontend conservado: `b30dc847d0f62deaccab19e0a01113e22f99f0fa`.
- Regresión completa aprobada: https://github.com/lmcorredor0221/DanielaBackend/actions/runs/48791712149.
- Imagen compilada y probada una sola vez: https://github.com/lmcorredor0221/DanielaBackend/actions/runs/48795157267.
- Digest: `acrdanielac7e5db16.azurecr.io/daniela@sha256:c21e7b0cbcf63c7fef3cbb212f6b08000129a1822fbb0ecf72d478d9531596b2`.
- Revisión anterior: `daniela-prod--r48591620448-backend`.
- Revisión activa: `daniela-prod--r48795157267-backend`.

El workflow publicó la imagen con `deploy=false` mientras terminaba la regresión. Tras
su aprobación y el merge, se reutilizaron `validate`, `prepare` y las guardas del publicador
versionado para aplicar ese digest junto con los ajustes SMTP en una única revisión.
La lectura y escritura ARM usaron `2025-01-01`: la proyección de la extensión CLI local
añadía `imageType`, incompatible con ese contrato. El rechazo inicial no alteró producción.

## Configuración aplicada

- Cuenta Brevo existente: `leanagentbuilder`; plan Free, cuota compartida de 300 emails/día.
- Remitente verificado: `Daniela <contacto@ruwastudio.co>`.
- SMTP: `smtp-relay.brevo.com:587`, STARTTLS obligatorio y certificado validado.
- Clave dedicada `daniela-prod`, almacenada en Key Vault como `brevo-smtp-key`.
- Identidad de runtime: permiso de lectura limitado a ese secreto; `lifecycle=None` conservado.
- `SMTP_PASSWORD` inyectada únicamente al worker mediante `secretRef`.
- Worker multitenant: `notify` añadido a la lista existente; pools y concurrencia conservados.
- Corte de correo histórico: `NOTIFICATION_EMAIL_NOT_BEFORE=2026-12-11T13:50:50.387189Z`.
- Los ajustes `AUTH_MAIL_*` y el acceso por correo no fueron habilitados por esta operación.

Migración nueva aplicada una vez mediante el rol `daniela_migrator`, dentro de la red privada:
`0134_mt_notification_outbox_dispatch`, SHA-256
`9472e176f1d50d8a5d05ce2ae4ccb75ca4b9419fcb973ee4e8cda6ad12adade2`.
No se reimportaron datos ni se abrió PostgreSQL al acceso público. Una tarea manual temporal
permitió migrar y comprobar correo sin entregar credenciales de migrador a la aplicación.
La tarea temporal `daniela-brevo-setup` fue eliminada al terminar; sus resultados se conservaron
en las evidencias locales de la operación. No queda un servicio de migración permanente.

## Evidencia y alcance

- Compilación API y seis archivos de pruebas focales aprobados; diez pruebas del publicador aprobadas.
- Regresión completa de GitHub y prueba de la imagen final: PASS.
- `/readyz`: HTTP 200, DB CONNECTED; página principal: HTTP 200 y certificado HTTPS válido.
- API, plataforma, worker, probe y embeddings: ready, Running, cero reinicios.
- Única revisión activa y saludable: la nueva. El worker declara `institutionalTenantDiscovery=true` y `notify`.
- Prueba SMTP desde Azure usando el adaptador de la imagen publicada: aceptada.
- Brevo confirmó **Entregado** a `contacto@ruwastudio.co` el 11 de diciembre a las 08:53 (Bogotá).
- Message-ID: `<0f7d661d-8a1a-ad4f-ef56-27ad0dd0af01@ruwastudio.co>`.
- Segunda prueba: **Entregado** a `familiacorredorcortes@outlook.com` a las 08:56 (Bogotá),
  Message-ID `<9fabdc57-031a-d0b9-97ca-2a3f5d7fd403@ruwastudio.co>`.
- Dos correos técnicos enviados en total. En la segunda prueba se verificaron también los
  acentos correctos tras fijar UTF-8 en el lector local de la plantilla de la tarea; este
  ajuste pertenece al arnés de comprobación y no cambia las plantillas de la imagen de Daniela.

La prueba real es técnica, sin información académica. No se alteraron correos de estudiantes ni
se crearon cuentas para probar. No había un usuario institucional con los correos controlados
del titular; por eso la prueba de entrega externa usa directamente el adaptador desplegado.
La cola, aislamiento, preferencias, idempotencia y corte histórico tienen pruebas automatizadas;
el arranque del consumidor `notify` se verificó en producción. Esto no acredita un correo real
de calificación de un estudiante concreto ni una lectura humana del buzón.

## Dynadot y recuperación

MX `0 webhost.dynadot.com`, SPF, DKIM `default._domainkey`, DMARC y servidores DNS conservados.
Se añadieron únicamente el TXT de verificación y los dos CNAME de Brevo documentados en el
[runbook](../runbooks/BREVO-NOTIFICATIONS.md). Consulta pública posterior confirmó los valores.

Para detener envíos, retirar `notify` y desactivar `NOTIFICATION_MAIL_ENABLED` en una nueva
revisión. Antes de revertir consumidores, detener la revisión candidata: tráfico cero por sí
solo no detiene workers. Conservar datos, clave y corte para diagnosticar; no vaciar colas.
La migración aditiva puede permanecer. Dynadot no requiere cambios para revertir notificaciones.
