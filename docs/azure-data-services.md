# Preparación de los servicios de datos de Daniela

La configuración de los servicios de datos se verificó el **7 de diciembre de
2026, por la tarde en Bogotá**. PostgreSQL quedó detenido; la base tiene cero
tablas de aplicación y cero migraciones aplicadas. Se comprobaron los permisos,
las referencias de secretos y el registro de Azure Files en el entorno.

**Daniela no fue desplegada.** No se modificó el template de la Container App,
no se creó ni activó una revisión, no se montó el almacenamiento y no se habilitó
ingreso. Las migraciones y la preparación operativa del runtime siguen pendientes.

La [ejecución de GitHub Actions 47931333115](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/47931333115)
terminó correctamente: autenticación OIDC e inspección de Azure, con construcción
y publicación omitidas. Ambas variables de habilitación permanecen en `false`.

## Recursos y estado verificado

Todos los recursos pertenecen a `rg-daniela-free`.

| Recurso | Configuración | Estado al cierre |
| --- | --- | --- |
| PostgreSQL Flexible Server `pg-daniela-c7e5db16` | PostgreSQL 16, `centralus`, Burstable `Standard_B1ms`, 32 GiB | `Stopped`; cuatro logins SQL comprobados antes de detenerlo |
| Base de datos `daniela` | Cero tablas de aplicación y cero migraciones | Esquemas preparados: `public`, `platform_control` y `pgboss` |
| Key Vault `kv-daniela-c7e5db16` | Standard, autorización Azure RBAC | Nueve secretos habilitados; cinco referencias ACA versionadas verificadas |
| Identidad `id-daniela-runtime` | Identidad administrada exclusiva del runtime, asignada a `daniela-pilot` | Cinco asignaciones Key Vault Secrets User, cada una limitada a un secreto institucional |
| Storage Account `stdanielac7e5db16` | StorageV2, Standard_LRS | Transferencia segura, TLS mínimo 1.2, blobs anónimos deshabilitados y cifrado del servicio Files habilitado |
| Share `daniela-documents` | SMB, TransactionOptimized, cuota 5 GiB | Registro `daniela-documents` en `cae-daniela-free`, ReadWrite; sin montar en la app |
| Container App `daniela-pilot` | Entorno `cae-daniela-free`, `eastus2` | Template e imagen sin cambios; única revisión `daniela-pilot--lgqpah2` inactiva, cero réplicas; sin ingreso, mínimo 0, máximo 1 |

PostgreSQL está en una región distinta de Container Apps. Antes de habilitar el
runtime, revisar conectividad, latencia y posibles cargos por transferencia entre
regiones. La región de la base no convierte la preparación en una validación de
red ni de disponibilidad.

## Roles SQL y migraciones pendientes

| Rol preparado | Uso | Alcance de las credenciales |
| --- | --- | --- |
| `daniela_app` | API institucional, con permisos `app_rw` revisados | Referencia `app-db-url` |
| `daniela_broker` | Conexión separada del broker `pg-boss`, propietario de su esquema `pgboss` | Referencia `boss-db-url`; mantener `PG_BOSS_CREATE_SCHEMA=false` |
| `platform_runtime` | Plano de control, con pertenencia a `platform_rw` revisada | Solo operador durante esta fase; no se entrega a la API institucional |
| `daniela_migrator` | Propietario de la base y responsable de migraciones revisadas, sin CREATEROLE | Solo operador; no se entrega a la API ni al worker |
| Administrador de PostgreSQL | Aprovisionamiento y administración | Solo operador; no se usa como conexión de aplicación |

Los cuatro logins de aplicación, broker, plataforma y migrador se comprobaron
con TLS, validación de certificado y hostname. Sus atributos, pertenencias y
privilegios esperados para la base vacía fueron verificados. El broker es dueño
de su propio esquema; no se le concedió administración general de la base.

Las **133 migraciones** existentes en `db/migrations` permanecen pendientes.
Requieren revisión de compatibilidad de roles y privilegios con PostgreSQL
administrado de Azure antes de ejecutarse. No conceder superusuario, BYPASSRLS,
CREATEDB o CREATEROLE al runtime para superar errores de migración o de arranque.
`app_rw` y `platform_rw` delimitan los permisos institucionales y del plano de
control respectivamente; `daniela_app` no debe pertenecer a `platform_rw`.
El administrador prepara los roles necesarios: no se concede CREATEROLE al
migrador para ejecutar sin revisión las migraciones históricas.

La creación de un login no certifica sus permisos efectivos ni sustituye las
verificaciones de `assertInstitutionalRuntimeRole`. Las comprobaciones SQL
completas del runtime dependen de tablas y permisos que todavía no existen en
la base vacía; permanecen pendientes hasta una migración revisada.

## Acceso temporal y TLS de PostgreSQL

La preparación de SQL usó una regla temporal de firewall para la IP pública del
operador. Esa regla fue eliminada: la consulta final devolvió una lista vacía de
reglas y la consulta de la regla eliminada respondió 404. No quedó acceso general
para servicios Azure ni un rango de IP abierto. La conectividad de producción de
la Container App se diseña y valida en una fase posterior.

Se verificaron `require_secure_transport=on` y
`ssl_min_protocol_version=TLSv1.2`. Las cuatro conexiones de comprobación tuvieron
TLS activo y validación de certificado y hostname, con `rejectUnauthorized` habilitado.

Las conexiones del API, broker y herramientas Node/PostgreSQL deben verificar
el certificado del servidor y su hostname. Usar `sslmode=verify-full` y raíces CA
de confianza vigentes, con TLS 1.2 o superior. No usar
`rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED=0` ni fijar un
certificado de servidor o intermedio como raíz. Las CA de confianza deben poder
acompañar las rotaciones de Azure.

El pool actual recibe `connectionString`; en node-postgres los parámetros
`sslmode` o `sslrootcert` de esa URL pueden reemplazar un objeto `ssl` definido
por separado. Preparar una configuración coherente y comprobarla con la versión
instalada antes de habilitar runtime. Véanse [TLS de Azure PostgreSQL](https://learn.microsoft.com/en-us/azure/postgresql/security/security-tls)
y [SSL de node-postgres](https://node-postgres.com/features/ssl). La preparación
de secretos no constituye una prueba de TLS desde la imagen de la aplicación.

## Secretos e identidades

La identidad federada de GitHub tiene **Reader** en la Container App y
el entorno; ambos scopes se verificaron al cierre. No recibe acceso al
contenido de Key Vault ni a claves de Storage.
`id-daniela-runtime` tiene cinco asignaciones verificadas de **Key Vault Secrets
User**, una por cada secreto siguiente, sin asignación sobre todo el vault:

| Variable futura de la API | Nombre del secreto ACA | Nombre del secreto Key Vault |
| --- | --- | --- |
| `APP_DATABASE_URL` | `app-db-url` | `app-database-url` |
| `PG_BOSS_DATABASE_URL` | `boss-db-url` | `broker-database-url` |
| `JWT_SECRET` | `jwt-secret` | `jwt-secret` |
| `SESSION_SECRET` | `session-secret` | `session-secret` |
| `APP_KEK` | `app-kek` | `app-kek` |

Las credenciales de administrador, migrador y plataforma quedan fuera de estas
cinco asignaciones. Solo el operador puede administrarlas durante la preparación.
Las asignaciones por secreto permiten mantener esta separación aunque se use el
mismo vault. No guardar valores, connection strings, claves de cuenta ni tokens
en Git, artifacts de Actions o este documento.

Los secretos operativos de Key Vault son `postgres-admin-password`,
`migration-database-url`, `platform-database-url` y `platform-jwt-secret`.
No tienen referencias en el entorno de la API ni asignaciones de lectura para
`id-daniela-runtime` durante esta fase. El procedimiento guardó las cuatro URLs
de conexión en Key Vault antes de ejecutar SQL. Se verificaron nueve nombres de
secretos habilitados, sin imprimir valores ni guardarlos en el repositorio.

Los cinco secretos de Container Apps tienen referencias Key Vault **con versión**
e identidad `id-daniela-runtime`, ambas verificadas. Una URI sin versión puede actualizarse y reiniciar
revisiones activas cuando el secreto rote; la URI versionada conserva el control
operativo. Agregar secretos a `configuration.secrets` o asignar una identidad no
crea una revisión. Agregar las variables del contenedor sí modifica su template,
por lo que queda pendiente del futuro despliegue.

`APP_KEK` debe generarse con 32 bytes aleatorios representados por 64 caracteres
hexadecimales, compatibles con los cifradores actuales. Preservar esa clave: una
rotación sin recifrado puede dejar ilegibles documentos y secretos institucionales.

Para verificar nombres y referencias sin recuperar valores:

```powershell
az keyvault secret list --vault-name kv-daniela-c7e5db16 --query "[].{name:name,id:id,enabled:attributes.enabled}" -o json
az containerapp show -g rg-daniela-free -n daniela-pilot --query "properties.configuration.secrets[].{name:name,keyVaultUrl:keyVaultUrl,identity:identity}" -o json
```

No usar operaciones `listSecrets`, `az keyvault secret show` ni dumps de variables
para esta comprobación.

## Registro del almacenamiento sin desplegar

[register-storage.json](../ops/azure/register-storage.json) contiene únicamente un
recurso hijo `Microsoft.App/managedEnvironments/storages@2025-01-01`. Usa la cuenta
y el share existentes en el mismo grupo. La función ARM `listKeys` resuelve la
clave en Azure; el archivo no contiene valores secretos ni los exporta en outputs.

El registro ya terminó en `Succeeded` y se comprobó por lectura del entorno.
El comando reproducible desde la raíz del repositorio es:

```powershell
az deployment group create --resource-group rg-daniela-free --name register-daniela-storage --mode Incremental --template-file ops/azure/register-storage.json --only-show-errors --output none
```

Usar siempre **Incremental**. El template no incluye la Container App, no modifica
su template y no monta el share. El operador necesita permiso de escritura del
recurso hijo y de `Microsoft.Storage/storageAccounts/listKeys/action`. Estos
permisos no se asignan a la identidad de GitHub para validar la configuración.

La cuenta tiene verificados transferencia segura, TLS mínimo 1.2 para REST,
acceso anónimo a blobs deshabilitado y cifrado del servicio Files habilitado.
SMB usa autenticación por clave de cuenta en esta
configuración. Verificar las reglas de red antes del montaje futuro; registrar
el recurso no acredita conectividad ni permisos del usuario no privilegiado del
contenedor sobre el sistema de archivos.

[runtime-preparation.example.json](../ops/azure/runtime-preparation.example.json)
es solo un mapa de referencias: **no es una plantilla desplegable**. Define como
objetivo el volumen AzureFile `daniela-documents`, montado en
`/mnt/daniela-documents`, y `BLOB_STORAGE_PATH` con esa misma ruta. API y worker
necesitan el almacenamiento compartido. El adaptador actual usa rutas de disco;
una URL de Azure Blob Storage no sustituye ese montaje.

## Costos y parada de PostgreSQL

Estimaciones orientativas en USD antes de beneficios, créditos, impuestos,
backups por encima de la franquicia y transferencia de datos. Usan 730 horas por
mes como referencia y deben contrastarse con la oferta y región de la cuenta:

| Concepto | Referencia de costo |
| --- | --- |
| PostgreSQL B1ms encendido todo el mes | Cómputo `0.01921 × 730 ≈ USD 14.02` + disco `32 × 0.13 = USD 4.16`: **USD 18.18/mes** en total |
| PostgreSQL detenido | No factura cómputo; el disco de 32 GiB mantiene aproximadamente **USD 4.16/mes**, más los cargos aplicables de backup |
| Azure Files Standard_LRS TransactionOptimized | Aproximadamente **USD 0.30/mes si se usan los 5 GiB**, más operaciones y transferencia; la cuota no reserva 5 GiB facturables de uso |
| Secretos de Key Vault Standard | Aproximadamente **USD 0.03 por cada 10 000 operaciones** |

PostgreSQL Flexible Server puede permanecer detenido hasta **7 días**; Azure lo
inicia automáticamente después, según la [documentación de parada del servidor](https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/how-to-stop-server).
Detenerlo no es un control permanente de gasto
ni elimina el costo del almacenamiento. Este documento no configura una parada
recurrente ni un monitor. Se verificó `Stopped` el 7 de diciembre de 2026 por la
tarde en Bogotá; revisar el reinicio automático aproximadamente el **14 de
diciembre de 2026**, sin asumir una hora exacta.

El límite de gasto de Free Trial se verificó en **On** y existe un presupuesto de
**USD 200**. Su lectura de gasto actual mostró cero al cierre, pero la información
de consumo tiene retraso y no demuestra ausencia de cargos. Los presupuestos
solo notifican y no detienen recursos. El crédito promocional no se renueva
mensualmente; su **saldo exacto sigue sin confirmar**. Estas comprobaciones no
garantizan que un recurso esté cubierto por un beneficio de la cuenta.

## Pendientes antes de activar el runtime

La preparación de infraestructura está verificada; todavía se requiere:

1. Revisar y aplicar las 133 migraciones mediante un procedimiento operativo
   separado, y validar después los permisos sobre tablas y las guardas SQL del runtime.
2. Diseñar y validar acceso de red desde la aplicación a PostgreSQL y Files,
   incluyendo TLS desde la imagen final. La regla temporal del operador ya no existe.
3. Aplicar las variables y el montaje `/mnt/daniela-documents` en una futura
   revisión autorizada, y comprobar permisos de escritura del usuario del contenedor.
4. Completar autenticación, tenant, cuentas, worker, plano de control, backups y
   pruebas funcionales. La base vacía y el registro de almacenamiento no cubren estos pasos.
5. Revisar costos y el reinicio automático de PostgreSQL. Mantener
   `AZURE_DEPLOYMENT_ENABLED=false` y `AZURE_RUNTIME_READY=false` hasta completar
   la preparación operativa y habilitar expresamente un despliegue.

Referencias oficiales: [secretos de Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/manage-secrets),
[identidades administradas](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity),
[RBAC de Key Vault](https://learn.microsoft.com/en-us/azure/key-vault/general/rbac-guide),
[registro ARM de almacenamiento](https://learn.microsoft.com/en-us/azure/templates/microsoft.app/2025-01-01/managedenvironments/storages),
[montajes de Azure Files](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts),
[precios de PostgreSQL](https://azure.microsoft.com/en-us/pricing/details/postgresql/flexible-server/),
[facturación de Azure Files](https://learn.microsoft.com/en-us/azure/storage/files/understanding-billing),
[precios de Key Vault](https://azure.microsoft.com/en-us/pricing/details/key-vault/).
