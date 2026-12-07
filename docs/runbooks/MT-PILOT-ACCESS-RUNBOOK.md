# Runbook operativo: transición de piloto a SSO

**Versión:** 1.1 · **Actualizado:** 2026-12-07 · **Ámbito:** backend canónico de Daniela.

Este procedimiento migra una cuenta preaprovisionada desde acceso PoC a la autenticación OIDC institucional, conservando el mismo `tenantId`, `userId` y registros académicos. No enlaza cuentas automáticamente por correo y no crea usuarios nuevos durante el vínculo.

## Antes del cambio

1. Confirma la institución y el tenant exactos. Guarda un recibo operativo sin tokens, secretos ni correo completo: tenant, revisión de política, proveedor OIDC, vigencia del piloto, responsables, hora UTC y conteos de usuarios afectados.
2. El superadministrador valida el proveedor OIDC de ese tenant con el mecanismo existente: issuer, client ID, secreto almacenado, redirect URI, claims, audiencia y estado `VALID`. No cambies el proveedor de otro tenant.
3. Confirma que las personas ya están preaprovisionadas con el rol y las materias/secciones correctos. Compara el identificador interno del usuario y las matrículas antes del vínculo. Resolver homónimos o correos repetidos es una decisión institucional; el correo no identifica una cuenta.
4. Conserva disponibles ambos canales durante la ventana acordada: política OIDC y overlay PoC vigente. Informa al usuario que deberá completar el vínculo explícito de su cuenta.

## Vincular una cuenta

1. Un administrador autorizado emite una invitación `OIDC_LINK` para el usuario preexistente desde la gestión de acceso institucional.
2. Entrega una sola vez el enlace y el código por un canal controlado. No los incluyas en tickets, logs, capturas o reportes. La invitación queda ligada al tenant, usuario, proveedor y versiones de política/configuración; caduca, se revoca o se consume una sola vez.
3. El usuario abre el enlace, introduce el código y completa el inicio de sesión en el IdP. El callback debe validar state, nonce, PKCE, issuer, audiencia y firma. La identidad estable del proveedor se agrega al `userId` indicado por la invitación; un correo coincidente por sí solo devuelve el flujo de vínculo requerido.
4. Confirma con el usuario el acceso SSO y los recursos asignados. Comprueba que se conserva el mismo `userId`, rol, tenant, matrícula, resultados, interacciones y consumo/licencia histórico. El estado de credenciales (`LOCAL_READY`/`SSO_LINKED`) y el estado de la concesión PoC se consultan por separado en sus superficies existentes.

## Apagar el piloto del tenant

1. Sólo después de probar SSO para los grupos afectados, el superadministrador desactiva o vence el overlay PoC de ese tenant mediante el endpoint de configuración existente y el `expectedVersion` vigente. No cambies `mode`, proveedor OIDC ni otros campos si no forman parte de la decisión aprobada.
2. Comprueba que una nueva concesión PoC no se puede emitir/canjear y que las sesiones PoC quedan rechazadas según el gate de política. Comprueba también que el usuario inicia sesión por OIDC con el mismo `userId` y mantiene los mismos recursos académicos. La autenticación local u OIDC de otras cuentas/tenants no debe verse afectada.
3. Revoca concesiones `POC_LOGIN` pendientes del tenant con el mecanismo existente. Conserva metadatos mínimos de auditoría y los registros consumidos; no borres usuarios ni invitaciones históricas para “limpiar” el piloto.
4. Registra el `expectedVersion` anterior/nuevo, conteos agregados de concesiones revocadas, cuentas probadas, errores, decisión y fecha de apagado. Nunca registres códigos, tokens, hashes de token, claves o claims sensibles.

## Si el SSO no funciona

1. No retires la identidad OIDC confirmada, no fusiones usuarios y no cambies el acceso por coincidencia de correo.
2. Revisa issuer/configuración, reloj, claims y auditoría con IDs de correlación saneados. Corrige el proveedor y repite la validación del superadministrador.
3. Si se requiere continuidad del piloto, el superadministrador vuelve a habilitar explícitamente el overlay sólo para ese tenant, con fechas futuras, canales necesarios, nuevo `expectedVersion` y una decisión registrada. Emite nuevas concesiones; no reactives ni reconstruyas tokens anteriores.
4. Al estabilizar SSO, repite el apagado y las verificaciones anteriores.

## Recibo de transición

Campos permitidos: `tenantId`, revisión de política previa/nueva, `authProviderId`, inicio/fin de PoC, hora UTC, responsables, conteos agregados de concesiones emitidas/consumidas/revocadas, cuentas verificadas por IDs internos protegidos, resultado de checks, códigos de correlación saneados y decisión de corte.

Excluir: email sin enmascarar, nombres, códigos/enlaces de acceso, tokens, contraseñas, secretos OIDC, ciphertext, claims completos, respuestas personales y datos académicos detallados. No atribuir consumo de IA ni costos de correo al tenant sin medición existente.

## Límites del runbook

La activación del proveedor SSO real, el envío de correo real y la decisión de apagar un piloto son acciones operativas posteriores que requieren la institución y su ventana de cambio. Las pruebas locales usan únicamente un IdP loopback firmado y una concesión `ADMIN_HANDOFF`; no contactan servicios externos.
