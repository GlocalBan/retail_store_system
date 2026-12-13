'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { client } = require('./b2b-lifecycle.cjs');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { signToken } = require('../src/server/bll/security');
const { quote } = require('../src/server/dal/pgBackup');
const { migratePostgres } = require('../src/server/dal/pgMigrator');

const {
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
} = require('./pg-sprint5-fixtures.cjs');

async function continuity(db) {
  const hidden = await db.erp.queryOne(`SELECT (SELECT count(*)::int FROM orders) AS orders,
    (SELECT count(*)::int FROM product_batches) AS lots,
    (SELECT count(*)::int FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relrowsecurity AND relforcerowsecurity) AS forced`);
  assert.deepEqual(hidden, { orders: 0, lots: 0, forced: 47 });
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
      'S5-P2 FORCE RLS 47, unset orders=0 lots=0, empty ID=1, HTTP 201 CA90002 HD90002 TH90002 STO-090002 GRN90002, confirm=200 CNCC90002 payment=97002 B2B DELIVERED=1',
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
        assert.equal(preview[track].order.filter(t => t === 'b2b_connections').length, 1);
        assert.equal(preview[track].order.filter(t => t !== 'b2b_connections').length, track === 'erp' ? 64 : 7);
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
        'S5-P1 65/65 ERP + 8/8 Gateway counts and SHA-256 match, verify-only unchanged, source 6/6, identities 14+0, document sequences 6',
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
        'S5-P3 dry-run 0 tables, non-empty exit 1 unchanged, Gateway SQLSTATE 23514 rollback 73 tables and 20 sequences, replace OK',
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
