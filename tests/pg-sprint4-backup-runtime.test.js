'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes, createHash } = require('node:crypto');
const { Pool } = require('pg');
const { createServer } = require('../server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { signToken } = require('../src/server/bll/security');
const { digest, tables } = require('../src/server/bll/pgBackupFormat');
const { documents } = require('../src/server/dal/pgBackup');
const { formatVnDate } = require('../src/server/dal/pgCodecs');

const token = (sub) => signToken({ sub, tv: 1 }).token;
const backup = '/api/system/backup',
  restore = '/api/system/restore';
const marker = randomBytes(24).toString('hex');
const testPath = String.fromCharCode(81, 58, 92) + 'fixture' + String.fromCharCode(92) + 'private';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const globalTx = (db, fn) => withBranchScope(db, { global: true }, fn);

async function start(server, servers) {
  servers.push(server);
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return async (path, sub, body, status = 200) => {
    const resp = await fetch('http://127.0.0.1:' + server.address().port + path, {
      headers: { Authorization: 'Bearer ' + token(sub), 'Content-Type': 'application/json' },
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const json = await resp.json();
    assert.equal(resp.status, status, path + ' ' + (json.error?.code || resp.status));
    return json;
  };
}

// Use the real Sprint 2-4A ledgers, including complete trade history, plus
// high identifiers that cannot be reached by the fresh database sequences.
async function seed(db) {
  await globalTx(db, async (tx) => {
    await tx.execute(`INSERT INTO roles(code,display_name,short_name) VALUES('ADMIN','Admin','Admin');
      INSERT INTO permissions(code,module) VALUES('BACKUP_MANAGE','system');
      INSERT INTO role_permissions VALUES ('ADMIN','BACKUP_MANAGE'),('MANAGER','BACKUP_MANAGE');
      INSERT INTO users(id,username,full_name,role_code,password_hash,created_at,updated_at)
      VALUES ('BK-M','bk-m','Manager','MANAGER','disabled',now(),now()),('BK-H','bk-h','Historical','MANAGER','disabled',now(),now());
      INSERT INTO cashier_shifts(id,cashier_id,opened_at,status,closed_at)
        VALUES('CA90001','BK-M',now(),'DaDong',now());
      INSERT INTO orders(id,cashier_id,shift_id,subtotal,total_amount,payment_method,created_at)
        VALUES('HD90001','BK-M','CA90001',100,100,'CASH','2026-12-12T00:00:00.123456+07:00');
      INSERT INTO order_payments(id,order_id,method,amount,received_amount,change_amount,created_at)
        VALUES(97001,'HD90001','CASH',100,100,0,now());
      INSERT INTO returns(id,order_id,created_by,reason,created_at,status)
        VALUES('TH90001','HD90001','BK-M','fixture',now(),'TuChoi');
      INSERT INTO stock_transfers(id,source_branch_id,destination_branch_id,status,created_by,created_at)
        VALUES('STO-090001','CN01','CN02','Draft','BK-M',now());
      INSERT INTO purchases(id,supplier_id,created_by,status,created_at)
        VALUES ('BK-OLD','OPS','BK-M','Confirmed',now()),('BK-NEW','OPS','BK-M','DaThongNhat',now());
      INSERT INTO purchase_items(id,purchase_id,product_id,qty,unit_cost,expiry_date)
        VALUES(97001,'BK-NEW','OPS-GRN',1,2002,'2099-11-30');
      INSERT INTO purchase_receipts(id,purchase_id,supplier_id,received_by,created_at,status)
        VALUES('GRN90001','BK-OLD','OPS','BK-M',now(),'DaDuyet');
      INSERT INTO supplier_payables(id,supplier_id,purchase_id,receipt_id,total_amount,balance_amount,due_date,created_at,updated_at)
        VALUES('CNCC90001','OPS','BK-OLD','GRN90001',100,100,'2099-11-30',now(),now());
      -- The catalog probe seeds seven CN02 units for P1 without a lot. Complete the restore fixture.
      INSERT INTO product_batches(id,batch_code,product_id,branch_id,initial_qty,qty_remaining,created_at)
        VALUES('BK-CN02-P1','BK-CN02-P1','P1','CN02',7,7,now());
      UPDATE products SET cost_price=1234.5678 WHERE id='P2';
      DELETE FROM pos_exception_logs`);
    await tx.execute(
      `INSERT INTO users(id,username,full_name,role_code,password_hash,supervisor_pin_hash,created_at,updated_at)
      VALUES('BK-A','bk-a','Admin','ADMIN',$1,$1,now(),now())`,
      [marker],
    );
    await tx.execute(
      `INSERT INTO audit_logs(id,actor_username,actor_role,actor_name,action,entity_type,detail,after_json,created_at)
      VALUES('bk-log','bk-a','ADMIN','Admin','FIXTURE','Test',$1,$2,now())`,
      [testPath, JSON.stringify({ nested: { apiKey: marker } })],
    );
  });
}

async function state(db) {
  return globalTx(db, async (tx) => {
    const rows = {};
    for (const name of tables.keys()) {
      rows[name] = (
        await tx.queryOne(
          "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY to_jsonb(r)::text)) AS h FROM " +
            name +
            ' r',
        )
      ).h;
    }
    const sequences = {};
    for (const { sequencename: name } of await tx.queryMany(
      'SELECT sequencename FROM pg_sequences WHERE schemaname=current_schema() ORDER BY sequencename',
    )) {
      assert.match(name, /^[a-z_]+$/);
      sequences[name] = await tx.queryOne('SELECT last_value,is_called FROM ' + name);
    }
    return { rows, sequences };
  });
}

async function verifySequences(db) {
  const identity =
    await db.queryMany(`SELECT table_name AS tab,column_name AS col,pg_get_serial_sequence(table_name,column_name) AS seq
    FROM information_schema.columns WHERE table_schema=current_schema() AND is_identity='YES'`);
  assert.equal(identity.length, 14);
  const seq = (await state(db)).sequences;
  assert.equal(Object.keys(seq).length, 20);
  await globalTx(db, async (tx) => {
    for (const { tab, col, seq: name } of identity) {
      assert.ok(tables.has(tab));
      assert.equal(col, 'id');
      const { high } = await tx.queryOne('SELECT max(id) AS high FROM ' + tab);
      assert.deepEqual(seq[name.split('.').at(-1)], {
        last_value: high || '1',
        is_called: high !== null,
      });
    }
    for (const [, , name] of documents)
      assert.deepEqual(seq[name], { last_value: '90001', is_called: true });
  });
}

test(
  'S4-P5..P8 snapshot, restore, failure atomicity and API parity',
  { timeout: 120000 },
  async () => {
    const db = createAsyncAdapter({
      engine: 'postgres',
      pool: new Pool({
        host: 'postgres',
        database: 'retailflow_erp',
        user: 'retailflow_erp_app',
        password: process.env.ERP_PASSWORD,
        max: 6,
        connectionTimeoutMillis: 3000,
      }),
    });
    const servers = [];
    try {
      await seed(db);
      let race = true,
        fault = false,
        lockCount = 0,
        resets = 0;
      const trace = [];
      const instrumented = {
        ...db,
        transaction: (fn, opts) =>
          db.transaction(async (tx) => {
            const wrapped = {
              ...tx,
              async queryMany(sql, args) {
                const rows = await tx.queryMany(sql, args);
                if (race && sql.includes('FROM "categories" ORDER BY')) {
                  race = false;
                  const settings =
                    await tx.queryOne(`SELECT current_setting('transaction_isolation') AS isolation,
            current_setting('transaction_read_only') AS ro,current_setting('app.scope_mode') AS scope`);
                  assert.deepEqual(settings, {
                    isolation: 'repeatable read',
                    ro: 'on',
                    scope: 'global',
                  });
                  await db.execute(
                    "UPDATE categories SET name='post-snapshot' WHERE code='OPS'; UPDATE products SET name='post-snapshot' WHERE id='OPS-GRN'",
                  );
                }
                return rows;
              },
              async execute(sql, args) {
                if (sql.startsWith('LOCK TABLE')) lockCount++;
                return tx.execute(sql, args);
              },
              async queryOne(sql, args) {
                const row = await tx.queryOne(sql, args);
                if (sql.startsWith('SELECT setval(') && fault && ++resets === 20)
                  await tx.execute('SELECT 1/0');
                return row;
              },
            };
            try {
              return await fn(wrapped);
            } catch (error) {
              trace.push(error.code);
              console.log('Fixture rollback', error.code || error.name);
              throw error;
            }
          }, opts),
      };
      const pg = await start(
        createServer({
          db: instrumented,
          b2bRuntime: { autoStart: false },
          b2b: { partnerId: 'S4', secret: marker, url: 'http://gateway' },
        }),
        servers,
      );
      const admin = 'BK-A',
        manager = 'BK-M';
      const snap = await pg(backup, admin);
      assert.equal(race, false);
      assert.equal(Object.keys(snap.data).length, 64);
      assert.equal(snap.digest, digest(snap));
      assert.equal(snap.data.categories.find((r) => r.code === 'OPS').name, 'OPS');
      assert.equal(snap.data.products.find((r) => r.id === 'OPS-GRN').name, 'OPS-GRN');
      assert.equal(snap.data.products.find((r) => r.id === 'P2').cost_price, '1234.5678');
      assert.equal(snap.data.products.find((r) => r.id === 'OPS-GRN').has_expiry, 1);
      assert.equal(snap.data.purchaseItems.find((r) => r.id === 97001).expiry_date, '2099-11-30');
      const stamp = snap.data.orders.find((r) => r.id === 'HD90001').created_at;
      assert.equal(stamp, '2026-12-11T17:00:00.123456Z');
      assert.equal(formatVnDate(stamp), '2026-12-12');
      const json = JSON.stringify(snap);
      for (const needle of [
        marker,
        process.env.JWT_SECRET,
        process.env.ERP_PASSWORD,
        'password_hash',
        'supervisor_pin_hash',
        'private',
      ])
        assert.ok(!json.includes(needle), 'unsafe snapshot value');
      assert.doesNotMatch(json, /(?<!\w)[a-z]:[\\/]/i);
      assert.ok(
        snap.counts.b2bOutboxEvents > 0 &&
          snap.counts.b2bInboxEvents > 0 &&
          snap.counts.threeWayMatches > 0,
      );
      await globalTx(db, (tx) =>
        tx.execute(
          "DELETE FROM b2b_inbox_events; DELETE FROM debit_notes; UPDATE products SET cost_price=0 WHERE id='P2'",
        ),
      );
      const before = await state(db);
      const invalid = structuredClone(snap);
      invalid.data.products[0].name = 'changed';
      assert.equal((await pg(restore, admin, invalid, 400)).error.code, 'INVALID_BACKUP_DIGEST');
      const unknown = { ...snap, schemaVersion: 'future' };
      unknown.digest = digest(unknown);
      assert.equal((await pg(restore, admin, unknown, 400)).error.code, 'INVALID_BACKUP_VERSION');
      const drift = structuredClone(snap);
      const row = drift.data.stockMovements.at(-1);
      for (const change of [
        { delta: row.delta + 1 },
        { stock_before: -1, delta: 1, stock_after: 0 },
        { stock_before: '9007199254740993', delta: 0, stock_after: '9007199254740992' },
      ]) {
        Object.assign(row, change);
        drift.digest = digest(drift);
        assert.equal((await pg(restore, admin, drift, 400)).error.code, 'INVALID_BACKUP_INVARIANT');
      }
      for (const alter of [
        (d) => { d.products.find((p) => p.id === 'P2').stock_qty++; },
        (d) => { d.branchInventory.find((r) => r.branch_id === 'CN02' && r.product_id === 'P1').stock_qty++; },
        (d) => { d.customers.find((r) => r.id === 'S3').loyalty_points++; },
        (d) => { d.shiftOfflineAdjustments[0].amount++; },
      ]) {
        const invalidLedger = structuredClone(snap);
        alter(invalidLedger.data);
        invalidLedger.digest = digest(invalidLedger);
        assert.equal((await pg(restore, admin, invalidLedger, 400)).error.code, 'INVALID_BACKUP_INVARIANT');
      }
      assert.equal(lockCount, 0);
      assert.deepEqual(await state(db), before);
      const wrong = structuredClone(snap);
      wrong.data.returnItems[0].return_id = 'missing-parent';
      wrong.digest = digest(wrong);
      assert.equal((await pg(restore, admin, wrong, 400)).error.code, 'INVALID_BACKUP_FK');
      assert.ok(trace.includes('23503'));
      assert.deepEqual(await state(db), before);
      fault = true;
      assert.equal((await pg(restore, admin, snap, 400)).error.code, 'INVALID_BACKUP_ROW');
      fault = false;
      assert.ok(trace.includes('22012'));
      assert.equal(resets, 20);
      assert.deepEqual(await state(db), before);
      const leased = await globalTx(db, (tx) =>
        tx.queryOne(`UPDATE b2b_outbox_events
      SET status='IN_PROGRESS',lease_owner='live-worker',lease_expires_at=now()+interval '1 minute'
      WHERE event_id=(SELECT min(event_id) FROM b2b_outbox_events WHERE status='DELIVERED') RETURNING event_id`),
      );
      const active = await state(db);
      assert.equal((await pg(restore, admin, snap, 409)).error.code, 'B2B_DELIVERY_ACTIVE');
      assert.deepEqual(await state(db), active);
      await globalTx(db, (tx) =>
        tx.execute(
          "UPDATE b2b_outbox_events SET lease_expires_at=now()-interval '1 second' WHERE event_id=$1",
          [leased.event_id],
        ),
      );
      console.log(
        'S4-P7 digest/version 400 before lock, FK 23503, fault after 20 setval 22012, active lease 409: 64 tables and 20 sequences unchanged, leaks 0',
      );
      const restored = await pg(restore, admin, snap);
      assert.deepEqual(restored.counts, snap.counts);
      const again = await pg(backup, admin);
      assert.deepEqual(again.counts, snap.counts);
      for (const key of Object.keys(snap.data))
        assert.equal(hash(again.data[key]), hash(snap.data[key]), key);
      assert.equal(
        (
          await globalTx(db, (tx) =>
            tx.queryOne(
              "SELECT password_hash=$1 AND supervisor_pin_hash=$1 AS ok FROM users WHERE id='BK-A'",
              [marker],
            ),
          )
        ).ok,
        true,
      );
      assert.equal(
        (
          await db.queryOne(
            'SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relrowsecurity AND NOT relforcerowsecurity',
          )
        ).n,
        0,
      );
      assert.equal(
        (
          await db.queryOne(
            'SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relrowsecurity AND relforcerowsecurity',
          )
        ).n,
        47,
      );
      console.log(
        'S4-P5 repeatable read, read-only, global, concurrent writer excluded; 64/64 roundtrip',
        restored.totalRows,
        'rows, timestamp',
        stamp,
      );
      // Nested business operations need the adapter's original transaction handles.
      instrumented.transaction = db.transaction;
      await verifySequences(db);
      const first = await globalTx(db, (tx) =>
        tx.queryOne(
          "INSERT INTO pos_exception_logs(type,actor_id,created_at) VALUES('CART_CLEAR','BK-M',now()) RETURNING id",
        ),
      );
      assert.equal(first.id, '1');
      const shift = await pg('/api/shifts/open', manager, { openingCash: 50000 }, 201);
      assert.equal((shift.item || shift).id, 'CA90002');
      const sale = await pg(
        '/api/pos/checkout',
        manager,
        { items: [{ productId: 'OPS-GRN', qty: 1 }], cashReceived: 50000 },
        201,
      );
      assert.equal((sale.item || sale).id, 'HD90002');
      const grn = await pg(
        '/api/grns',
        manager,
        {
          purchaseId: 'BK-NEW',
          items: [
            { productId: 'OPS-GRN', receivedQty: 1, unitCost: 2002, expiryDate: '2099-11-30' },
          ],
        },
        201,
      );
      assert.equal(grn.item.id, 'GRN90002');
      await pg('/api/grns/GRN90002/confirm', 'OPS-A', {});
      const ledger = await globalTx(db, (tx) =>
        tx.queryOne(`SELECT (SELECT id FROM supplier_payables WHERE receipt_id='GRN90002') AS payable,
      (SELECT id FROM order_payments WHERE order_id='HD90002') AS payment`),
      );
      assert.deepEqual(ledger, { payable: 'CNCC90002', payment: '97002' });
      const po = await pg(
        '/api/purchases',
        'S4-A',
        {
          supplierId: 'S4',
          items: [{ productId: 'S4', qty: 3, unitCost: 1000, expiryDate: '2099-02-01' }],
        },
        201,
      );
      const sent = await pg('/api/purchases/' + po.item.id + '/send', 'S4-A', {});
      const events = await pg('/api/b2b/outbox', 'S4-A');
      assert.equal(
        events.items.filter(
          (r) => r.correlationId === sent.item.b2b.correlationId && r.status === 'PENDING',
        ).length,
        1,
      );
      console.log(
        'S4-P6 14 identities + 6 documents, empty ID=1, CA90002 HD90002 GRN90002 CNCC90002 payment=97002, one B2B event',
      );
      const sqlite = await start(
        createServer({ dbPath: ':memory:', b2bRuntime: { autoStart: false } }),
        servers,
      );
      for (const [api, owner, user] of [
        [pg, admin, manager],
        [sqlite, 'NV001', 'NV002'],
      ]) {
        await api(backup, user, undefined, 403);
        await api(restore, user, {}, 403);
        const saved = await api(backup, owner);
        for (const key of [
          'schemaVersion',
          'exportedAt',
          'exportedBy',
          'counts',
          'storeConfig',
          'userStubs',
          'data',
        ])
          assert.ok(Object.hasOwn(saved, key));
        if (api === pg) await globalTx(db, (tx) => tx.execute("DELETE FROM users WHERE id='BK-H'"));
        const response = await api(restore, owner, saved);
        if (api === pg)
          assert.deepEqual(
            await globalTx(db, (tx) =>
              tx.queryOne(
                "SELECT status,supervisor_pin_hash IS NULL AS disabled FROM users WHERE id='BK-H'",
              ),
            ),
            { status: 'LOCKED', disabled: true },
          );
        assert.deepEqual(Object.keys(response).sort(), [
          'counts',
          'restoredAt',
          'storeConfig',
          'totalRows',
        ]);
        assert.equal(response.counts.products, saved.counts.products);
        assert.ok((await api('/api/products', user)).items.length);
        const [supplierId, productId, unitCost, writer] =
          api === pg ? ['S4', 'S4', 1000, 'S4-A'] : ['NCC003', 'SP006', 46000, 'NV002'];
        const write = await api(
          '/api/purchases',
          writer,
          { supplierId, items: [{ productId, qty: 3, unitCost, expiryDate: '2099-02-01' }] },
          201,
        );
        const fresh = await api(backup, owner);
        assert.equal(fresh.counts.products, saved.counts.products);
        assert.equal(fresh.counts.purchases, saved.counts.purchases + 1);
        assert.ok(fresh.data.purchases.some((row) => row.id === write.item.id));
      }
      console.log(
        'S4-P8 PostgreSQL and SQLite HTTP 403/403 non-admin, 200/200 admin, read, write 201 and second backup OK',
      );
    } finally {
      for (const server of servers) {
        await server.b2bTransport.stop();
        if (server.listening) await new Promise((ok) => server.close(ok));
        if (server.db !== db) server.db.close();
      }
      await db.close();
    }
  },
);
