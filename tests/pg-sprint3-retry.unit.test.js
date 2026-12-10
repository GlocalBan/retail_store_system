'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withPgRetry } = require('../src/server/dal/pgRetry');
const { sortStockLockKeys } = require('../src/server/dal/pgLocks');
const { sendError } = require('../src/server/middleware/rbac');

function fixture() {
  const attempts = [];
  return {
    engine: 'postgres', attempts,
    async transaction(fn, options) {
      const binds = [];
      const tx = { queryOne(sql, values) { binds.push({ sql, values }); } };
      attempts.push({ tx, options, binds });
      return fn(tx);
    },
  };
}

const config = { branchScope: { branchId: 'CN01' }, maxAttempts: 2, lockTimeoutMs: 30, input: { key: 'sale', items: [] } };
for (const code of ['55P03', '40001', '40P01']) {
  test('fresh scoped attempt after ' + code, async () => {
    const db = fixture();
    const result = await withPgRetry(db, config, (tx, input) => {
      assert.deepEqual(input, { key: 'sale', items: [] });
      input.items.push(1);
      if (db.attempts.length === 1) throw Object.assign(new Error(), { code });
      return input;
    });
    assert.deepEqual(result.items, [1]);
    assert.equal(db.attempts.length, 2);
    assert.notEqual(db.attempts[0].tx, db.attempts[1].tx);
    for (const { binds, options } of db.attempts) {
      assert.equal(options.lockTimeoutMs, 30);
      assert.equal(binds.length, 1);
      assert.match(binds[0].sql, /current_branch_id.*true.*scope_mode.*true/);
      assert.deepEqual(binds[0].values, ['CN01', 'branch']);
    }
  });
}

for (const code of ['23505', '23503', '42501', '22P02', 'OPEN_SHIFT_REQUIRED']) {
  test('propagate ' + code + ' without retry', async () => {
    const db = fixture();
    const err = Object.assign(new Error(), { code });
    await assert.rejects(withPgRetry(db, config, () => { throw err; }), e => e === err);
    assert.equal(db.attempts.length, 1);
  });
}

test('retry exhaustion uses RF-09 HTTP contract', async () => {
  const db = fixture();
  const response = { writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = JSON.parse(body); } };
  await withPgRetry(db, config, () => { throw Object.assign(new Error(), { code: '55P03' }); })
    .then(() => assert.fail('expected contention'), e => sendError(response, e));
  assert.equal(db.attempts.length, 2);
  assert.equal(response.status, 503);
  assert.equal(response.headers['Retry-After'], '1');
  assert.equal(response.body.error.code, 'DB_BUSY_RETRYABLE');
  assert.equal(response.body.error.retryable, true);
});

test('canonical stock pairs deduplicate without collapsing component boundaries', () => {
  const a = { branchId: 'A', productId: 'B:C' };
  const b = { branchId: 'A:B', productId: 'C' };
  const c = { branchId: 'A', productId: 'A' };
  const keys = [b, a, c, { ...a }];
  assert.deepEqual(sortStockLockKeys(keys), [c, a, b]);
  assert.deepEqual(keys, [b, a, c, a]);
});
