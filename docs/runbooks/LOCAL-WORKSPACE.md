# Entorno local único de Daniela y Ruwa

Decisión del usuario, 11 de diciembre de 2026: una sola copia de trabajo por
repositorio. Las ramas e historia de Git se conservan; no equivalen a copias
adicionales del código en disco.

## Ubicaciones definitivas

Raíz: `C:/Users/Messi/OneDrive/Documentos/ChatGPT/DanielaRepos`.

| Repositorio GitHub | Checkout local relativo a la raíz |
| --- | --- |
| lmcorredor0221/DanielaBackend | `DanielaBackend` |
| lmcorredor0221/danielaFrontEnd | `DanielaBackend/mockup` |
| lmcorredor0221/RuwaLanding | `RuwaLanding` |

`mockup` es el repositorio frontend real, registrado como submódulo del backend.
No es una copia de respaldo ni una carpeta de código propiedad del backend.
Ejecutar sus comandos Git desde `mockup` o con `git -C mockup`.
No mantener otro checkout hermano llamado `danielaFrontEnd`.

## Evolutivos y despliegues

1. Verificar `git remote -v`, `git status` y la rama de la carpeta correspondiente.
2. Crear la rama `codex/<cambio>` en ese mismo checkout, preservando cambios previos.
3. Validar el delta, publicar e integrar según los checks del repositorio.
4. Volver a `main`, actualizar mediante fast-forward y comprobar igualdad con GitHub.
5. Si cambia el frontend, publicar su commit primero y actualizar después el gitlink
   `mockup` del backend al SHA aprobado. No guardar sus archivos como código backend.
6. Desplegar únicamente desde commits elegidos de Git, usando los workflows existentes.
   Esta consolidación no autoriza ni ejecuta un despliegue nuevo.

No crear nuevos worktrees o clones para tareas rutinarias. Los checkouts aislados
de CI no son ambientes locales de desarrollo y se eliminan con su runner.

## Dependencias y datos locales

En backend: `npm ci`, `npm run build` y `npm run build:web`.
La configuración local `.env` y los archivos de `storage/` están ignorados por Git;
se conservan al consolidar y nunca se publican. PostgreSQL, los modelos de embeddings
y sus entornos bajo AppData conservan su ubicación y sus datos.

El inicio local existente es `npm run demo:local`. Su configuración debe apuntar a
la base local y mantiene separadas las credenciales de Azure. Las validaciones
automatizadas usan PostgreSQL temporal y proveedores simulados, sin envío de correo.

## Recuperación e historia

Respaldo de la consolidación:
`C:/Users/Messi/DanielaArchive/consolidation-20261211`.
Contiene inventario, comparación con Git, ZIP con código/historia/cambios y archivos
locales, manifiestos de integridad y recibos de retirada. Son archivos de recuperación,
no checkouts desde los que desarrollar o desplegar. Se excluyen solo dependencias
regenerables (`node_modules`, entornos Python y cachés Python).

Los informes antiguos en AgenteTT quedan como archivo documental, sin repositorio
Git ni código ejecutable del producto. Los experimentos no aprobados se conservan
en el respaldo; no se reintroducen sobre una baseline posterior ya validada.

El tag `baseline-2026.12.08` permanece inmutable. La versión de trabajo vigente
se identifica mediante los SHAs actuales de `main`, no mediante nombres de carpetas
de recuperación o una copia antigua de un informe.
