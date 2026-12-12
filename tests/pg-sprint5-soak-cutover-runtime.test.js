'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, copyFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { signToken } = require('../src/server/bll/security');
const { digest } = require('../src/server/bll/pgBackupFormat');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { acquireStockAdvisoryLocks } = require('../src/server/dal/pgLocks');
const { catalog, insertTable, quote } = require('../src/server/dal/pgBackup');
const { PgTransport } = require('../src/server/b2b/pgTransport');
const { client, erpLogin, supplierLogin } = require('./b2b-lifecycle.cjs');
const {
  password,
  settings,
  urls,
  globalTx,
  filesAt,
  listen,
  stop,
  source,
  invoke,
  prove,
  state,
} = require('./pg-sprint5-fixtures.cjs');

const token = (sub) => signToken({ sub, tv: 1 }).token;
const sale = { items: [{ productId: 'SP001', qty: 1 }], cashReceived: 1000000 };
const one = (db, sql, args) => globalTx(db, (tx) => tx.queryOne(sql, args));
const stockKey = { branchId: 'CN01', productId: 'SP001' };
const rounds = 4;
const nowDay = (offset) =>
  new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10);

async function all(promises) {
  const results = await Promise.allSettled(promises);
  for (const r of results) if (r.status === 'rejected') throw r.reason;
  return results.map((r) => r.value);
}

async function cleanConnections(...dbs) {
  for (const db of dbs) {
    const row = await db.queryOne(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname=current_database() AND usename=current_user AND state LIKE 'idle in transaction%'`);
    assert.equal(row.n, 0);
  }
}

// Observe SQLSTATEs even when an application-level retry eventually succeeds.
function observe(t) {
  const codes = [];
  const original = Client.prototype.query;
  const trace = { codes };
  t.mock.method(Client.prototype, 'query', function (...args) {
    const result = original.apply(this, args);
    if (!result?.then) return result;
    return result.then(
      async (value) => {
        if (trace.gate && String(args[0]).includes('FROM "categories" ORDER BY')) {
          const gate = trace.gate;
          trace.gate = null;
          const { rows } = await original.call(
            this,
            `SELECT current_setting('transaction_isolation') AS level,
          current_setting('transaction_read_only') AS ro`,
          );
          gate.enter.resolve(rows[0]);
          await gate.release.promise;
        }
        return value;
      },
      (error) => {
        codes.push(error.code);
        throw error;
      },
    );
  });
  return trace;
}

async function boot(servers) {
  let local, remote;
  const deliveries = [];
  const runtime = (target) => ({
    send: async (_, init) => {
      const event = JSON.parse(init.body);
      const response = await fetch(target() + '/api/b2b/webhooks', init);
      const ack = await response.clone().json();
      deliveries.push({
        id: event.eventId,
        type: event.eventType,
        status: response.status,
        duplicate: ack.duplicate,
      });
      return response;
    },
  });
  const gateway = await createSupplierGateway({ b2bRuntime: runtime(() => local) });
  servers.push(gateway);
  remote = await listen(gateway);
  const erp = createServer({
    b2bRuntime: runtime(() => remote),
    pgRetry: { lockTimeoutMs: 700, maxAttempts: 3 },
  });
  servers.push(erp);
  local = await listen(erp);
  const api = client(local),
    supplier = client(remote);
  const db = erp.db,
    gw = gateway.db;
  assert.equal(db.engine, 'postgres');
  assert.equal(gw.engine, 'postgres');
  assert.equal((await api('/api/health')).status, 'ok');
  assert.equal((await supplier('/api/health')).status, 'ok');
  // Manual ticks below control dispatch order; both workers have passed readiness.
  await Promise.all(servers.map((s) => s.b2bTransport.stop()));
  const operator = await supplierLogin(supplier, password);
  assert.ok((await supplier('/api/orders', { token: operator })).items.length);
  const post = async (path, body, status = 201, actor = 'NV002', branch = 'CN01') => {
    const data = await api('/api/' + path, {
      method: 'POST',
      token: token(actor),
      body,
      status,
      branch,
    });
    return data.item || data;
  };
  const trade = (path, body, status = 200, actor) => post(path, body, status, actor, 'CN02');
  const order = async () => {
    const po = await trade(
      'purchases',
      {
        supplierId: 'NCC003',
        items: [{ productId: 'SP006', qty: 6, unitCost: 1000, expiryDate: nowDay(90) }],
      },
      201,
    );
    const sent = await trade('purchases/' + po.id + '/send', {});
    return { id: po.id, correlation: sent.b2b.correlationId };
  };
  const backup = async () => {
    const snap = await api('/api/system/backup', { token: token('NV001') });
    assert.equal(Object.keys(snap.data).length, 64);
    assert.equal(snap.digest, digest(snap));
    return snap;
  };
  return {
    db,
    gw,
    api,
    post,
    trade,
    order,
    backup,
    local,
    supplier,
    operator,
    deliveries,
    out: erp.b2bTransport,
    back: gateway.b2bTransport,
  };
}

async function inventory(db) {
  const rows = await globalTx(db, (tx) =>
    tx.queryMany(`WITH balances AS (
    SELECT 'CN01' AS branch_id,id AS product_id,stock_qty FROM products
    UNION ALL SELECT branch_id,product_id,stock_qty FROM branch_inventory
  ),lots AS (
    SELECT branch_id,product_id,sum(qty_remaining) FILTER(WHERE status IN ('ConHan','CanDate')
      AND (expiry_date IS NULL OR expiry_date>(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)) AS qty,
      min(qty_remaining) AS low FROM product_batches GROUP BY 1,2
  ),moves AS (
    SELECT branch_id,product_id,sum(delta) AS delta,bool_and(stock_after=stock_before+delta) AS coherent
    FROM stock_movements GROUP BY 1,2
  ) SELECT branch_id,product_id,coalesce(stock_qty,0)::int AS balance,coalesce(qty,0)::int AS lots,
    coalesce(delta,0)::int AS card,coalesce(low,0)::int AS low,coalesce(coherent,true) AS coherent
    FROM balances FULL JOIN lots USING(branch_id,product_id) FULL JOIN moves USING(branch_id,product_id)`),
  );
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok(row.low >= 0 && row.balance >= 0 && row.coherent, row.product_id);
    assert.equal(row.balance, row.lots, row.product_id);
    assert.equal(row.balance, row.card, row.product_id);
  }
  return rows.filter((r) => r.product_id === 'SP001').reduce((sum, r) => sum + r.balance, 0);
}

async function contention(ctx, trace) {
  const { db, local } = ctx;
  const before = await state(db, 'erp');
  await globalTx(db, async (tx) => {
    await acquireStockAdvisoryLocks(tx, [stockKey]);
    const response = await fetch(local + '/api/pos/checkout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token('NV003'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sale, idempotencyKey: 's5-busy' }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    assert.equal((await response.json()).error.code, 'DB_BUSY_RETRYABLE');
  });
  assert.equal(trace.codes.filter((c) => c === '55P03').length, 3);
  assert.deepEqual(await state(db, 'erp'), before);
  console.log(
    'S5-P4 RF-09 3 lock timeouts, HTTP 503 DB_BUSY_RETRYABLE Retry-After=1, 64 tables and 20 sequences unchanged',
  );
}

// Keep a real repeatable-read export open across the commits. A stock lock
// forces distinct checkouts onto the same hot SKU before releasing the writers.
async function overlap(ctx, trace, work) {
  const gate = { enter: Promise.withResolvers(), release: Promise.withResolvers() };
  trace.gate = gate;
  const snapshot = ctx.backup();
  const before = await one(ctx.db, 'SELECT count(*)::int AS n FROM orders');
  let pending;
  try {
    const settings = await Promise.race([
      gate.enter.promise,
      snapshot.then(() => {
        throw Error('snapshot missed barrier');
      }),
    ]);
    assert.deepEqual(settings, { level: 'repeatable read', ro: 'on' });
    await globalTx(ctx.db, async (tx) => {
      await acquireStockAdvisoryLocks(tx, [stockKey]);
      pending = all(work());
      pending.catch(() => {});
      for (let i = 0; i < 60; i++) {
        const row = await tx.queryOne(`SELECT count(DISTINCT w.pid)::int AS n FROM pg_locks w
          JOIN pg_locks h USING(locktype,database,classid,objid,objsubid)
          WHERE h.pid=pg_backend_pid() AND h.granted AND NOT w.granted AND w.locktype='advisory'`);
        if (row.n >= 2) return;
        await delay(5);
      }
      throw Error('Expected concurrent hot SKU waiters');
    });
    const results = await pending;
    gate.release.resolve();
    const snap = await snapshot;
    assert.equal(snap.counts.orders, before.n);
    assert.equal((await one(ctx.db, 'SELECT count(*)::int AS n FROM orders')).n, before.n + 3);
    return results;
  } finally {
    gate.release.resolve();
    await Promise.allSettled([pending, snapshot]);
  }
}
async function soak(ctx, trace) {
  const { db, gw, out, post, order, deliveries } = ctx;
  const cashiers = ['NV002', 'S5-B', 'NV003'];
  const shifts = [];
  for (const id of cashiers)
    shifts.push(await post('shifts/open', { openingCash: 1000000 }, 201, id));
  await contention(ctx, trace);
  const independent = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
  const other = new PgTransport(independent, out.config, null, { send: out.send });
  try {
    const start = await inventory(db);
    const firstDelivery = deliveries.length;
    for (let i = 0; i < rounds; i++) {
      const sold = await post('pos/checkout', sale);
      if (!i) assert.equal(sold.id, 'HD90002');
      const ret = await post('returns', {
        orderId: sold.id,
        items: sale.items,
        reason: 'Hoàn nguyên lô',
      });
      const items = [{ productId: 'SP001', quantity: 1 }];
      const transfer = await post('stock-transfers', { destinationBranchId: 'CN02', items });
      const purchaseId = 'HOT-' + i;
      await globalTx(db, async (tx) => {
        await tx.execute(
          `INSERT INTO purchases(id,supplier_id,created_by,status,created_at)
          VALUES($1,'NCC001','NV002','DaThongNhat',now())`,
          [purchaseId],
        );
        await tx.execute(
          `INSERT INTO purchase_items(purchase_id,product_id,qty,unit_cost,expiry_date)
          VALUES($1,'SP001',1,27000,'2099-11-30')`,
          [purchaseId],
        );
      });
      const receipt = await post('grns', {
        purchaseId,
        items: [{ productId: 'SP001', receivedQty: 1, unitCost: 27000, expiryDate: '2099-11-30' }],
      });
      const pair = [await order(), await order()];
      const results = await overlap(ctx, trace, () => [
        ...cashiers.map((id) =>
          post('pos/checkout', { ...sale, idempotencyKey: 'soak-' + i + '-' + id }, 201, id),
        ),
        out.deliverBatch(1),
        other.deliverBatch(1),
        post('returns/' + ret.id + '/approve', { refundShiftId: shifts[1].id }, 200, 'S5-B'),
        post('grns/' + receipt.id + '/confirm', {}, 200, 'S5-B'),
        post('stock-transfers/' + transfer.id + '/dispatch', {}, 200),
      ]);
      await post('stock-transfers/' + transfer.id + '/receive', { items }, 200, 'S5-B', 'CN02');
      const ids = results.slice(0, 3).map((r) => r.id);
      assert.equal(new Set(ids).size, 3);
      const workers = results.slice(3, 5);
      assert.ok(workers.every((rows) => rows.length === 1 && rows[0].completed));
      const eventIds = workers.flat().map((r) => r.eventId);
      assert.equal(new Set(eventIds).size, 2);
      assert.equal(
        (
          await gw.queryOne(
            'SELECT count(*)::int AS n FROM gateway_orders WHERE correlation_id=ANY($1)',
            [pair.map((p) => p.correlation)],
          )
        ).n,
        2,
      );
      assert.equal(
        (
          await gw.queryOne(
            'SELECT count(*)::int AS n FROM b2b_inbox_events WHERE event_id=ANY($1)',
            [eventIds],
          )
        ).n,
        2,
      );
      const checks = await one(
        db,
        `SELECT
        (SELECT count(*)::int FROM order_item_batches WHERE order_id=ANY($1) AND batch_id='LOT-SEED-SP001' AND qty=1) AS fefo,
        (SELECT sum(returned_qty)::int FROM order_item_batches WHERE order_id=$2 AND batch_id='LOT-SEED-SP001') AS restored,
        (SELECT count(*)::int FROM supplier_payables WHERE receipt_id=$3 AND balance_amount=27000) AS ap,
        (SELECT count(*)::int FROM stock_transfers WHERE id=$4 AND status='Received') AS received`,
        [ids, sold.id, receipt.id, transfer.id],
      );
      assert.deepEqual(checks, { fefo: 3, restored: 1, ap: 1, received: 1 });
      // Three sales, one preparatory sale and its return, one GRN, net-zero transfer.
      assert.equal(await inventory(db), start - 2 * (i + 1));
      await cleanConnections(db, gw);
    }
    const delivered = deliveries.slice(firstDelivery);
    assert.equal(delivered.length, rounds * 2);
    assert.equal(new Set(delivered.map((d) => d.id)).size, delivered.length);
    assert.ok(delivered.every((d) => d.status === 200 && !d.duplicate));
    assert.ok(!trace.codes.includes('25P02') && !trace.codes.includes('40P01'));
    console.log(
      'S5-P4 rounds',
      rounds,
      'cashiers=3 FEFO=12 returns=4 transfers=4 GRN/AP=4 snapshots=4 workers=2 unique dispatches',
      delivered.length,
      'three ledgers',
      start,
      '->',
      await inventory(db),
      '40P01=0 25P02=0 idle-in-transaction=0',
    );
  } finally {
    await independent.close();
  }
}

// Save all seven Gateway tables, including inbox and outbox, at a single point
// in time. This helper is confined to the throwaway verification cluster.
async function gatewayImage(gw) {
  return gw.transaction(async (tx) => {
    await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const result = [];
    for (const def of await catalog(tx, 'gateway')) {
      const { rows } = await tx.queryOne(
        "SELECT coalesce(json_agg(g),'[]') AS rows FROM " + quote(def.table) + ' g',
      );
      result.push({ def, rows });
    }
    return result;
  });
}

async function restoreGateway(gw, image) {
  await gw.transaction(async (tx) => {
    await tx.execute(
      'TRUNCATE TABLE ' + image.map(({ def }) => quote(def.table)).join(',') + ' RESTRICT',
    );
    for (const { def, rows } of image) await insertTable(tx, def, rows);
  });
}

async function divergence(ctx, trace) {
  const { db, gw, out, back, order, backup, trade, post, supplier, operator, deliveries } = ctx;
  const { id, correlation } = await order();
  const supplierPath = '/api/orders/CN02/' + id;
  const send = (action, body) =>
    supplier(supplierPath + '/' + action, { method: 'POST', token: operator, body, status: 202 });
  const view = async () => (await supplier(supplierPath, { token: operator })).item;
  const status = async () =>
    (await one(db, 'SELECT status FROM purchases WHERE id=$1', [id])).status;
  const old = await backup();
  assert.equal(await out.deliverOne(), true);
  const ack = await send('respond', { action: 'ACCEPT', revision: 1 });
  assert.equal(await back.deliverOne(), true);
  assert.equal(await status(), 'DaThongNhat');
  const newer = await state(gw, 'gateway');
  await post('system/restore', old, 200, 'NV001');
  assert.equal(await status(), 'GuiNCC');
  assert.equal(await out.deliverOne(), true);
  assert.equal(deliveries.at(-1).duplicate, true);
  assert.deepEqual(await state(gw, 'gateway'), newer);
  const raw = await gw.queryOne('SELECT * FROM b2b_outbox_events WHERE event_id=$1', [ack.eventId]);
  for (const duplicate of [false, true]) {
    assert.equal(await back.dispatch(raw), undefined);
    assert.equal(deliveries.at(-1).duplicate, duplicate);
  }
  assert.equal(await status(), 'DaThongNhat');
  assert.equal(await out.deliverOne(), true);
  assert.equal((await view()).status, 'AGREED');
  assert.equal(
    (
      await gw.queryOne('SELECT count(*)::int AS n FROM gateway_orders WHERE correlation_id=$1', [
        correlation,
      ])
    ).n,
    1,
  );
  assert.deepEqual(
    await one(
      db,
      `SELECT (SELECT count(*)::int FROM purchase_negotiations WHERE purchase_id=$1 AND action='SUPPLIER_ACCEPT') AS accepts,
      (SELECT count(*)::int FROM b2b_inbox_events WHERE event_id=$2) AS seen`,
      [id, ack.eventId],
    ),
    { accepts: 1, seen: 1 },
  );
  console.log(
    'S5-P5 ERP t0 / Gateway t1: duplicate dispatch acknowledged, original ACK replayed twice, one PO, one acceptance, DaThongNhat / AGREED',
  );

  const asnNo = 'S5-ASN';
  await send('asns', {
    asnNo,
    carrierName: 'Carrier',
    trackingNo: 'S5-TRACK',
    expectedArrivalDate: nowDay(1),
    lines: [
      {
        productId: 'SP006',
        batchCode: 'S5-LOT',
        mfgDate: nowDay(-1),
        expiryDate: nowDay(100),
        shippedQty: 6,
      },
    ],
  });
  await send('invoices', {
    asnNo,
    invoiceNo: 'S5-INV',
    invoiceDate: nowDay(0),
    subtotal: 6000,
    vatAmount: 0,
    totalAmount: 6000,
    lines: [{ lineNo: 1, qty: 6, unitCost: 1000, vatAmount: 0 }],
  });
  for (let i = 0; i < 2; i++) assert.equal(await back.deliverOne(), true);
  const image = await gatewayImage(gw);
  const t0 = await state(gw, 'gateway');
  const receipt = await trade(
    'grns',
    { purchaseId: id, asnNo, items: [{ asnLineNo: 1, receivedQty: 6, rejectedQty: 0 }] },
    201,
  );
  await trade('grns/' + receipt.id + '/confirm', {}, 200, 'S5-B');
  const financial = () =>
    one(
      db,
      `SELECT
    (SELECT count(*)::int FROM purchase_receipts WHERE purchase_id=$1 AND status='DaDuyet') AS grn,
    (SELECT count(*)::int FROM supplier_payables WHERE purchase_id=$1) AS ap,
    (SELECT sum(balance_amount)::int FROM supplier_payables WHERE purchase_id=$1) AS due,
    (SELECT sum(qty_remaining)::int FROM product_batches WHERE purchase_id=$1) AS units,
    (SELECT stock_qty::int FROM branch_inventory WHERE branch_id='CN02' AND product_id='SP006') AS stock`,
      [id],
    );
  const posted = await financial();
  assert.deepEqual(posted, { grn: 1, ap: 1, due: 6000, units: 6, stock: 11 });
  const event = () =>
    one(
      db,
      "SELECT event_id,raw_body,status,attempts FROM b2b_outbox_events WHERE correlation_id=$1 AND event_type='GRN_RECEIVED'",
      [correlation],
    );
  const original = await event();
  // Gateway commits the receipt, then the response is lost. Exercise real
  // retry limits without waiting for wall-clock backoff in a disposable DB.
  const lost = new PgTransport(db, out.config, null, {
    send: async (url, init) => {
      const response = await out.send(url, init);
      assert.equal(response.status, 200);
      await response.body.cancel();
      return new Response(null, { status: 503 });
    },
  });
  for (let i = 0; i < 5; i++) {
    if (i)
      await globalTx(db, (tx) =>
        tx.execute('UPDATE b2b_outbox_events SET next_attempt_at=now() WHERE event_id=$1', [
          original.event_id,
        ]),
      );
    assert.equal(await lost.deliverOne(), true);
    assert.equal(deliveries.at(-1).duplicate, i > 0);
  }
  assert.equal((await event()).status, 'DEAD_LETTER');
  assert.equal((await view()).asns[0].receipt.receiptId, receipt.id);
  const erpT1 = await state(db, 'erp');
  await restoreGateway(gw, image);
  assert.deepEqual(await state(gw, 'gateway'), t0);
  assert.deepEqual(await state(db, 'erp'), erpT1);
  assert.equal((await view()).asns[0].receipt, null);
  await trade('b2b/outbox/' + original.event_id + '/replay', {});
  assert.equal(await out.deliverOne(), true);
  assert.equal((await event()).status, 'DELIVERED');
  assert.equal((await event()).raw_body, original.raw_body);
  assert.equal((await view()).asns[0].receipt.receiptId, receipt.id);
  assert.equal(
    (
      await gw.queryOne('SELECT count(*)::int AS n FROM b2b_inbox_events WHERE event_id=$1', [
        original.event_id,
      ])
    ).n,
    1,
  );
  assert.deepEqual(await financial(), posted);
  await inventory(db);
  await cleanConnections(db, gw);
  assert.ok(!trace.codes.includes('25P02') && !trace.codes.includes('40P01'));
  console.log(
    'S5-P5 Gateway t0 / ERP t1: 5 lost responses, DEAD_LETTER -> authorized replay -> DELIVERED, inbox=1',
    posted,
    '25P02=0',
  );
}
async function rollback(files, original) {
  const root = mkdtempSync(join(tmpdir(), 's5-rollback-'));
  const servers = [];
  try {
    const paths = {};
    for (const [name, file] of Object.entries(files)) {
      paths[name] = join(root, name + '.db');
      for (const suffix of ['', '-shm', '-wal']) copyFileSync(file + suffix, paths[name] + suffix);
    }
    assert.deepEqual(filesAt(root), original);
    process.env.DB_CLIENT = 'sqlite';
    delete process.env.DATABASE_URL;
    delete process.env.GATEWAY_DATABASE_URL;
    const erp = createServer({ dbPath: paths.erp });
    servers.push(erp);
    const gateway = await createSupplierGateway({ dbPath: paths.gateway });
    servers.push(gateway);
    const api = client(await listen(erp)),
      supplier = client(await listen(gateway));
    assert.equal((await api('/api/health')).status, 'ok');
    assert.equal((await supplier('/api/health')).status, 'ok');
    const manager = await erpLogin(api, 'quanly');
    assert.ok((await api('/api/products', { token: manager })).items.length);
    const operator = await supplierLogin(supplier, password);
    assert.equal((await supplier('/api/orders', { token: operator })).items.length, 1);
    assert.equal(erp.db.prepare("SELECT count(*) AS n FROM orders WHERE id='HD90002'").get().n, 0);
    assert.equal(
      erp.db.prepare('SELECT sum(balance_amount) AS n FROM supplier_payables').get().n,
      5100,
    );
    for (const s of servers) {
      assert.equal(s.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
    }
  } finally {
    await stop(servers);
    for (const s of servers) s.db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test(
  'S5-P6 isolated switch to PostgreSQL, live operations and rollback to frozen SQLite',
  { timeout: 160000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 's5-cutover-'));
    const files = { erp: join(root, 'erp.db'), gateway: join(root, 'gateway.db') };
    const sources = [],
      servers = [];
    const env = { ...process.env };
    try {
      await source(files, sources);
      const before = filesAt(root);
      assert.equal(Object.keys(before).length, 6);
      // The cluster contains the previous isolated migration test's data.
      invoke(files, ['--dry-run', '--truncate-target']);
      prove(invoke(files, ['--truncate-target']));
      prove(invoke(files, ['--verify-only']));
      assert.deepEqual(filesAt(root), before);
      Object.assign(process.env, {
        DB_CLIENT: 'postgres',
        DATABASE_URL: urls.erp,
        GATEWAY_DATABASE_URL: urls.gateway,
        B2B_PARTNER_ID: settings.partnerId,
        B2B_WEBHOOK_SECRET: settings.secret,
        SUPPLIER_OPERATOR_PASSWORD: password,
        B2B_GATEWAY_URL: 'http://supplier-gateway',
        B2B_ERP_URL: 'http://retailflow-erp',
        B2B_POLL_MS: '120000',
      });
      const trace = observe(t);
      try {
        const ctx = await boot(servers);
        await ctx.backup();
        console.log(
          'S5-P6 dry-run -> migrate -> verify 71/71, DB_CLIENT=postgres, health 200/200, authenticated Gateway and ERP backup 200',
        );
        await soak(ctx, trace);
        await divergence(ctx, trace);
        assert.ok(!trace.codes.includes('23505'), 'post-migration key collision');
      } finally {
        await stop(servers);
        await Promise.all(servers.map((s) => s.db.close()));
      }
      assert.deepEqual(filesAt(root), before);
      await rollback(files, before);
      assert.deepEqual(filesAt(root), before);
      console.log(
        'S5-P6 rollback DB_CLIENT=sqlite, authenticated reads and health 200/200, no PG sale, AP=5100, integrity ok, FK clean, SHA-256 6/6',
      );
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
      Object.assign(process.env, env);
      try {
        await stop(sources);
        for (const s of sources) s.db.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);
