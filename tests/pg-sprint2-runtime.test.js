'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');
const { DatabaseSync } = require('node:sqlite');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { migratePostgres } = require('../src/server/dal/pgMigrator');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { openDatabase } = require('../src/server/dal/database');
const { GatewayStore } = require('../services/supplier-gateway/store');
const { readinessProbe } = require('../src/server/b2b/runtime');

function connect(track) {
  return createAsyncAdapter({
    engine: 'postgres',
    pool: new Pool({
      host: 'postgres',
      database: 'retailflow_' + track,
      user: 'retailflow_' + track + '_app',
      password: process.env[track.toUpperCase() + '_PASSWORD'],
      max: 1,
      connectionTimeoutMillis: 5000,
    }),
  });
}

test('concurrent migrations serialize and match the actual initialized SQLite catalogs', async () => {
  for (const track of ['erp', 'gateway']) {
    const sqlite = track === 'erp' ? openDatabase(':memory:') : new DatabaseSync(':memory:');
    const first = connect(track);
    const second = connect(track);
    try {
      if (track === 'gateway')
        new GatewayStore(sqlite, {
          partnerId: 'ERP',
          secret: require('node:crypto').randomBytes(32).toString('hex'),
          url: 'http://erp',
        });
      readinessProbe(sqlite, {});
      const migrated = await Promise.all([
        migratePostgres(first, track),
        migratePostgres(second, track),
      ]);
      const wave = track === 'erp' ? '007_wave2a_connections.sql' : '004_wave2a_connections.sql';
      assert.equal(migrated.flat().filter(name => name === wave).length, 1);
      const audit = '008_audit_branch.sql';
      assert.equal(migrated.flat().filter(name => name === audit).length, track === 'erp' ? 1 : 0);
      const applied = migrated.map(files => files.filter(name => name !== wave && name !== audit));
      const perf = '006_perf_indexes.sql';
      assert.deepEqual(applied.map(v => v.length).sort(), [0, track === 'erp' ? 7 : 3]);
      assert.equal(applied.flat().filter(name => name === perf).length, track === 'erp' ? 1 : 0);
      // Preserve the exact count and ordering checks for the original migrations.
      const versions = applied.map(v => v.filter(name => name !== perf));
      const leaseMigration = track === 'erp' ? '005_b2b_leases_and_restore.sql' : '003_gateway_leases_and_indexes.sql';
      assert.deepEqual(versions.map((v) => v.length).sort(), [0, track === 'erp' ? 6 : 3]);
      assert.deepEqual(versions.map((v) => v.filter(name => name !== leaseMigration).length).sort(),
        [0, track === 'erp' ? 5 : 2]);
      assert.equal(versions.flat().filter(name => name === leaseMigration).length, 1);
      if (track === 'erp') {
        assert.ok(versions.flat().includes('004_write_policies_and_sequences.sql'));
        assert.ok(versions.flat().includes('005_receipt_payable_sequence.sql'));
      }
      assert.deepEqual(await migratePostgres(first, track), []);
      const expected = sqlite
        .prepare(
          `SELECT t.name AS tab, c.name AS col FROM sqlite_schema t, pragma_table_info(t.name) c
        WHERE t.type='table' AND t.name NOT LIKE 'sqlite_%' ORDER BY t.name, c.name`,
        )
        .all()
        .map((r) => [r.tab, r.col]);
      const actual = (
        await first.queryMany(`SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema=current_schema() AND table_name <> 'schema_migrations'`)
      ).map((r) => [r.table_name, r.column_name]);
      // Require every original SQLite column plus exactly the PG worker's two fencing fields.
      expected.push(['b2b_outbox_events', 'lease_owner'], ['b2b_outbox_events', 'lease_expires_at']);
      assert.deepEqual(actual.sort(), expected.sort());
      const count = new Set(actual.map((r) => r[0])).size;
      assert.equal(actual.filter(([table]) => table === 'b2b_connections').length, 12);
      assert.equal(count - 1, track === 'erp' ? 64 : 7);
      console.log(track, count, 'tables', actual.length, 'columns; repeat migrations 0');
    } finally {
      sqlite.close();
      await Promise.all([first.close(), second.close()]);
    }
  }
});

test('forced owner policies isolate one reused backend and survive a failed enrichment savepoint', async () => {
  const db = connect('erp');
  const pid = (tx) => tx.queryOne('SELECT pg_backend_pid() AS pid').then((r) => r.pid);
  const branches = (tx) =>
    tx
      .queryMany('SELECT branch_id FROM registers ORDER BY branch_id')
      .then((rows) => rows.map((r) => r.branch_id));
  try {
    const flags = await db.queryOne(
      "SELECT relrowsecurity, relforcerowsecurity, relowner=current_user::regrole AS owner FROM pg_class WHERE oid='registers'::regclass",
    );
    assert.deepEqual(flags, { relrowsecurity: true, relforcerowsecurity: true, owner: true });
    await withBranchScope(db, { global: true }, async (tx) => {
      for (const id of ['R-A', 'R-B']) {
        await tx.execute(
          "INSERT INTO branches (id,name,address,created_at) VALUES ($1,$1,'',now())",
          [id],
        );
        await tx.execute(
          "INSERT INTO registers (id,branch_id,code,name) VALUES ($1,$1,'POS-01','POS')",
          [id],
        );
      }
    });
    const backend = await pid(db);
    assert.deepEqual(await branches(db), []);
    for (const id of ['R-A', 'R-B']) {
      await withBranchScope(db, { branchId: id }, async (tx) => {
        assert.equal(await pid(tx), backend);
        await assert.rejects(
          tx.transaction((child) => child.queryOne('SELECT 1/0'), { savepoint: true }),
          { code: '22012' },
        );
        assert.deepEqual(await branches(tx), [id]);
      });
    }
    assert.deepEqual(await branches(db), []);
    assert.deepEqual(await withBranchScope(db, { global: true }, branches), ['R-A', 'R-B']);
    console.log(
      'owner FORCE RLS, pid',
      backend,
      '[] -> [R-A] -> [R-B] -> [] -> global [R-A,R-B]; savepoint recovered',
    );
  } finally {
    await db.close();
  }
});

test('real JWT catalog GETs agree on SQLite and PostgreSQL, including literal Vietnamese search', async () => {
  const { createServer } = require('../server');
  const { openStorage } = require('../src/server/dal/dbAdapter');
  const { signToken } = require('../src/server/bll/security');
  const source = openDatabase(':memory:');
  const sqlite = openStorage(':memory:');
  try {
    for (const { sql } of source
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      )
      .all())
      sqlite.exec(sql);
  } finally {
    source.close();
  }
  const db = connect('erp');
  const servers = [];
  const before = '2026-12-10T16:59:59.999Z',
    after = '2026-12-10T17:00:00.000Z';
  const oldClient = process.env.DB_CLIENT,
    oldUrl = process.env.DATABASE_URL;
  try {
    await withBranchScope(db, { global: true }, async (tx) => {
      async function insert(table, data) {
        const cols = Object.keys(data).join(','),
          values = Object.values(data);
        sqlite
          .prepare(`INSERT INTO ${table} (${cols}) VALUES (${values.map(() => '?')})`)
          .run(...values);
        await tx.execute(
          `INSERT INTO ${table} (${cols}) VALUES (${values.map((_, i) => '$' + (i + 1))})`,
          values,
        );
      }
      await insert('branches', {
        id: 'CN01',
        code: 'CN01',
        name: 'Main',
        address: 'VN',
        created_at: before,
      });
      await insert('registers', { id: 'POS-01', branch_id: 'CN01', code: 'POS-01', name: 'POS' });
      await insert('branches', {
        id: 'CN02',
        code: 'CN02',
        name: 'Second',
        address: 'VN',
        created_at: before,
      });
      await insert('registers', { id: 'CN02-POS', branch_id: 'CN02', code: 'POS-01', name: 'POS' });
      await insert('roles', { code: 'MANAGER', display_name: 'Manager', short_name: 'M' });
      await insert('users', {
        id: 'reader',
        username: 'reader',
        password_hash: 'disabled',
        full_name: 'Reader',
        role_code: 'MANAGER',
        created_at: before,
        updated_at: after,
      });
      for (const code of ['PRODUCT_VIEW', 'SUPPLIER_VIEW', 'INVENTORY_VIEW', 'PRODUCT_COST_VIEW']) {
        await insert('permissions', { code, module: 'catalog' });
        await insert('role_permissions', { role_code: 'MANAGER', permission_code: code });
      }
      await insert('categories', { code: 'CAT', name: 'Đồ uống', created_at: before });
      await insert('units', { code: 'EA', name: 'Hộp', created_at: before });
      await insert('suppliers', { id: 'SUP', name: 'Nhà cung cấp', created_at: after });
      for (const [id, name] of [
        ['P1', 'SỮA%_ĐẶC'],
        ['P2', 'SỮAXYĐẶC'],
      ]) {
        await insert('products', {
          id,
          sku: id,
          barcode: id,
          name,
          category_code: 'CAT',
          unit_code: 'EA',
          supplier_id: 'SUP',
          sale_price: 27000,
          cost_price: 20501,
          stock_qty: 3,
          created_at: before,
          updated_at: after,
        });
        await insert('product_units', {
          product_id: id,
          unit_code: 'EA',
          unit_name: 'Hộp',
          sale_price: 27000,
          conversion_factor: 1,
        });
        await insert('product_batches', {
          id: 'L' + id,
          batch_code: 'LOT' + id,
          product_id: id,
          initial_qty: 3,
          qty_remaining: 3,
          unit_cost: 20501,
          expiry_date: '2099-01-01',
          created_at: after,
        });
      }
      for (const [id, created_at] of [
        ['M1', before],
        ['M2', after],
      ]) {
        await insert('stock_movements', {
          id,
          product_id: 'P1',
          stock_before: 2,
          delta: 1,
          stock_after: 3,
          doc_type: 'OPEN',
          doc_id: id,
          actor_name: 'Reader',
          created_at,
        });
      }
      await insert('branch_inventory', {
        branch_id: 'CN02',
        product_id: 'P1',
        stock_qty: 7,
        cost_price: 511,
      });
    });
    servers.push(createServer({ db: sqlite, b2bRuntime: { autoStart: false } }));
    process.env.DB_CLIENT = 'postgres';
    process.env.DATABASE_URL =
      'postgresql://retailflow_erp_app:' + process.env.ERP_PASSWORD + '@postgres/retailflow_erp';
    servers.push(createServer());
    const urls = [];
    for (const server of servers) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      urls.push('http://127.0.0.1:' + server.address().port);
    }
    const { token, jti } = signToken({ sub: 'reader', tv: 1 });
    const get = (url, path, headers) =>
      fetch(url + path, { headers, signal: AbortSignal.timeout(5000) });
    for (const path of [
      '/api/products',
      '/api/products/P1',
      '/api/categories',
      '/api/units',
      '/api/suppliers',
      '/api/suppliers/SUP/history',
      '/api/batches',
      '/api/batches/near-expiry',
      '/api/stock-movements?fromDate=2026-12-11&toDate=2026-12-11',
      '/api/products?search=' + encodeURIComponent('sữa%_đặc'),
    ]) {
      const [local, pg] = await Promise.all(
        urls.map((url) => get(url, path, { Authorization: 'Bearer ' + token })),
      );
      const a = await local.json(),
        b = await pg.json();
      assert.equal(local.status, 200, JSON.stringify(a));
      assert.equal(pg.status, 200, JSON.stringify(b));
      assert.deepEqual(b, a, path);
      if (path.includes('search='))
        assert.deepEqual(
          b.items.map((r) => r.id),
          ['P1'],
        );
      if (path.includes('fromDate='))
        assert.deepEqual(
          b.items.map((r) => r.id),
          ['M2'],
        );
      console.log('HTTP 200 identical JSON', path);
    }
    const pg = urls[1],
      headers = { Authorization: 'Bearer ' + token };
    // Exercise the actual optional enrichment path, not just the adapter primitive.
    await db.execute('ALTER TABLE promotions RENAME TO fixture_unavailable_promotions');
    try {
      const response = await get(pg, '/api/products', headers);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).items.length, 2);
    } finally {
      await db.execute('ALTER TABLE fixture_unavailable_promotions RENAME TO promotions');
    }
    await db.execute("UPDATE products SET cost_price=12345678901234.5678 WHERE id='P1'");
    const precise = await (await get(pg, '/api/products/P1', headers)).json();
    assert.equal(precise.item.costPrice, '12345678901234.5678');
    assert.equal(precise.item.inventoryValue, '37037036703703.7034');
    assert.equal((await get(pg, '/api/products', {})).status, 401);
    assert.equal(
      (await get(pg, '/api/products', { ...headers, 'x-branch-id': 'R-B' })).status,
      403,
    );
    assert.equal(
      (await get(pg, '/api/products', { ...headers, 'x-register-id': 'other' })).status,
      403,
    );
    await withBranchScope(db, { global: true }, (tx) =>
      tx.execute("UPDATE users SET is_hq=true WHERE id='reader'"),
    );
    sqlite.prepare("UPDATE users SET is_hq=1 WHERE id='reader'").run();
    const switched = { ...headers, 'x-branch-id': 'CN02' };
    const pair = await Promise.all(
      urls.map(async (url) => {
        const response = await get(url, '/api/products', switched);
        assert.equal(response.status, 200);
        return response.json();
      }),
    );
    assert.deepEqual(pair[0], pair[1]);
    assert.deepEqual(
      pair[1].items.map((item) => item.stockQty),
      [7, 0],
    );
    await db.execute("DELETE FROM role_permissions WHERE permission_code='SUPPLIER_VIEW'");
    assert.equal((await get(pg, '/api/suppliers', headers)).status, 403);
    await db.execute(
      "INSERT INTO revoked_tokens (jti,user_id,revoked_at,expires_at) VALUES ($1,'reader',now(),now())",
      [jti],
    );
    assert.equal((await get(pg, '/api/products', headers)).status, 401);
  } finally {
    for (const server of servers)
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    if (servers[1]) await servers[1].db.close();
    if (oldClient === undefined) delete process.env.DB_CLIENT;
    else process.env.DB_CLIENT = oldClient;
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    sqlite.close();
    await db.close();
  }
});
