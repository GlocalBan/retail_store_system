'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { client, runLifecycle } = require('./b2b-lifecycle.cjs');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { signToken } = require('../src/server/bll/security');
const { catalog, quote } = require('../src/server/dal/pgBackup');
const { migratePostgres } = require('../src/server/dal/pgMigrator');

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
    assert.equal(Object.keys(result.tables).length, track === 'erp' ? 64 : 7);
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
async function continuity(db) {
  const hidden = await db.erp.queryOne(`SELECT (SELECT count(*)::int FROM orders) AS orders,
    (SELECT count(*)::int FROM product_batches) AS lots,
    (SELECT count(*)::int FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relrowsecurity AND relforcerowsecurity) AS forced`);
  assert.deepEqual(hidden, { orders: 0, lots: 0, forced: 46 });
  await globalTx(db.erp, async (tx) => {
    assert.deepEqual(
      await tx.queryOne(
        `SELECT note, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS utc FROM orders WHERE id='HD90001'`,
      ),
      { note: 'Đơn thử 50%_Việt', utc: '2026-12-11 17:00:00.123456' },
    );
    assert.equal(
      (
        await tx.queryOne(
          "INSERT INTO pos_exception_logs(type,actor_id,created_at) VALUES('CART_CLEAR','NV002',now()) RETURNING id",
        )
      ).id,
      '1',
    );
  });
  const servers = [];
  try {
    const gateway = await createSupplierGateway({
      engine: 'postgres',
      gatewayDatabaseUrl: urls.gateway,
      operatorPassword: password,
      b2b: { ...settings, url: 'http://retailflow-erp' },
      b2bRuntime: { autoStart: false },
    });
    servers.push(gateway);
    const remote = await listen(gateway);
    const erp = createServer({
      db: db.erp,
      b2b: { ...settings, url: 'http://supplier-gateway' },
      b2bRuntime: {
        autoStart: false,
        send: (_, init) => fetch(remote + '/api/b2b/webhooks', init),
      },
    });
    servers.push(erp);
    const api = client(await listen(erp));
    const post = async (path, body, status = 201, sub = 'NV002', branch = 'CN01') => {
      const result = await api('/api/' + path, {
        token: signToken({ sub, tv: 1 }).token,
        branch,
        body,
        status,
        method: 'POST',
      });
      return result.item || result;
    };
    assert.equal((await post('shifts/open', { openingCash: 100000 })).id, 'CA90002');
    const sale = await post('pos/checkout', {
      items: [{ productId: 'SP001', qty: 1 }],
      cashReceived: 1000000,
    });
    assert.equal(sale.id, 'HD90002');
    assert.equal(
      (
        await post('returns', {
          orderId: sale.id,
          items: [{ productId: 'SP001', qty: 1 }],
          reason: 'Trả tại quầy',
        })
      ).id,
      'TH90002',
    );
    const transfer = await post('stock-transfers', {
      destinationBranchId: 'CN02',
      items: [{ productId: 'SP001', quantity: 1 }],
    });
    assert.equal(transfer.id, 'STO-090002');
    const receipt = await post('grns', {
      purchaseId: 'S5-NEW',
      items: [{ productId: 'SP001', receivedQty: 1, unitCost: 27000, expiryDate: '2099-11-30' }],
    });
    assert.equal(receipt.id, 'GRN90002');
    await post('grns/' + receipt.id + '/confirm', {}, 200, 'S5-B');
    assert.deepEqual(
      await globalTx(db.erp, (tx) =>
        tx.queryOne(`SELECT
      (SELECT id FROM order_payments WHERE order_id='HD90002') AS payment,
      (SELECT id FROM supplier_payables WHERE receipt_id='GRN90002') AS payable,
      (SELECT count(*)::int FROM order_item_batches WHERE order_id='HD90002') AS allocations`),
      ),
      { payment: '97002', payable: 'CNCC90002', allocations: 1 },
    );
    const po = await post(
      'purchases',
      {
        supplierId: 'NCC003',
        items: [{ productId: 'SP006', qty: 6, unitCost: 1000, expiryDate: '2099-11-30' }],
      },
      201,
      'NV002',
      'CN02',
    );
    const sent = await post('purchases/' + po.id + '/send', {}, 200, 'NV002', 'CN02');
    await erp.b2bTransport.deliverBatch(10);
    const args = [sent.b2b.correlationId];
    assert.equal(
      (
        await db.gateway.queryOne(
          'SELECT count(*)::int AS n FROM gateway_orders WHERE correlation_id=$1',
          args,
        )
      ).n,
      1,
    );
    assert.equal(
      (
        await globalTx(db.erp, (tx) =>
          tx.queryOne('SELECT status FROM b2b_outbox_events WHERE correlation_id=$1', args),
        )
      ).status,
      'DELIVERED',
    );
    console.log(
      'S5-P2 FORCE RLS 46, unset orders=0 lots=0, empty ID=1, HTTP 201 CA90002 HD90002 TH90002 STO-090002 GRN90002, confirm=200 CNCC90002 payment=97002 B2B DELIVERED=1',
    );
  } finally {
    await stop(servers);
    for (const server of servers) if (server.db !== db.erp) await server.db.close();
  }
}

test(
  'S5-P1..P3 frozen SQLite pair, PostgreSQL tie-out, guarded retries and live continuity',
  { timeout: 180000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 's5-'));
    const files = { erp: join(root, 'erp.db'), gateway: join(root, 'gateway.db') };
    const servers = [],
      db = {};
    try {
      await source(files, servers);
      const before = filesAt(root);
      assert.equal(Object.keys(before).length, 6);
      for (const track of tracks)
        db[track] = createAsyncAdapter({ engine: 'postgres', connectionString: urls[track] });
      const preview = invoke(files, ['--dry-run']);
      for (const track of tracks) {
        assert.equal(preview[track].write, false);
        assert.equal(preview[track].order.length, track === 'erp' ? 64 : 7);
        assert.equal(
          (
            await db[track].queryOne(
              'SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=current_schema()',
            )
          ).n,
          0,
        );
      }
      // A non-empty second target alone must prevent committing even the ERP schema.
      await migratePostgres(db.gateway, 'gateway');
      await db.gateway.execute('INSERT INTO runtime_readiness VALUES(1,now())');
      const guarded = await state(db.gateway, 'gateway');
      assert.equal(invoke(files, [], 1).error, 'TARGET_NOT_EMPTY');
      assert.deepEqual(await state(db.gateway, 'gateway'), guarded);
      assert.equal((await db.erp.queryOne("SELECT to_regclass('users') AS tab")).tab, null);
      await db.gateway.execute('DELETE FROM runtime_readiness');
      const migrated = invoke(files, []);
      prove(migrated);
      assert.deepEqual(migrated.erp.sequences, { identities: 14, documents: 6 });
      assert.deepEqual(migrated.gateway.sequences, { identities: 0, documents: 0 });
      const snapshot = async () => Promise.all(tracks.map((track) => state(db[track], track)));
      const original = await snapshot();
      assert.equal(Object.keys(original[0].sequences).length, 20);
      assert.equal(Object.keys(original[1].sequences).length, 0);
      await globalTx(db.erp, async (tx) => {
        const identities = await tx.queryMany(`SELECT table_name AS tab,column_name AS col,
          pg_get_serial_sequence(table_name,column_name) AS seq FROM information_schema.columns
          WHERE table_schema=current_schema() AND is_identity='YES'`);
        assert.equal(identities.length, 14);
        for (const { tab, col, seq } of identities) {
          const { high } = await tx.queryOne(
            'SELECT max(' + quote(col) + ')::text AS high FROM ' + quote(tab),
          );
          assert.deepEqual(original[0].sequences[seq.split('.').at(-1)], {
            last_value: high ?? '1',
            is_called: high !== null,
          });
        }
      });
      for (const [name, seq] of Object.entries(original[0].sequences))
        if (name.endsWith('_doc_seq'))
          assert.deepEqual(seq, { last_value: '90001', is_called: true });
      const verified = invoke(files, ['--verify-only']);
      prove(verified);
      assert.deepEqual(await snapshot(), original);
      assert.deepEqual(filesAt(root), before);
      console.log(
        'S5-P1 64/64 ERP + 7/7 Gateway counts and SHA-256 match, verify-only unchanged, source 6/6, identities 14+0, document sequences 6',
        JSON.stringify(migrated.erp.controls.source),
        JSON.stringify(migrated.gateway.controls.source),
      );
      assert.equal(invoke(files, [], 1).error, 'TARGET_NOT_EMPTY');
      assert.deepEqual(await snapshot(), original);

      // Force a late Gateway failure after the ERP tables and sequences have been
      // replaced. Distinct sentinel values make an accidental partial commit visible.
      await globalTx(db.erp, (tx) =>
        tx.execute(
          "UPDATE products SET name='pre-rollback' WHERE id='SP001'; SELECT nextval('order_doc_seq')",
        ),
      );
      await db.gateway.execute(
        'UPDATE gateway_orders SET revision=revision+1; ALTER TABLE gateway_invoices ADD CONSTRAINT fixture_reject CHECK(false) NOT VALID',
      );
      const marked = await snapshot();
      assert.notDeepEqual(marked[0], original[0]);
      assert.notDeepEqual(marked[1], original[1]);
      try {
        const failed = invoke(files, ['--truncate-target'], 1);
        assert.equal(failed.sqlstate, '23514');
        assert.deepEqual(await snapshot(), marked);
      } finally {
        await db.gateway.execute('ALTER TABLE gateway_invoices DROP CONSTRAINT fixture_reject');
      }
      prove(invoke(files, ['--truncate-target']));
      assert.deepEqual(await snapshot(), original);
      assert.deepEqual(filesAt(root), before);
      console.log(
        'S5-P3 dry-run 0 tables, non-empty exit 1 unchanged, Gateway SQLSTATE 23514 rollback 71 tables and 20 sequences, replace OK',
      );
      await continuity(db);
      assert.deepEqual(filesAt(root), before);
    } finally {
      try {
        await stop(servers);
        for (const server of servers) server.db.close();
        await Promise.all(Object.values(db).map((adapter) => adapter.close()));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);
