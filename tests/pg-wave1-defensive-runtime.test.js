'use strict';

// Run immediately after Sprint 3B in the disposable verification cluster.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createServer } = require('../server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { withPgRetry } = require('../src/server/dal/pgRetry');
const { signToken } = require('../src/server/bll/security');
const { urls, listen } = require('./pg-sprint5-fixtures.cjs');

assert.match(process.env.PG_PROOF_PROJECT || '', /^rf-pg-test-[a-z0-9-]+$/);
function fixture(t) {
  const pool = new Pool({ connectionString: urls.erp, max: 1, connectionTimeoutMillis: 250 });
  const db = createAsyncAdapter({ engine: 'postgres', pool });
  const server = createServer({ db, b2bRuntime: { autoStart: false }, requestLogger: () => {} });
  t.after(async () => {
    try {
      if (server.listening) await new Promise((done) => server.close(done));
    } finally {
      await db.close();
    }
  });
  return { db, pool, server };
}

async function api(server) {
  const base = await listen(server);
  return async (path, status, branch = 'CN02', method = 'GET', actor = 'OPS-D') => {
    const result = await fetch(base + '/api/' + path, {
      method,
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: 'Bearer ' + signToken({ sub: actor, tv: 1 }).token,
        'X-Branch-Id': branch,
        'Content-Type': 'application/json',
      },
      body: method === 'GET' ? undefined : JSON.stringify({ branchId: 'CN01' }),
    });
    const data = await result.json();
    assert.equal(result.status, status, path + ' ' + (data.error?.code || result.status));
    return data;
  };
}

test('W1-A01..08, E01 deny foreign ledgers and enforce bounded reads', async (t) => {
  const { db, server } = fixture(t);
  const call = await api(server);
  const before = () =>
    withBranchScope(db, { branchId: 'CN01' }, async (tx) => {
      const value = async (sql) => (await tx.queryOne(sql)).id;
      return {
        order: await value("SELECT id FROM orders WHERE cashier_id='OPS-A' LIMIT 1"),
        returned: await value(
          "SELECT id FROM returns WHERE created_by='OPS-A' AND status='DaXacNhan' LIMIT 1",
        ),
        transfer: await value(
          "SELECT id FROM stock_transfers WHERE source_branch_id='CN01' AND destination_branch_id='O-B' LIMIT 1",
        ),
        grn: await value("SELECT id FROM purchase_receipts WHERE purchase_id='PO-OPS' LIMIT 1"),
        payable: await value("SELECT id FROM supplier_payables WHERE purchase_id='PO-OPS' LIMIT 1"),
        shift: await value("SELECT id FROM cashier_shifts WHERE cashier_id='OPS-A' LIMIT 1"),
      };
    });
  const ids = await before();
  assert.ok(Object.values(ids).every(Boolean));
  for (const [route, id] of Object.entries({
    orders: ids.order,
    returns: ids.returned,
    'stock-transfers': ids.transfer,
    grns: ids.grn,
    payables: ids.payable,
    shifts: ids.shift,
  })) {
    assert.equal((await call(route, 403, 'CN01')).error.code, 'BRANCH_ACCESS_DENIED');
    const list = await call(route, 200);
    assert.ok(!list.items.some((item) => item.id === id), route);
    await call(route + '?limit=1.5', 400);
    await call(route + '?offset=-1', 400);
    await call(route + '?limit=201', 400);
  }
  for (const [route, id] of [
    ['orders', ids.order],
    ['returns', ids.returned],
    ['stock-transfers', ids.transfer],
  ])
    await call(route + '/' + id, 404);
  for (const path of [
    'returns/' + ids.returned + '/approve',
    'grns/' + ids.grn + '/confirm',
    'shifts/' + ids.shift + '/close',
  ])
    await call(path, 404, 'CN02', 'POST');
  // Staff assignment is not implemented by the PG router.
  await call('staff/OPS-D/branch', 404, 'CN02', 'PATCH');
  assert.deepEqual(await before(), ids);
  const orders = await call('orders', 200, 'CN01', 'GET', 'OPS-A');
  assert.ok(orders.items.length >= 2);
  const page = await call('orders?limit=1&offset=1', 200, 'CN01', 'GET', 'OPS-A');
  assert.deepEqual(page.items, orders.items.slice(1, 2));
  assert.deepEqual(page.summary, orders.summary);
  console.log('W1-A01..08 branch selection 403, foreign documents 404, staff PATCH 404, E01 400/200');
});

test('W1-A09, E05 reuse a single backend across rollback, savepoint and transient retry', async (t) => {
  const { db } = fixture(t);
  const state = (tx) =>
    tx.queryOne(
      "SELECT pg_backend_pid() AS pid,coalesce(current_setting('app.scope_mode',true),'') AS mode,coalesce(current_setting('app.current_branch_id',true),'') AS branch",
    );
  const initial = await state(db);
  assert.equal(initial.mode, '');
  assert.equal(initial.branch, '');
  await assert.rejects(
    withBranchScope(db, { branchId: 'CN01' }, async (tx) => {
      assert.deepEqual(await state(tx), { ...initial, mode: 'branch', branch: 'CN01' });
      await assert.rejects(
        withBranchScope(db, { branchId: 'CN02', tx }, async (inner) => {
          assert.equal((await state(inner)).branch, 'CN02');
          await inner.queryOne('SELECT 1/0');
        }),
        { code: '22012' },
      );
      assert.equal((await state(tx)).branch, 'CN01');
      throw new Error('fixture rollback');
    }),
    /fixture rollback/,
  );
  assert.deepEqual(await state(db), initial);
  let attempts = 0;
  const value = await withPgRetry(db, { branchScope: { branchId: 'CN02' } }, async (tx) => {
    assert.deepEqual(await state(tx), { ...initial, mode: 'branch', branch: 'CN02' });
    assert.equal(
      (await tx.queryOne("SELECT nullif(current_setting('app.wave1_probe',true),'') AS marker")).marker,
      null,
    );
    await tx.queryOne("SELECT set_config('app.wave1_probe','set',true)");
    if (++attempts === 1)
      await tx.execute("DO $$ BEGIN RAISE EXCEPTION 'fixture' USING ERRCODE='40001'; END $$");
    return 1;
  });
  assert.equal(value, 1);
  assert.equal(attempts, 2);
  assert.deepEqual(await state(db), initial);
  console.log('W1-A09 same PID, rollback and scope reset. E05 SQLSTATE 40001, attempts=2');
});

test('W1-E04 saturation returns controlled 503 and recovers on release', async (t) => {
  const { pool, server } = fixture(t);
  const call = await api(server);
  await call('orders', 200);
  const lease = await pool.connect();
  const start = Date.now();
  try {
    const busy = await call('orders', 503);
    assert.equal(busy.error.code, 'DB_BUSY_RETRYABLE');
    assert.equal(busy.error.retryable, true);
    assert.ok(Date.now() - start < 4000);
    assert.equal(pool.waitingCount, 0);
  } finally {
    lease.release();
  }
  await call('orders', 200);
  console.log(
    'W1-E04 max=1 wait=250ms HTTP 200 -> 503 DB_BUSY_RETRYABLE -> 200, elapsed',
    Date.now() - start,
  );
});
