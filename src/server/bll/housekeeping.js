'use strict';

const { assertRule } = require('./errors');
const { runSqliteSteps, runPostgresSteps } = require('../dal/transactionSteps');

function housekeeping(db, user, branchId, input = {}) {
  assertRule(user.role_code === 'ADMIN', 'Chỉ quản trị viên được bảo trì.', 403);
  const { dryRun = true, batchLimit = 50 } = input;
  assertRule(typeof dryRun === 'boolean' && Number.isSafeInteger(batchLimit) && batchLimit >= 1 && batchLimit <= 200,
    'Chế độ hoặc giới hạn bảo trì không hợp lệ.', 400);
  const pg = db.engine === 'postgres';
  const now = new Date();
  function* steps() {
    const counts = {};
    for (const table of ['b2b_outbox_events','b2b_inbox_events','audit_logs']) {
      counts[table] = Number((yield db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE branch_id=?').get(branchId)).n);
    }
    let remaining = batchLimit;
    const expired = {}, deleted = {};
    for (const [table, id] of [['supervisor_overrides','token_hash'], ['revoked_tokens','jti']]) {
      const scoped = table === 'supervisor_overrides';
      const params = scoped ? [branchId] : [];
      const cutoff = pg ? 'CURRENT_TIMESTAMP' : scoped ? 'julianday(?)' : '?';
      const field = !pg && scoped ? 'julianday(expires_at)' : 'expires_at';
      if (!pg) params.push(scoped ? now.toISOString() : Math.floor(now.getTime() / 1000));
      const where = (scoped ? 'branch_id=? AND ' : '') + field + ' < ' + cutoff;
      expired[table] = Number((yield db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE ' + where).get(...params)).n);
      deleted[table] = 0;
      if (!dryRun && remaining && expired[table]) {
        const sql = 'DELETE FROM ' + table + ' WHERE ' + id + ' IN (SELECT ' + id + ' FROM ' + table +
          ' WHERE ' + where + ' ORDER BY expires_at,' + id + ' LIMIT ?' + (pg ? ' FOR UPDATE' : '') + ')';
        const result = yield db.prepare(sql).run(...params, remaining);
        deleted[table] = result.rowCount ?? result.changes;
        remaining -= deleted[table];
      }
    }
    return { branchId, dryRun, batchLimit, expired, deleted, counts };
  }
  return pg ? runPostgresSteps(steps) : runSqliteSteps(db, steps);
}

module.exports = { housekeeping };
