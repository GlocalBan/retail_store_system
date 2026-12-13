'use strict';
const { requireAdmin } = require('./pgBackupFormat');
async function runtimeMetrics(db, actor, branchId, tx) {
  requireAdmin(actor);
  const pg = db.engine === 'postgres';
  const sql =
    'SELECT status,count(*) AS n FROM b2b_outbox_events WHERE branch_id=' +
    (pg ? '$1' : '?') +
    ' GROUP BY status';
  const rows = pg ? await tx.queryMany(sql, [branchId]) : db.prepare(sql).all(branchId);
  const outbox = { PENDING: 0, IN_PROGRESS: 0, DEAD_LETTER: 0, RETRYING: 0 };
  for (const { status, n } of rows) if (Object.hasOwn(outbox, status)) outbox[status] = Number(n);
  return {
    db_client: pg ? 'postgres' : 'sqlite',
    pool: pg ? db.poolStats() : null,
    branch_id: branchId,
    outbox,
    uptime_seconds: Math.floor(process.uptime()),
    memory: process.memoryUsage(),
  };
}
module.exports = { runtimeMetrics };
