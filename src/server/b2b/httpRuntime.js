'use strict';
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

// Only emit known route names. Do not serialize arbitrary path segments, query
// parameters, bodies, errors, cookies, signatures or credential headers.
const known = new Set([
  '/healthz',
  '/readyz',
  '/api/health',
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/change-password',
  '/api/branch-context',
  '/api/store-config',
  '/api/pos/checkout',
  '/api/system/backup',
  '/api/system/restore',
  '/api/system/runtime-metrics',
  '/api/b2b/outbox',
  '/api/b2b/webhooks',
  '/api/shifts/current',
  '/api/shifts/open',
  '/api/products',
  '/api/orders',
  '/api/shifts',
  '/api/stock-transfers',
  '/api/returns',
  '/api/grns',
  '/api/categories',
  '/api/suppliers',
  '/api/batches',
  '/api/stock-movements',
  '/api/units',
  '/api/purchases',
]);
function correlate(req, res, engine, write) {
  const start = performance.now();
  const supplied = req.headers['x-request-id'];
  const id =
    typeof supplied === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(supplied)
      ? supplied
      : randomUUID();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  const path = req.url.split('?', 1)[0];
  res.once('close', () => {
    const status = res.writableFinished ? res.statusCode : 499;
    const record = {
      timestamp: new Date().toISOString(),
      level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
      request_id: id,
      method: req.method,
      path: known.has(path) ? path : path.startsWith('/api/') ? '/api/:other' : '/:other',
      status,
      duration_ms: Math.round((performance.now() - start) * 100) / 100,
      db_client: engine,
      branch_id: /^CN[A-Z0-9]{2,10}$/.test(req.branchId) ? req.branchId : null,
    };
    write(JSON.stringify(record));
  });
  return path;
}
async function check(db, track, transport, options) {
  const checks = { database: false };
  try {
    if (db.engine === 'postgres') {
      await options.ready?.();
      checks.database = await db.healthCheck();
      checks.migrations = await require('../dal/pgMigrator').versionsMatch(db, track);
    } else checks.database = db.prepare('SELECT 1 AS ok').get().ok === 1;
    checks.worker = transport.workerHealthy();
    if (track === 'erp' && options.gatewayHealthUrl) {
      checks.gateway = false;
      const r = await fetch(options.gatewayHealthUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      checks.gateway = r.status === 200 && (await r.json()).status === 'ok';
    }
    return { status: Object.values(checks).every(Boolean) ? 'ok' : 'unavailable', checks };
  } catch {
    return { status: 'unavailable', checks };
  }
}
function reply(res, code, value) {
  if (res.destroyed) return;
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

function attachHttpRuntime(server, track, dispatch, options = {}) {
  const { db, b2bTransport: worker } = server;
  const write = options.requestLogger ?? ((line) => console.error(line));
  let draining = false,
    stopping,
    probe;
  server.on('request', async (req, res) => {
    const path = correlate(req, res, db.engine || 'sqlite', write);
    if (req.method === 'GET' && path === '/healthz') return reply(res, 200, { status: 'ok' });
    if (draining) return reply(res, 503, { status: 'draining' });
    if (req.method === 'GET' && path === '/readyz') {
      // Share one in-flight probe even when the database is unreachable.
      probe ??= check(db, track, worker, options).finally(() => {
        probe = undefined;
      });
      let timer;
      try {
        const result = await Promise.race([
          probe,
          new Promise((resolve) => {
            timer = setTimeout(
              () => resolve({ status: 'unavailable', checks: { timeout: true } }),
              2500,
            );
          }),
        ]);
        if (draining) return reply(res, 503, { status: 'draining' });
        return reply(res, result.status === 'ok' ? 200 : 503, result);
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      await dispatch(req, res);
    } catch {
      if (!res.headersSent) reply(res, 500, { error: { code: 'INTERNAL_ERROR' } });
      else res.destroy();
    }
  });
  server.isDraining = () => draining;
  server.shutdown = () =>
    (stopping ??= (async () => {
      draining = true;
      const stopped = worker.stop();
      const timer = setTimeout(() => server.closeAllConnections(), options.graceMs ?? 8000);
      try {
        // Advertise draining to health checks before closing the listener.
        await new Promise((done) => setTimeout(done, options.drainMs ?? 75));
        const closed = new Promise((done) => server.close(done));
        await Promise.all([closed, stopped]);
        if (db.engine !== 'postgres') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        clearTimeout(timer);
        await db.close();
      }
    })());
}
module.exports = { attachHttpRuntime };
