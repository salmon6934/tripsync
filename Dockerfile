FROM node:22-alpine AS builder

WORKDIR /app

# Copy root package files for workspace resolution
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/server/package.json ./apps/server/

# Install all dependencies (workspaces resolve locally)
RUN npm ci

# Copy source code
COPY packages/shared/ ./packages/shared/
COPY apps/server/ ./apps/server/
COPY tsconfig.json ./

# Build shared package, then server
RUN npm run build --workspace=packages/shared
RUN npm run build --workspace=apps/server

# Production stage
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/server/package.json ./apps/server/

RUN npm ci --omit=dev

COPY --chown=node:node --from=builder /app/packages/shared/dist/ ./packages/shared/dist/
COPY --chown=node:node --from=builder /app/apps/server/dist/ ./apps/server/dist/
COPY --chown=node:node --from=builder /app/apps/server/drizzle/ ./apps/server/drizzle/
COPY --chown=node:node apps/server/drizzle.config.ts ./apps/server/drizzle.config.ts
COPY --chown=node:node packages/shared/package.json ./packages/shared/

USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/server/dist/index.js"]
