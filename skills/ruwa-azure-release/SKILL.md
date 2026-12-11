---
name: ruwa-azure-release
description: Desplegar desde Git una versión de DanielaBackend, danielaFrontEnd o RuwaLanding en Azure, reutilizando los recursos y workflows existentes y conservando las versiones no modificadas.
---

# Despliegues desde Git

La fuente de verdad es el commit elegido del repositorio. El trabajo consiste en llevar ese código a Azure con su configuración existente. No convertir un release en cierre general de baseline, migración de arquitectura o reimplementación funcional.

## Entrada y lectura mínima

Resolver repositorio, ambiente y versión desde la solicitud. Si el usuario pide la última versión de una rama, resolverla una vez a SHA completo y conservar ese SHA durante la ejecución. Si no especifica versión, usar el último commit de la rama de entrega configurada en el repositorio y comunicar el SHA seleccionado antes de publicar. Un pedido de documentación no autoriza un deploy; conservar autorizaciones de ejecución ya dadas sin pedirlas nuevamente.

Repositorios: lmcorredor0221/DanielaBackend, lmcorredor0221/danielaFrontEnd y lmcorredor0221/RuwaLanding. Identificarlos por remoto. Trabajar desde checkout limpio de ese SHA; los cambios locales sin commit no forman parte de la entrega.

Primer despliegue acordado: baseline-2026.12.08. Backend 487e2de92cc2cf09ff8717e5dd5c1eb1f7561718; frontend ca6769190f5d19d6a6d3ce300ad914944b589bce; Ruwa 4c82dc3ad378a64ee9e7cd86ed5238b709c62100. Resolver etiqueta anotada a commit. Esos SHAs son históricos; solicitudes posteriores de otra versión prevalecen.

Desde la consolidación local del 11 de diciembre de 2026, utilizar únicamente `C:/Users/Messi/OneDrive/Documentos/ChatGPT/DanielaRepos/DanielaBackend`, su submódulo `mockup` como checkout independiente de danielaFrontEnd, y `C:/Users/Messi/OneDrive/Documentos/ChatGPT/DanielaRepos/RuwaLanding`. No crear worktrees o clones adicionales para operaciones rutinarias. Las copias recovery-20261207, gauss-integration, azure-* y AgenteTT dejaron de ser fuentes de producto. Consultar `docs/runbooks/LOCAL-WORKSPACE.md` en el backend; comprobar remoto, rama, limpieza y SHA antes de publicar.

Leer el workflow del SHA elegido, configuración de Azure versionada y último recibo de despliegue si existe. Consultar [components.md](references/components.md) para el componente seleccionado y [release-procedure.md](references/release-procedure.md) para ejecutar. La baseline quedó cerrada: 262 archivos API/dominio y 254 E2E PASS, 22 lotes completos. Reutilizar BASELINE-CURRENT.json y CLOSURE.md del tag; no reabrir pendientes históricos ni repetir suites aprobadas por defecto. El cierre no constituye despliegue ni autorización para LIVE/correo.

## Flujo de trabajo

1. **Fijar versión.** Registrar SHA del repositorio y frontend efectivo. Para backend usar el gitlink mockup; si es un evolutivo y ese gitlink difiere del frontend desplegado, detectar el cambio y conservar el frontend vigente salvo que se solicite actualizar ambos. Para frontend conservar backend desplegado; en el primer despliegue usar el par seleccionado explícitamente.
2. **Comparar.** Si SHA/configuración coinciden con lo desplegado, terminar sin publicar. Si solo cambia documentación, no desplegar. El helper local es opcional: `python <skill>/scripts/release_guard.py inspect --repo <checkout> --component <backend|frontend|ruwa> --candidate <sha40> --previous <sha40>`. No consulta Azure ni acredita un deploy.
3. **Preparar.** Usar scripts, Dockerfile, lockfiles y workflows de Git. Compilar solo lo afectado y ejecutar validaciones pertinentes disponibles. Reusar evidencia válida; no volver a probar todo por defecto. Un fallo relevante, dependencia ausente o incompatibilidad demostrada bloquea ese componente, no los demás.
4. **Configurar lo que falte.** Reusar servicios Azure y referencias de secretos existentes. Corregir solo diferencias necesarias para ejecutar el código: permisos, conexión DB, variables, montaje persistente y procesos definidos en Git. No crear una VNet, ACR, nueva región o servicio adicional sin necesidad comprobada.
5. **Desplegar.** Usar el workflow existente; si no puede publicar el runtime solicitado, preparar un cambio mínimo y concreto en ese workflow. No eludir sus guardas. Verificar que se publica el SHA seleccionado y el artefacto probado. Serializar mutaciones Daniela en el publicador backend; Ruwa es independiente.
6. **Verificar.** Esperar el run ID concreto, revisar estado de Azure y smoke del componente. API: readiness/login/operación representativa; frontend: carga y llamadas a API; landing: páginas/assets/HTTPS. Workers/archivos se comprueban si el cambio o el primer despliegue los afecta.
7. **Registrar o revertir.** Guardar SHAs, digest/hash, run ID, destino y resultado. Conservar revisión/artefacto previo antes del cambio. Revertir código/configuración compatible ante fallo; las migraciones de DB necesitan su propia recuperación y nunca se deshacen a ciegas.

## Límites específicos

- El frontend está dentro de la imagen backend: un cambio solo frontend requiere empaquetar otra imagen de la API con el mismo backend. No actualizar workers u otras unidades sin necesidad, aunque compartan repositorio. No prometer aislamiento físico que Git no implementa.
- Mantener daniela.ruwastudio.co como origen único frontend/API y www.ruwastudio.co para Ruwa. DNS se configura una vez, no en cada release.
- Conservar Dynadot y correo corporativo; no cambiar proveedor SMTP ni activar envío como efecto de desplegar.
- No imprimir secretos ni regenerar APP_KEK. Usar referencias existentes y permisos distintos para runtime/migrador/plataforma.
- No retirar consola, workers u otras funciones para hacer arrancar la imagen. Ejecutar los procesos que define Git; si falta su configuración Azure, registrar y resolver ese faltante específico.
- El código observado exige production/live/sin demo en producción. Eso no autoriza consumo IA ni pruebas con correo real. No ejecutar suites contra la DB real.
- Consultar primero el estado antes de repetir una operación con timeout. Reintentar solo transitorios conocidos; fallo de permisos, esquema o checksum requiere diagnóstico.

El primer despliegue ya se ejecutó. Consultar docs/release/azure-first-deployment/deployment-receipt.json y DEPLOYED-2026-12-08.md de la rama codex/azure-installation-evidence (o main cuando esté integrado), junto al estado/tag actual de Azure. No volver a instalar ni importar los datos de Universidad Andina. El PLAN.md conserva el plan histórico.

El [recibo de ejemplo](assets/release.example.json) es apoyo, no un sistema nuevo obligatorio. Su campo histórico baselineEvidence guarda la referencia al commit y evidencia disponible, no exige una certificación adicional.

Ejemplo: «Usa $ruwa-azure-release para desplegar la última versión de RuwaLanding». Resolver el SHA, preparar, publicar si está autorizado, comprobar y registrar.
