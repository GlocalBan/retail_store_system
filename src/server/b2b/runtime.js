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
  let pending;
  function shutdown() {
    return pending ??= server.shutdown().then(() => {
      const message = server.db.engine === 'postgres' ? 'pool closed.' : 'WAL checkpointed.';
      console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: 'info',
        message: name + ' shutdown: HTTP closed, outbox stopped, ' + message }));
    }, () => {
      console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error',
        message: name + ' shutdown failed' }));
      process.exitCode = 1;
    });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  };
}

module.exports = { readinessProbe, installShutdown };
