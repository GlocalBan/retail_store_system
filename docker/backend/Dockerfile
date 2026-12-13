FROM node:24-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
RUN install -d -o node -g node /app/data

HEALTHCHECK --interval=5s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health', {signal: AbortSignal.timeout(3000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

FROM runtime AS supplier-gateway

ENV PORT=4174 SUPPLIER_DB_PATH=/app/data/supplier-gateway.db
COPY --chown=node:node src/server/b2b/ ./src/server/b2b/
COPY --from=dependencies /app/node_modules ./node_modules
COPY --chown=node:node src/server/dal/ ./src/server/dal/
COPY --chown=node:node migrations/pg/gateway/ ./migrations/pg/gateway/
COPY --chown=node:node src/server/bll/errors.js ./src/server/bll/
COPY --chown=node:node services/supplier-gateway/ ./services/supplier-gateway/

USER node
EXPOSE 4174
VOLUME ["/app/data"]
CMD ["node", "services/supplier-gateway/server.js"]

FROM runtime AS backend

ENV PORT=3000 DB_PATH=/app/data/retailflow.db RETAILFLOW_API_ONLY=1
COPY --chown=node:node server.js ./
COPY --chown=node:node scripts/bootstrap-admin.cjs ./scripts/
COPY --chown=node:node src/server/ ./src/server/
COPY --chown=node:node src/domain/ ./src/domain/
# The catalog API checks which product images exist before returning or accepting their paths.
COPY --chown=node:node assets/images/products/ ./assets/images/products/

USER node
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "server.js"]

# Retain the single-image UI and API contract for existing GHCR consumers.
FROM backend AS standalone

ENV RETAILFLOW_API_ONLY=0
COPY --from=dependencies /app/node_modules ./node_modules
COPY --chown=node:node migrations/pg/ ./migrations/pg/
COPY --chown=node:node package.json index.html app.js styles.css sw.js ./
COPY --chown=node:node assets/ ./assets/
COPY --chown=node:node public/ ./public/
COPY --chown=node:node src/core/ ./src/core/
COPY --chown=node:node src/events/ ./src/events/
COPY --chown=node:node src/features/ ./src/features/
COPY --chown=node:node src/layout/ ./src/layout/
COPY --chown=node:node src/shared/ ./src/shared/
