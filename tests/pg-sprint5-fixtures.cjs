'use strict';

const assert = require('node:assert/strict');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { client, runLifecycle } = require('./b2b-lifecycle.cjs');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { catalog, quote } = require('../src/server/dal/pgBackup');

const tracks = ['erp', 'gateway'];
const password = randomBytes(24).toString('hex');
const settings = { partnerId: 'S5', secret: randomBytes(32).toString('hex'), intervalMs: 100 };
const urls = Object.fromEntries(
  tracks.map((t) => [
    t,
    'postgres://retailflow_' +
      t +
      '_app:' +
      process.env[t.toUpperCase() + '_PASSWORD'] +
      '@postgres/retailflow_' +
      t,
  ]),
);
const globalTx = (db, fn) => withBranchScope(db, { global: true }, fn);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const filesAt = (root) =>
  Object.fromEntries(
    readdirSync(root)
      .sort()
      .map((f) => [f, hash(readFileSync(join(root, f)))]),
  );

async function listen(server) {
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function stop(servers) {
  await Promise.all(
    servers.map(async (server) => {
      await server.b2bTransport.stop();
      if (server.listening) await new Promise((done) => server.close(done));
    }),
  );
}

async function source(files, servers) {
  let local, remote;
  const endpoint = 'http://supplier-gateway';
  const runtime = (target) => ({ send: (_, init) => fetch(target() + '/api/b2b/webhooks', init) });
  const gw = createSupplierGateway({
    dbPath: files.gateway,
    operatorPassword: password,
    b2b: { ...settings, url: 'http://retailflow-erp' },
    b2bRuntime: runtime(() => local),
  });
  servers.push(gw);
  const erp = createServer({
    dbPath: files.erp,
    b2b: { ...settings, url: endpoint },
    b2bRuntime: runtime(() => remote),
  });
  servers.push(erp);
  remote = await listen(gw);
  local = await listen(erp);
  const api = client(local);
  const { manager } = await runLifecycle({
    erp: api,
    gateway: client(remote),
    password,
    gatewayWebhookUrl: endpoint,
    partnerId: settings.partnerId,
  });
  const post = (path, body) =>
    api('/api/' + path, { method: 'POST', token: manager, body, status: 201 });
  const opened = await post('shifts/open', { openingCash: 100000 });
  const sale = await post('pos/checkout', {
    items: [{ productId: 'SP001', qty: 1 }],
    cashReceived: 1000000,
  });
  await post('returns', {
    orderId: (sale.item || sale).id,
    items: [{ productId: 'SP001', qty: 1 }],
    reason: 'Hàng nguyên vẹn',
  });
  await post('stock-transfers', {
    destinationBranchId: 'CN02',
    items: [{ productId: 'SP001', quantity: 1 }],
  });
  await api('/api/shifts/' + (opened.item || opened).id + '/close', {
    method: 'POST',
    token: manager,
    body: { actualCash: 100000 + (sale.item || sale).totalAmount },
  });
  await stop(servers);
  // Keep the SQLite connections idle but open, so committed WAL frames and both
  // sidecars are required to recover the frozen source.
  erp.db
    .exec(`INSERT INTO users(id,username,full_name,role_code,password_hash,is_hq,created_at,updated_at)
    VALUES('S5-B','s5-b','Quản lý 2','MANAGER','disabled',1,datetime('now'),datetime('now'));
    INSERT INTO cashier_shifts(id,cashier_id,opened_at,status,closed_at)
      VALUES('CA90001','NV002',datetime('now'),'DaDong',datetime('now'));
    INSERT INTO orders(id,cashier_id,shift_id,subtotal,total_amount,payment_method,created_at,note)
      VALUES('HD90001','NV002','CA90001',100,100,'CASH','2026-12-12T00:00:00.123456+07:00','Đơn thử 50%_Việt');
    INSERT INTO order_payments(id,order_id,method,amount,received_amount,change_amount,created_at)
      VALUES(97001,'HD90001','CASH',100,100,0,datetime('now'));
    INSERT INTO returns(id,order_id,created_by,reason,created_at,status)
      VALUES('TH90001','HD90001','NV002','Đổi hàng',datetime('now'),'TuChoi');
    INSERT INTO stock_transfers(id,source_branch_id,destination_branch_id,status,created_by,created_at)
      VALUES('STO-090001','CN01','CN02','Draft','NV002',datetime('now'));
    INSERT INTO purchases(id,supplier_id,created_by,status,created_at)
      VALUES ('S5-OLD','NCC001','NV002','Confirmed',datetime('now')),('S5-NEW','NCC001','NV002','DaThongNhat',datetime('now'));
    INSERT INTO purchase_items(id,purchase_id,product_id,qty,unit_cost,expiry_date)
      VALUES(97001,'S5-NEW','SP001',1,27000,'2099-11-30');
    INSERT INTO purchase_receipts(id,purchase_id,supplier_id,received_by,created_at,status)
      VALUES('GRN90001','S5-OLD','NCC001','NV002',datetime('now'),'DaDuyet');
    INSERT INTO supplier_payables(id,supplier_id,purchase_id,receipt_id,total_amount,balance_amount,due_date,created_at,updated_at)
      VALUES('CNCC90001','NCC001','S5-OLD','GRN90001',100,100,'2099-11-30',datetime('now'),datetime('now'));`);
}

function invoke(files, flags, expected = 0) {
  const result = spawnSync(
    process.execPath,
    [
      'scripts/migrate-sqlite-to-pg.cjs',
      '--erp-sqlite',
      files.erp,
      '--gateway-sqlite',
      files.gateway,
      ...flags,
    ],
    {
      env: { ...process.env, DATABASE_URL: urls.erp, GATEWAY_DATABASE_URL: urls.gateway },
      encoding: 'utf8',
      timeout: 45000,
    },
  );
  assert.ifError(result.error);
  assert.ok(!result.stderr, 'unexpected CLI diagnostics');
  for (const value of [
    files.erp,
    files.gateway,
    settings.secret,
    password,
    process.env.ERP_PASSWORD,
    process.env.GATEWAY_PASSWORD,
    process.env.JWT_SECRET,
    'scrypt$',
    'Đơn thử',
  ])
    assert.ok(!result.stdout.includes(value), 'CLI leaked source or credentials');
  assert.doesNotMatch(result.stdout, /(?<!\w)[a-z]:[\\/]/i);
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, expected, [flags.join(' '), report.error, report.sqlstate].join(' '));
  assert.equal(report.ok, expected === 0);
  return report;
}

function prove(report) {
  for (const track of tracks) {
    const result = report[track];
    assert.ok(result.match);
    assert.equal(Object.keys(result.tables).filter(t => t === 'b2b_connections').length, 1);
    assert.equal(Object.keys(result.tables).filter(t => t !== 'b2b_connections').length, track === 'erp' ? 64 : 7);
    for (const pair of Object.values(result.tables)) {
      assert.match(pair.source.sha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(pair.target, pair.source);
      assert.ok(pair.match);
    }
    assert.deepEqual(result.controls.source, result.controls.target);
    for (const table of track === 'erp'
      ? [
          'order_item_batches',
          'product_batches',
          'stock_transfers',
          'returns',
          'purchase_receipts',
          'supplier_payables',
          'b2b_inbox_events',
          'b2b_outbox_events',
        ]
      : [
          'gateway_orders',
          'gateway_asns',
          'gateway_invoices',
          'gateway_debit_notes',
          'b2b_inbox_events',
          'b2b_outbox_events',
        ])
      assert.ok(result.tables[table].source.count > 0, table);
  }
  const c = report.erp.controls.source;
  assert.equal(c.stock, c.eligibleBatches);
  assert.equal(c.stockMismatches, 0);
  assert.equal(c.payables, '5100');
  assert.ok(BigInt(c.shifts.opening_cash) > 0n && BigInt(c.orders) > 0n);
  assert.ok(report.sourceUnchanged);
}

async function state(db, track) {
  return globalTx(db, async (tx) => {
    const digest = {};
    for (const { table } of await catalog(tx, track))
      digest[table] = (
        await tx.queryOne(
          "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY to_jsonb(r)::text)) AS h FROM " +
            quote(table) +
            ' r',
        )
      ).h;
    const sequences = {};
    for (const { sequencename: name } of await tx.queryMany(
      'SELECT sequencename FROM pg_sequences WHERE schemaname=current_schema()',
    ))
      sequences[name] = await tx.queryOne('SELECT last_value,is_called FROM ' + quote(name));
    return { digest, sequences };
  });
}
module.exports = {
  tracks,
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
};
