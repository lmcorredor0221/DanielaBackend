# ==============================================================================
# Dockerfile Multi-Stage Reproducible para Plataforma Pedagógica Daniela (O60)
# ==============================================================================

# Stage 1: Build y compilación limpia en Node 22 Alpine
FROM node:22-alpine AS builder

WORKDIR /app

# Instalar dependencias del sistema requeridas para compilación nativa si aplica
RUN apk add --no-cache python3 make g++

# Copiar configuración de dependencias de monorepo
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/domain/package.json ./packages/domain/
COPY packages/agents/package.json ./packages/agents/
COPY packages/ai-gateway/package.json ./packages/ai-gateway/
COPY packages/integrations/package.json ./packages/integrations/

# Instalación estricta y reproducible sin modificar package-lock.json
RUN npm ci

# Copiar código fuente
COPY tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
COPY scripts ./scripts
COPY db/migrations ./db/migrations
COPY mockup ./mockup

# Compilación TypeScript en orden estricto de dependencias monorepo y empaquetado frontend
RUN node scripts/exec/run.cjs build --force
RUN node scripts/build-web.cjs

# Pruning de devDependencies para generar runtime mínimo
RUN npm prune --omit=dev

# Stage 2: Runtime de Producción Ligero y Seguro
FROM node:22-alpine AS runner

WORKDIR /app

# Establecer entorno de producción y usuario sin privilegios
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

# Crear grupo y usuario seguro
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Copiar dependencias de producción y artefactos compilados desde el builder
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/mockup ./mockup
COPY --from=builder /app/scripts/migrate-db.cjs ./scripts/migrate-db.cjs
COPY --from=builder /app/scripts/provision-runtime.cjs ./scripts/provision-runtime.cjs
COPY --from=builder /app/scripts/bootstrap-platform-admin.cjs ./scripts/bootstrap-platform-admin.cjs
COPY --from=builder /app/db/migrations ./db/migrations

# Crear directorio para almacenamiento de blobs y asignar permisos
RUN mkdir -p /app/storage/blobs && chown -R appuser:appgroup /app

USER appuser

EXPOSE 3000

# Verificación de salud nativa (Healthcheck HTTP en /readyz)
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/readyz || exit 1

# Por defecto arranca el servidor HTTP API. El worker se ejecuta sobrecargando el comando:
# ["node", "apps/api/dist/jobs/worker-main.js"]
CMD ["node", "apps/api/dist/server.js"]
