'use strict';

const { withTransaction } = require('../dal/dbAdapter.js');

function readinessProbe(db, transport) {
  if (db.engine === 'postgres') return async () => {
    try {
      await db.execute(`INSERT INTO runtime_readiness(id,probed_at) VALUES(1,now())
        ON CONFLICT(id) DO UPDATE SET probed_at=excluded.probed_at`);
      return transport.workerHealthy();
    } catch { return false; }
  };
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_readiness (
    id INTEGER PRIMARY KEY CHECK (id = 1), probed_at INTEGER NOT NULL
  )`);
  let lastAttempt = -Infinity;
  let databaseHealthy = false;
  return () => {
    const now = Date.now();
    if (now - lastAttempt >= 2000 || now < lastAttempt) {
      lastAttempt = now;
      try {
        const probe = withTransaction(db, () => {
          db.prepare(`INSERT INTO runtime_readiness (id, probed_at) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET probed_at = excluded.probed_at`).run(now);
          return db.prepare('SELECT probed_at FROM runtime_readiness WHERE id = 1').get();
        });
        databaseHealthy = probe.probed_at === now;
      } catch {
        databaseHealthy = false;
      }
    }
    return databaseHealthy && transport.workerHealthy();
  };
}

function installShutdown(server, name) {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const worker = server.b2bTransport.stop();
    const timeout = setTimeout(() => server.closeAllConnections(), 8000);
    timeout.unref();
    try {
      await Promise.all([new Promise((resolve) => server.close(resolve)), worker]);
      if (server.db.engine === 'postgres') return;
      server.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      console.log(`${name} shutdown: HTTP closed, outbox stopped, WAL checkpointed.`);
    } catch (error) {
      console.error(`${name} shutdown failed: ${error.code || error.name}`);
      process.exitCode = 1;
    } finally {
      clearTimeout(timeout);
      await server.db.close();
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { readinessProbe, installShutdown };
