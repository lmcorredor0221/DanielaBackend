---
name: ruwa-azure-release
description: Preparar, desplegar, verificar o revertir versiones individuales de DanielaBackend, danielaFrontEnd y RuwaLanding en Azure, conservando los SHAs y componentes no modificados. Usar para releases de Ruwa/Daniela y sus evolutivos.
---

# Despliegues de Ruwa y Daniela

## Contrato de entrada

Resolver de la solicitud y del último recibo: operación (`plan`, `prepare`, `deploy`, `verify`, `rollback`), repositorio, componente, ambiente, SHA completo candidato y release anterior. Si el ambiente o el alcance con efectos externos es ambiguo, preparar el diff y detener solo la operación dependiente. Una solicitud de plan no autoriza publicación, DNS, SQL ni correo. Una autorización de despliegue vigente no se vuelve a pedir. Registrar su alcance y procedencia en el recibo; los booleanos de un manifiesto no sustituyen esa autorización.

Repositorios admitidos: `lmcorredor0221/DanielaBackend`, `lmcorredor0221/danielaFrontEnd`, `lmcorredor0221/RuwaLanding`. Descubrir checkouts por remoto y seguir su AGENTS.md; no asumir que la carpeta AgenteTT es el origen canónico. Producción usa `https://daniela.ruwastudio.co` y `https://www.ruwastudio.co`. Otro ambiente necesita un mapa de recursos propio; nunca inferirlo del nombre de rama.

## Lectura mínima

1. Leer el manifiesto del último release aceptado y el mapa del ambiente. Para elegir componentes leer [components.md](references/components.md). Abrir únicamente archivos modificados y contratos relacionados.
2. Leer [release-procedure.md](references/release-procedure.md) al ejecutar preparación, publicación o rollback. Contiene los límites de los workflows existentes y la interfaz objetivo; no asumir que esa interfaz ya está implementada.
3. Usar [release.example.json](assets/release.example.json) como estructura de recibo. `null` significa información pendiente, no valor por defecto aprobado.
4. El primer despliegue depende de `docs/release/azure-first-deployment/PLAN.md` y `tasks.jsonl` en DanielaBackend, creados en la rama `codex/azure-release-operations`. Si todavía no están en la rama corriente, consultar esa rama/worktree y no regenerar el plan. El expediente de baseline y el de Azure son líneas de trabajo distintas: integrar sus commits revisados sin sustituir el producto por una rama de configuración antigua.

## Procedimiento

1. **Identificar y comparar.** Resolver SHAs de Git y verificar que existen en el remoto canónico y son alcanzables desde una referencia aprobada. Conservar el frontend del último release al cambiar solo backend; conservar backend al cambiar solo frontend. Ruwa tiene ciclo independiente. Nunca elegir `main` o `latest` implícitamente.
2. **Preflight local barato.** Ejecutar el helper desde la carpeta de esta skill, o usar su ruta absoluta:

   ```text
   python scripts/release_guard.py inspect --repo <checkout> --component <backend|frontend|ruwa> --candidate <sha40> --previous <sha40>
   ```

   Omitir `--previous` solo para el primer release. No hace fetch ni consulta Azure ni ejecuta código del repositorio. El resultado identifica cambios, riesgos y bloqueos locales; no acredita permisos remotos, baseline ni runtime. Un cambio desconocido requiere clasificar su impacto, nunca se descarta por un filtro optimista.
3. **Dependencias y permisos.** Verificar ambiente, suscripción, recursos exactos, baseline certificada, workflow aprobado y sus entradas reales. Verificar contrato frontend/API, esquema SQL, payloads de colas y configuración del runtime anterior. No habilitar `AZURE_RUNTIME_READY` para eludir una guarda. Si la baseline sigue parcial, completar solo sus pendientes existentes; no repetir toda la historia.
4. **Preparar una vez.** Compilar en runner limpio desde lockfiles y SHAs exactos, probar el artefacto que se va a promover, y publicarlo por digest/hash. Reusar un artefacto ya probado con entradas idénticas. Registrar Docker base digest y toolchain; `node:22-alpine` móvil no es reproducibilidad suficiente. Separar migraciones del arranque y del build.
5. **Seleccionar unidades.** El cambio frontend requiere otra imagen de la API integrada: es selección independiente de versión, no independencia física actual. No cambiar workers ni plataforma por un cambio solo frontend. Un cambio backend se propaga únicamente a unidades afectadas por su grafo de imports/configuración; si no se puede demostrar el alcance, ampliar conservadoramente las unidades de Daniela y explicarlo. No publicar Ruwa por cambios Daniela.
6. **Publicar y comprobar.** Aplicar solo las unidades autorizadas con lock por ambiente/aplicación. Promover la misma imagen probada; no reconstruir en el job deploy. Seguir el run ID concreto hasta estado terminal. En timeout consultar estado antes de reintentar; no lanzar otro despliegue a ciegas. Distinguir `ARTIFACT_READY`, `DEPLOYED_UNVERIFIED`, `VERIFIED` y `ROLLED_BACK`.
7. **Recuperar.** Guardar revisión/digest/configuración anteriores antes de mutar. Rollback de API por tráfico/revisión compatible; workers por drenaje y sustitución controlada. Una reversión de imagen no revierte DB, secretos ni archivos. Si el esquema o payload es incompatible, detener promoción y usar el plan de recuperación de datos aprobado.
8. **Evidencia.** Emitir recibo sin secretos: SHAs B/F/R, gitlink efectivo, unidades actualizadas y retenidas, hashes de configuración/migraciones, referencias versionadas de secretos, digest/artefacto, run IDs, revisiones/tráfico antes/después, pruebas con resultado/fecha/versión, incidencias y rollback. Guardar un resumen versionable; logs privados separados y con retención. No marcar `VERIFIED` con jobs omitidos o checks fallidos.

## Invariantes específicas

- Mantener dominio público, API y frontend bajo el mismo origen; jamás introducir otro origen para desplegar frontend solo.
- Correo corporativo permanece en Dynadot; MX/SPF/DKIM/DMARC y servidores DNS se conservan. Un release ordinario no toca DNS. No cambiar proveedor ni activar mail de Daniela como efecto del release.
- Conservar `APP_KEK` y versiones de secretos; regenerarla puede hacer ilegibles datos cifrados. Identidades institucional, plataforma, migrador y CI tienen permisos distintos.
- Producción exige `NODE_ENV=production`, `AI_MODE=live`, `ENABLE_DEMO_ENDPOINTS=false`; el código rechaza IA simulada en producción. `live` no autoriza llamadas pagadas: habilitación, límites y pruebas de proveedor tienen alcance explícito.
- El proxy de plataforma observado solo admite loopback. No apuntarlo a otra ACA sin el cambio de transporte previsto en el plan; no quitar la consola ni compartir credenciales globales para hacer arrancar la API.
- No ejecutar suites de prueba contra la DB real. Reusar harness desechable aprobado y versión PostgreSQL compatible; evidencia PG18 local no demuestra compatibilidad con PG16 Azure.

## Economía de ejecución

- Leer el índice y recibo más reciente, no miles de logs históricos; mostrar resúmenes y abrir detalles solo ante fallo.
- Calcular la clave de reutilización con árbol de producto, lockfiles, toolchain, frontend, migraciones, config y checks. Reusar evidencia solo si coinciden esas entradas o se justifica explícitamente el delta.
- Cambios exclusivamente documentales no publican; cambios de CI/IaC requieren revisión propia. Cache npm/BuildKit por lockfile y base digest; no cachear secretos, DB, `.env` ni datos de usuarios.
- Primera baseline: cerrar sus gates existentes. Evolutivos: pruebas focales por impacto más smoke del destino; ampliar auth/RLS/DB/colas cuando el cambio lo alcance. No contar una enumeración de tests como ejecución.
- Máximo dos reintentos espaciados para lecturas/transitorios conocidos. Autorización, checksum, permisos, esquema o pruebas fallidas detienen el paso. No crear servicios de pago alternativos para superar cuota.

## Invocaciones

- «Usa $ruwa-azure-release para preparar RuwaLanding SHA … en prod, sin publicar».
- «Usa $ruwa-azure-release para desplegar danielaFrontEnd SHA …, conservando el backend del release …».
- «Usa $ruwa-azure-release para revertir la API al release …; comprobar compatibilidad SQL antes de promover».
