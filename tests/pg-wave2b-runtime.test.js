'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { signToken } = require('../src/server/bll/security');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { migratePostgres, versionsMatch } = require('../src/server/dal/pgMigrator');
const { urls, globalTx, listen, stop } = require('./pg-sprint5-fixtures.cjs');

assert.match(process.env.PG_PROOF_PROJECT || '', /^rf-pg-test-[a-z0-9-]+$/);

async function checksums(db) {
  const { version, checksum } = await db.queryOne('SELECT version,checksum FROM schema_migrations ORDER BY version LIMIT 1');
  assert.match(checksum, /^[a-f0-9]{64}$/);
  const set = value => db.execute('UPDATE schema_migrations SET checksum=$1 WHERE version=$2', [value, version]);
  try {
    await set(null);
    assert.deepEqual(await migratePostgres(db, 'erp'), []);
    assert.equal(await versionsMatch(db, 'erp'), true);
    await set('0'.repeat(64));
    assert.equal(await versionsMatch(db, 'erp'), false);
    await assert.rejects(migratePostgres(db, 'erp'), /checksum mismatch/);
  } finally {
    await set(checksum);
  }
  assert.equal(await versionsMatch(db, 'erp'), true);
  console.log('W2B checksum backfill OK, mismatch rejected, restored OK');
}

async function audit(db, api) {
  await globalTx(db, tx => tx.execute(`INSERT INTO permissions(code,module) VALUES('AUDIT_LOG_VIEW','ops') ON CONFLICT DO NOTHING;
    INSERT INTO role_permissions VALUES('ADMIN','AUDIT_LOG_VIEW') ON CONFLICT DO NOTHING;
    INSERT INTO audit_logs(id,branch_id,actor_username,actor_name,actor_role,action,entity_type,entity_id,detail,created_at)
    SELECT 'W2B-'||n,CASE WHEN n=3 THEN 'CN02' ELSE 'CN01' END,'ops','Operator','ADMIN','W2B','PO','12','=1','2026-01-01T17:00:00Z'
    FROM generate_series(1,3) n`));
  assert.deepEqual(await db.queryMany("SELECT id FROM audit_logs WHERE action='W2B'"), []);
  assert.equal((await db.queryOne("SELECT relforcerowsecurity FROM pg_class WHERE oid='audit_logs'::regclass")).relforcerowsecurity, true);
  const filter = 'actor=OPS&action=W2B&search=oper&entityType=PO&entityId=12&fromDate=2026-01-02&toDate=2026-01-02';
  const list = await api('audit-logs?' + filter + '&page=2&limit=1', 200);
  assert.equal(list.total, 2);
  assert.deepEqual((await api('audit-logs?' + filter + '&offset=1&limit=2', 200)).items, list.items);
  assert.deepEqual(list.items.map(i => i.id), ['W2B-1']);
  assert.equal((await api('audit-logs?action=W2B&toDate=2026-01-01', 200)).total, 0);
  for (const bad of ['limit=101','page=0','limit=1.5','limit=1&limit=2']) await api('audit-logs?' + bad, 400);
  await api('audit-logs/export?format=json', 403, undefined, 'OPS-W');
  const csv = await api('audit-logs/export?format=csv&' + filter, 200);
  assert.ok(csv.includes('"\'=1"'));
  assert.ok(!csv.includes('W2B-3'));
  const other = await api('audit-logs/export?format=json&' + filter, 200, undefined, 'BK-A', 'CN02');
  assert.deepEqual(other.items.map(i => i.id), ['W2B-3']);
  console.log('W2B FORCE RLS unset=0 CN01=2 CN02=1 CSV/JSON=200 invalid=400 denied=403');
}

async function purchase(db, api) {
  await globalTx(db, tx => tx.execute(`INSERT INTO branch_suppliers VALUES('CN01','OPS') ON CONFLICT DO NOTHING;
    UPDATE products SET min_stock=100 WHERE id='OPS-GRN'`));
  const path = 'purchases/from-restock';
  const item = { productId: 'OPS-GRN', qty: 2, unitCost: 1, expiryDate: '2099-11-30' };
  const input = { supplierId: 'OPS', status: 'Confirmed', items: [item] };
  const state = () => globalTx(db, tx => tx.queryOne(`SELECT stock_qty,cost_price,
    (SELECT count(*) FROM supplier_payables) AS ap, (SELECT count(*) FROM b2b_outbox_events) AS events
    FROM products WHERE id='OPS-GRN'`));
  const before = await state();
  await api(path, 403, input, 'OPS-W');
  await api(path, 403, { ...input, branchId: 'CN02' });
  await api(path, 404, { ...input, supplierId: 'missing' });
  await api(path, 400, { ...input, items: [{ ...item, qty: -1 }] });
  const { id, status } = (await api(path, 201, input, 'OPS-A')).item;
  assert.equal(status, 'Draft');
  const row = await globalTx(db, tx => tx.queryOne(`SELECT p.status,p.branch_id,i.unit_cost,i.qty
    FROM purchases p JOIN purchase_items i ON i.purchase_id=p.id WHERE p.id=$1`, [id]));
  assert.equal(row.status, 'Draft');
  assert.equal(row.branch_id, 'CN01');
  assert.equal(Number(row.unit_cost), Math.round(Number(before.cost_price)));
  assert.equal(Number(row.qty), 2);
  assert.deepEqual(await state(), before);
  console.log('W2B PO=201 Draft stock/AP/outbox unchanged, invalid=400/403/404');
}

async function prune(db, api) {
  await globalTx(db, tx => tx.execute(`INSERT INTO revoked_tokens VALUES
    ('w2-old','OPS-W','1999-01-01','2000-01-01'),('w2-active','OPS-W',now(),'2099-01-01');
    INSERT INTO supervisor_overrides(token_hash,action,actor_id,supervisor_id,actor_token_version,supervisor_token_version,expires_at,branch_id)
    VALUES ('w2-old','CASH_DROP','OPS-W','OPS-A',1,1,'2000-01-01','CN01'),
           ('w2-active','CASH_DROP','OPS-W','OPS-A',1,1,'2099-01-01','CN01'),
           ('w2-other','CASH_DROP','OPS-W','OPS-A',1,1,'2000-01-01','CN02')`));
  const path = 'system/housekeeping';
  await api(path, 403, { dryRun: false }, 'OPS-A');
  await api(path, 400, { batchLimit: 201 });
  const preview = await api(path, 200, {});
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.deleted, { supervisor_overrides: 0, revoked_tokens: 0 });
  assert.ok(preview.expired.supervisor_overrides && preview.expired.revoked_tokens);
  const first = await api(path, 200, { batchLimit: 1, dryRun: false });
  assert.deepEqual(first.deleted, { supervisor_overrides: 1, revoked_tokens: 0 });
  const last = await api(path, 200, { batchLimit: 200, dryRun: false });
  assert.ok(last.deleted.revoked_tokens >= 1);
  assert.deepEqual((await api(path, 200, {})).counts, preview.counts);
  const remaining = await globalTx(db, tx => tx.queryMany(`SELECT jti AS id FROM revoked_tokens WHERE jti LIKE 'w2-%'
    UNION ALL SELECT token_hash FROM supervisor_overrides WHERE token_hash LIKE 'w2-%' ORDER BY id`));
  assert.deepEqual(remaining.map(r => r.id), ['w2-active','w2-active','w2-other']);
  console.log('W2B dryRun deleted=0 batchLimit=1 deleted=1 audit/outbox/inbox counts unchanged');
}

test('W2B live ERP after Wave 2A restore', { timeout: 90000 }, async () => {
  const db = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
  const servers = [];
  try {
    await checksums(db);
    const server = createServer({ db, b2bRuntime: { autoStart: false }, requestLogger: () => {} });
    servers.push(server);
    const base = await listen(server);
    async function api(path, status, body, sub = 'BK-A', branch = 'CN01') {
      const response = await fetch(base + '/api/' + path, {
        method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + signToken({ sub, tv: 1 }).token,
          'X-Branch-Id': branch, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = response.headers.get('content-type').includes('text/csv') ? await response.text() : await response.json();
      assert.equal(response.status, status, path + ' ' + (data.error?.code ?? response.status));
      return data;
    }
    await audit(db, api);
    await purchase(db, api);
    await prune(db, api);
  } finally {
    try { await stop(servers); } finally { await db.close(); }
  }
});
