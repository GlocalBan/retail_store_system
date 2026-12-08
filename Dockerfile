FROM node:24-slim AS runtime-base

WORKDIR /app

RUN install -d -o node -g node /app/data

HEALTHCHECK --interval=5s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health', {signal: AbortSignal.timeout(3000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

FROM runtime-base AS supplier-gateway

ENV NODE_ENV=production \
    PORT=4174 \
    HOST=0.0.0.0 \
    SUPPLIER_DB_PATH=/app/data/supplier-gateway.db

COPY --chown=node:node src/server/b2b/ ./src/server/b2b/
COPY --chown=node:node src/server/dal/dbAdapter.js ./src/server/dal/
COPY --chown=node:node src/server/bll/errors.js ./src/server/bll/
COPY --chown=node:node services/supplier-gateway/ ./services/supplier-gateway/

USER node
EXPOSE 4174
VOLUME ["/app/data"]
CMD ["node", "services/supplier-gateway/server.js"]

# Keep ERP as the default target for the existing CD image and smoke test.
FROM runtime-base AS retailflow

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_PATH=/app/data/retailflow.db

COPY --chown=node:node package.json server.js index.html app.js sw.js styles.css ./
COPY --chown=node:node assets ./assets
COPY --chown=node:node public ./public
COPY --chown=node:node src ./src

USER node

EXPOSE 3000

VOLUME ["/app/data"]

CMD ["node", "server.js"]
