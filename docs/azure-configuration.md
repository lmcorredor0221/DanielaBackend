# Configuración de Daniela en Azure

Este procedimiento prepara los recursos y la conexión de GitHub. Una validación
correcta acredita autenticación OIDC y configuración de recursos; no acredita una
aplicación funcional, una base migrada ni la habilitación de usuarios.

La configuración se verificó el **7 de diciembre de 2026**. La [ejecución de
GitHub Actions 47931333115](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/47931333115)
terminó correctamente con autenticación OIDC e inspección de Azure; los jobs de
construcción y publicación se omitieron. `AZURE_DEPLOYMENT_ENABLED=false` y
`AZURE_RUNTIME_READY=false` continúan vigentes. Daniela no fue desplegada.

## Destino y alcance

La configuración verificada usa el grupo `rg-daniela-free`, el entorno
`cae-daniela-free` y la Container App `daniela-pilot`, en `eastus2`:

- Perfil **Consumption**, sin perfiles dedicados.
- Ingreso deshabilitado, mínimo de cero y máximo de una réplica.
- Sin reglas de escalado automáticas ni destino de ingestión de logs.
- Revisiones inactivas durante la fase de configuración; la imagen inicial puede
  ser un marcador de Azure y no representa código de Daniela desplegado.

App Service F1 se evaluó inicialmente, pero la cuota disponible de la suscripción
impidió aprovisionarlo. Este workflow no crea un plan pagado como alternativa.
La configuración usa Container Apps y no depende de App Service.

`DanielaBackend` es el **único publicador** de la aplicación integrada. Compila
`danielaFrontEnd` desde el submódulo `mockup/` y conserva interfaz y API bajo el
mismo origen. `frontend_ref` permite seleccionar explícitamente un SHA completo
del repositorio frontend para una compilación manual; vacío conserva el gitlink.
El repositorio frontend no publica directamente sobre esta Container App.
RuwaLanding tiene su propia configuración de alojamiento estático.

## Conexión de GitHub

Crear el environment de GitHub `azure-config` en este repositorio y permitir
despliegues únicamente desde la rama `main`. El workflow también comprueba esa
rama y el nombre exacto del repositorio antes del acceso Azure.

La identidad administrada de Azure debe tener una credencial federada:

```text
issuer: https://token.actions.githubusercontent.com
subject: repo:lmcorredor0221@178948960/DanielaBackend@1483597551:environment:azure-config
audience: api://AzureADTokenExchange
```

Este `subject` corresponde al claim `sub` real emitido por GitHub para este
repositorio y environment. GitHub tiene habilitado `use_immutable_subject: true`:
el propietario y el repositorio incluyen sus identificadores inmutables,
separados del nombre por `@`. Al crear o corregir la credencial federada, usar el
claim real y comprobar que coincide exactamente con Azure; inferir el formato
clásico sin IDs provoca `AADSTS700213` en esta configuración. GitHub documenta
el formato y su adopción en [Immutable subject claims for GitHub Actions OIDC
tokens](https://github.blog/changelog/2026-04-23-immutable-subject-claims-for-github-actions-oidc-tokens/).

Durante esta fase, los permisos verificados de la identidad federada de GitHub son
**Reader** sobre la Container App concreta y **Reader** sobre el entorno de
Container Apps. Esto permite las lecturas ARM de la aplicación, sus revisiones y
el entorno. Ambos scopes Reader se confirmaron al cierre. No necesita acceso a
Key Vault, claves de Storage ni permisos
para escribir recursos. `Container Apps Contributor` incluye operaciones de
lectura de secretos y no corresponde a esta validación de configuración.

La identidad de runtime `id-daniela-runtime` es distinta de la identidad de
GitHub y está asignada a la Container App. Se verificaron sus cinco asignaciones
Key Vault Secrets User, cada una sobre un secreto específico, sin
credenciales administrativas, de migración ni de plataforma. Ver el inventario
y los pasos pendientes en [servicios de datos](azure-data-services.md).

Una publicación futura requiere asignar explícitamente permisos de actualización
sobre la Container App después de revisar la preparación operativa. Cambiar las
variables de habilitación no concede esos permisos: el rol Reader no puede
publicar. No se necesita Contributor de toda la suscripción, secretos de cliente,
perfiles de publicación ni contraseñas GitHub.

Definir estas variables en `azure-config` (también se admiten variables del
repositorio):

| Variable | Valor |
| --- | --- |
| `AZURE_CLIENT_ID` | Client ID de la identidad federada |
| `AZURE_TENANT_ID` | Directorio de Azure |
| `AZURE_SUBSCRIPTION_ID` | Suscripción Free Trial seleccionada |
| `AZURE_RESOURCE_GROUP` | `rg-daniela-free` |
| `AZURE_CONTAINER_APPS_ENVIRONMENT` | `cae-daniela-free` |
| `AZURE_CONTAINER_APP_NAME` | `daniela-pilot` |
| `AZURE_DEPLOYMENT_ENABLED` | `false` durante la configuración |
| `AZURE_RUNTIME_READY` | `false` hasta completar la preparación operativa |

Los identificadores son configuración, no credenciales. Los secretos de runtime
permanecen en Azure y se referencian mediante `secretRef`.

## Ejecuciones manuales

En GitHub Actions, ejecutar **Azure Daniela configuration**, desde `main`:

| `build_image` | `deploy` | Resultado |
| --- | --- | --- |
| `false` | `false` | Solo valida OIDC, destino, escala, ingreso, logs y revisiones inactivas. |
| `true` | `false` | Lo anterior y construcción Linux de la imagen; sin ejecutar o publicar la imagen. |
| `true` | `true` | Solo continúa si ambas variables de habilitación son `true` y existen las referencias/configuración de runtime exigidas. |
| `false` | `true` | Rechazado. |

No hay triggers `push`, cron ni publicación automática. La concurrencia del
workflow serializa sus ejecuciones. La ejecución de configuración no llama la
aplicación, PostgreSQL ni un proveedor IA; tampoco aplica migraciones, realiza
bootstrap o habilita ingreso.

El Dockerfile existente ejecuta `npm ci`, compila el backend, genera el frontend
y conserva las dependencias de producción. El runtime utiliza Node 22 Alpine.
El contexto Docker excluye archivos `.env`, datos locales y workflows del
submódulo; el generador web también excluye `.github`. Las migraciones que
acompañan la imagen no se ejecutan al compilarla. `db/datasets` no se copia a la
imagen. No se crean artifacts Docker pesados en GitHub; cuando se solicita
publicación, el job publicador reconstruye desde los mismos SHAs de código.

Las actions están fijadas a commits de sus repositorios oficiales: checkout
`v7.0.1` y Azure Login `v3.1.0`. Revisar los pins al actualizar esta configuración.

## Imagen en GHCR y publicación futura

Solo el job de publicación recibe `packages: write`. Usa el `GITHUB_TOKEN` efímero
para publicar en `ghcr.io/lmcorredor0221/danielabackend`, con una etiqueta que
incluye backend, frontend y número de ejecución. Después comprueba un pull con
una configuración Docker anónima antes de cambiar Azure y utiliza el digest
inmutable de esa imagen.

**Un paquete GHCR nuevo puede ser privado aunque el repositorio sea público.**
Si el pull anónimo falla, la imagen ya estará en GHCR, pero Azure no se actualiza.
Revisar el contenido del paquete y hacer público ese paquete de forma explícita
si se desea continuar. El workflow no cambia su visibilidad ni instala tokens
permanentes de GitHub en Azure.

Una publicación habilitada exige primero que todas las revisiones estén
inactivas y actualiza solo la imagen del contenedor existente. El workflow nunca
detiene una revisión en ejecución: un futuro reemplazo requiere una pausa
operativa separada y explícita. Esto evita acumular varias revisiones activas,
ya que el máximo de una réplica se aplica a cada revisión.
La actualización puede crear una revisión activa; conserva ingreso deshabilitado
y escala mínima cero. No es una prueba funcional ni habilita acceso público. La
operación de publicación está fuera de la fase de configuración actual.

## Preparación pendiente antes de habilitar runtime

`AZURE_RUNTIME_READY=true` debe representar una validación operativa documentada.
El workflow inspecciona referencias y configuración, pero **no valida privilegios
SQL, existencia de datos ni conectividad PostgreSQL**. No establecer esa variable
solo para superar la guarda.

1. Consultar el estado verificado de PostgreSQL descrito en
   [servicios de datos](azure-data-services.md) y revisar/aplicar las migraciones
   mediante un procedimiento operativo separado. Las 133 migraciones del
   repositorio siguen pendientes de revisión para PostgreSQL administrado.
   Usar un rol de migración distinto de los roles de runtime. No copiar datos o
   credenciales locales como parte de esta configuración.
2. Usar las referencias ya preparadas para `APP_DATABASE_URL` y
   `PG_BOSS_DATABASE_URL`, con roles diferentes, y validar sus permisos sobre las
   tablas después de migrar. El
   rol institucional debe superar `assertInstitutionalRuntimeRole`: miembro de
   `app_rw`, sin superusuario, BYPASSRLS, CREATEDB, CREATEROLE, replicación, DDL,
   pertenencia al plano global ni escritura directa de secretos de tenant.
   Precrear el esquema del broker y mantener `PG_BOSS_CREATE_SCHEMA=false`.
3. Conservar `JWT_SECRET`, `SESSION_SECRET` y `APP_KEK` ya almacenados en Key Vault
   y referenciados en ACA; integrar esas referencias en las variables de la
   futura revisión. Configurar `NODE_ENV=production`, `ENABLE_DEMO_ENDPOINTS=false` y
   `AI_MODE=live`. **`AI_MODE=simulated` está prohibido por el código en producción.**
   `live` no constituye autorización para consumir IA: preparar proveedores,
   límites por tenant y habilitación operativa por separado.
4. Elegir `AUTH_MODE=local` u `oidc`. Local necesita tenant y cuentas previamente
   aprovisionados y `DEFAULT_TENANT_ID` para `/config.json`. OIDC necesita la
   configuración institucional validada. Mantener cookies seguras, origen HTTPS
   exacto y acceso del frontend/API bajo el mismo origen. No usar `demo` ni
   `NODE_ENV=development` para forzar un arranque remoto.
5. Completar la preparación de almacenamiento persistente descrita en
   [servicios de datos](azure-data-services.md). El adaptador actual es de disco local y
   usa `BLOB_STORAGE_PATH`. El disco efímero del contenedor no sirve para conservar
   documentos. API y workers necesitan un volumen compartido (por ejemplo Azure
   Files, con costo propio) o una integración de almacenamiento implementada y
   verificada. Registrar el share en el entorno no lo monta en la aplicación;
   ese montaje y `BLOB_STORAGE_PATH=/mnt/daniela-documents` pertenecen a una
   revisión futura. `STORAGE_DRIVER` y `STORAGE_LOCAL_DIR` no cambian ese adaptador.
6. Diseñar la ejecución de los workers y el plano de control. El worker de
   `pg-boss` es un proceso separado; cero réplicas y ausencia de reglas significa
   que no procesará colas. El control-plane exige `PLATFORM_DATABASE_URL` y
   `PLATFORM_JWT_SECRET` exclusivos y su propio perfil SQL. El proxy actual solo
   admite HTTP loopback, por lo que no acepta otra aplicación remota como target.
   Un sidecar requiere su entorno y secretos aislados. Este workflow rechaza
   múltiples contenedores hasta que se revise ese diseño de ejecución.
7. Preparar backups y recuperación, validar las funciones necesarias y definir
   el costo del runtime antes de habilitar ambas variables de despliegue.

## Crédito y consumo

Conservar el límite de gasto de Free Trial y no convertir la suscripción a pago
por uso como solución automática a cuotas. La oferta de USD 200 tiene un plazo
limitado; esta configuración no extiende su vigencia ni acredita el saldo actual.
Revisar **Cost Management + Billing** y las condiciones de la oferta de la cuenta.
Los presupuestos envían alertas, no son un interruptor automático de gasto.

Consumption incluye franquicias mensuales, pero uso, almacenamiento, red y otros
servicios pueden consumir crédito. Mantener mínimo cero, máximo uno, sin ingreso,
sin reglas de escalado, sin logs de pago y con revisiones inactivas reduce consumo
durante la preparación. Una cuota cero o región no disponible debe resolverse
revisando opciones y costo; no cambiar automáticamente a un plan dedicado.

Referencias oficiales: [OIDC con Azure Login](https://github.com/Azure/login),
[escala de Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/scale-app),
[precios de Container Apps](https://azure.microsoft.com/en-us/pricing/details/container-apps/),
[almacenamiento en Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts),
[límite de gasto Azure](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit),
[visibilidad de paquetes GHCR](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).
