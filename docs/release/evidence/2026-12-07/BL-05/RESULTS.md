# BL-05 · Instalación limpia y compilación

**Estado:** PASS
**Fecha:** 2026-12-07
**Alcance:** instalar desde lockfiles y compilar los commits locales candidatos B/F; comprobar servicio estático R. Solo se generaron artefactos dentro de checkouts temporales. Sin llamadas LIVE, correo real, escrituras a bases de datos ni publicaciones remotas.

## Fuentes verificadas

| Componente | Commit validado | Árbol Git | Lockfile SHA-256 |
|---|---|---|---|
| Backend Daniela (B) | `57bde6b12b0cf355a2536c182f861483d249e861` | `3a0eb7e886b44e472e1c0a6a953efeba4312917f` | `5aadd2a612ab97c6428586056ef9ecabd1eecc4c0360fd482d2e5c6cf444816a` |
| Frontend Daniela (F) | `7c711b745a186520d7e35249d81a8f6bbe027b76` | `345c3201a33db283650de8e6fbb7b1eef10a10b5` | `dd35b6d528c4ab1a179365b758db42f8c3a164af25738a25a1ebd303d517aef4` |
| Landing Ruwa (R) | `5f523e72467892f5bbe82eafcbb5e6b584c2e071` | `b4dc78e9878cd12c16e4b6a5176800579dc546b4` | `b39eeeb2f670b7a57002838688c8ec640f6fa83607c498eb12f47f18137c3d3d1` |
| Submódulo B/mockup | `7c711b745a186520d7e35249d81a8f6bbe027b76` | coincide con F | — |

Todos los checkouts empezaron limpios y terminaron sin cambios versionados. El submódulo se inicializó desde el checkout local F y se fijó al gitlink exacto de B.

## Entorno e instalaciones

- Windows `10.0.26300.0`; Node `v22.23.5` descargado desde `nodejs.org`, SHA-256 del archivo oficial: `4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3`.
- npm `10.9.9` incluido con esa distribución. Se usó Node 22, según `.nvmrc`, en lugar del Node 25 global.
- Backend: `npm ci --no-audit --no-fund` en B, exit 0; 429 paquetes instalados.
- Frontend: `npm ci --no-audit --no-fund` en F, exit 0; lockfile satisfecho.
- Landing: no requiere dependencias ni build según README; validada con `npm start`.
- Credenciales de proveedores IA, correo y conexiones DB vaciadas durante instalación/build. Chromium se difiere a BL-07; PostgreSQL 18.3 quedó validado en BL-04.

## Compilaciones

1. `node scripts/exec/run.cjs build --force` en B: **PASS**, los seis paquetes (`contracts`, `domain`, `agents`, `ai-gateway`, `integrations`, `api`). Tiempos: 17.0, 7.1, 6.0, 3.7, 3.0 y 37.2 s.
2. `npm run build:web` en B: **PASS**, 48 recursos minificados, 13 copiados y 6 excluidos; 61 archivos emitidos.
3. `npm run build` en F: **PASS**, 60 archivos estáticos.
4. B produjo 1,457 archivos de build (13,583,306 bytes), manifiesto de árbol SHA-256 `08863ccaf0921bc77a7f39a49da92faacf572997e2072ded77bcc1ee344f619b`.
5. F produjo 60 archivos (5,243,856 bytes), manifiesto de árbol SHA-256 `9a7517a455176a5c48ef4fb202dbc083f331ed51c8a34fcd402f380078e2ce54`.
6. Git confirmó ignorados `dist/` de B/F y `scripts/exec/.build-cache.json`; no hay diffs de fuente.

Los logs acotados están junto a este recibo: `backend-build.log`, `backend-web-build.log`, `frontend-build.log`.

## Landing estática

Se ejecutó `npm start` en R con Node 22 y puerto loopback temporal 41734. Las 14 referencias locales descubiertas en HTML/CSS respondieron 200. Se verificó además: `/` y `/productos/daniela.html` → 200; traversal `/%2e%2e/README.md` → 403; `/.git/config` → 403; URL malformada `/%ZZ` → 400; método POST → 405. El servidor fue detenido al terminar.

## Incidencia de ejecución y disposición

El primer intento de `npm ci` se lanzó por error desde la raíz de AgenteTT, no desde el checkout candidato. El intento no cuenta como prueba de B y el build en B que siguió falló porque allí aún no había dependencias (`typescript` ausente). La causa fue el directorio de trabajo incorrecto, no el lockfile. Se corrigió explícitamente el CWD, se comprobó antes/después `git status` limpio y se repitió `npm ci` dentro de B; los builds posteriores pasaron.

Ese primer `npm ci` reconstruyó el `node_modules` ignorado de AgenteTT conforme a su `package-lock.json`; el repositorio A no tiene cambios versionados (`git status` limpio). No se guardó copia previa de ese directorio. La descarga usó únicamente npm público; no hubo uso de credenciales, IA, correo ni DB. Los checkouts y artefactos candidatos permanecieron bajo `%TEMP%`.

## Resultado y siguiente lote

BL-05 cierra con PASS. La instalación y compilación son reproducibles con los commits listados; no se cambió código fuente ni lockfile. No valida suite focal/integración, Playwright ni recuperación. **Siguiente lote: BL-06.**
