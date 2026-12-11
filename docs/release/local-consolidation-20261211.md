# Consolidación de los repositorios locales — 2026-12-11

## Alcance y evidencias previas

Punto de partida: backend `612df5efb3e597c19e4ad70b7d8760cb3bf72854`,
frontend `b30dc847d0f62deaccab19e0a01113e22f99f0fa`, Ruwa
`57216265d66461c08249cb070c517fb522abd38b`.

Se integra la rama histórica `codex/azure-installation-evidence` (`c043fdb`):
recibo del primer despliegue, adaptación ya utilizada de migraciones PostgreSQL
administradas y permisos de plataforma. La integración no ejecuta SQL ni cambia Azure.
Las instrucciones de operación apuntan al [checkout único](../runbooks/LOCAL-WORKSPACE.md).

## Revisión de las copias

- Se inventariaron 30 directorios de código, incluidos submódulos y copias temporales,
  en OneDrive, Documents, Downloads, source, worktrees de Codex y TEMP.
- Los 54 archivos de código pendientes en el checkout backend antiguo coinciden con
  `main` (35) o con versiones publicadas y posteriormente sustituidas (19).
- El cambio de sesión del frontend antiguo es el publicado en `ba89ff3`.
- Se conservan los informes históricos R2/R3, la historia Git, cambios exploratorios
  de AgenteTT, configuración local, archivos y evidencias operativas en respaldos
  verificados antes de retirar las copias. No se restauran parches anteriores sobre
  implementaciones posteriores que ya superaron la regresión completa.
- Los repositorios de otros proyectos y las bases PostgreSQL locales quedan fuera
  de la depuración de copias de código.

## Selección de validación previa al cierre

**FOCAL:** dos pruebas del adaptador de migración administrada, once del helper de
release y diez del publicador runtime: PASS, sin acceso a Azure o PostgreSQL real.

**REUSE:** [CI 48803400167](https://github.com/lmcorredor0221/DanielaBackend/actions/runs/48803400167)
aprobó 275 archivos API/dominio y 261 casos E2E. `apps`, `packages`, `db`, `mockup`
y `Dockerfile` conservan el mismo contenido en esta consolidación. El check requerido
de la nueva PR verifica adicionalmente el árbol integrado antes del merge.

**LOCAL:** verificar dependencias bloqueadas, compilación y assets desde la ruta
definitiva; comprobar la configuración local sin exponer credenciales. Comprobar
que cada repositorio conserva un solo checkout, limpio y sincronizado con GitHub.

Los recibos por copia, hashes de los respaldos y resultados de las operaciones
locales se conservan en `C:/Users/Messi/DanielaArchive/consolidation-20261211`.

## Incidente de sincronización de la prueba de catálogo

El primer check, CI `48811283207`, aprobó servidor y 260 de 261 casos de navegador.
La traza de AP-11-01 mostró que `fill` actuó durante el reemplazo del formulario
por las respuestas iniciales del catálogo: el encabezado visible no indicaba que
esa carga hubiera terminado. La prueba ahora espera `aria-busy=false` y el corte
analítico visible, y verifica el valor escrito antes de aplicar los filtros.
Conserva las aserciones de URL, búsqueda, navegación y retorno, sin modificar el
frontend ni agregar reintentos. La validación focal de `platform-console.spec.js`
aprobó sus 17 casos sobre PostgreSQL temporal desde la carpeta definitiva.
