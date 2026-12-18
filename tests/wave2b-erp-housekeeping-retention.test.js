'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { signToken } = require('../src/server/bll/security');
const { migratePostgres, versionsMatch } = require('../src/server/dal/pgMigrator');
const { csvCell } = require('../src/server/routes/auditApi');
const { cli, packages, planPackage, markChildren } = require('../scripts/release-retention.cjs');

async function fixture(t) {
  const server = createServer({ dbPath: ':memory:', b2bRuntime: { autoStart: false }, requestLogger: () => {} });
  t.after(async () => {
    try { await new Promise(done => server.close(done)); } finally { server.db.close(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  async function api(path, status, body, sub = 'NV001', branch = 'CN01') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + signToken({ sub, tv: 1 }).token,
        'X-Branch-Id': branch, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = response.headers.get('content-type').includes('text/csv') ? await response.text() : await response.json();
    assert.equal(response.status, status, path + ' ' + (data.error?.code ?? response.status));
    return data;
  }
  return { db: server.db, api };
}

test('W2B SQLite audit filter, VN date, role, cap, branch and quoted spreadsheet cells', async t => {
  const { api, db } = await fixture(t);
  for (const ch of ['=', '+', '-', '@', '\t', '\r', '\n', '  =']) assert.ok(csvCell(ch + '1').startsWith('"\''));
  assert.equal(csvCell('A,"B"'), '"A,""B"""');
  const put = db.prepare("INSERT INTO audit_logs(id,branch_id,actor_username,actor_name,actor_role,action,entity_type,entity_id,detail,created_at) VALUES(?,?,'ops','Operator','ADMIN',?,'PO','12',?,'2026-01-01T17:00:00Z')");
  for (let i = 0; i < 102; i++) put.run('W2B' + i, 'CN01', 'W2B', '=1');
  put.run('foreign', 'CN02', 'OTHER_STORE', 'outside');
  const filter = 'action=W2B&actor=OPS&entityType=PO&entityId=12&fromDate=2026-01-02&toDate=2026-01-02';
  const list = await api('audit-logs?' + filter + '&limit=2', 200);
  assert.equal(list.items.length, 2);
  assert.equal(list.total, 102);
  assert.ok(!list.actions.includes('OTHER_STORE'));
  const path = 'audit-logs/export?';
  assert.equal((await api(path + filter + '&format=json', 200)).items.length, 100);
  assert.match(await api(path + filter + '&format=csv', 200), /"\'=1"/);
  for (const bad of ['limit=101', 'page=1.5', 'format=html', 'limit=2&limit=3']) await api(path + bad, 400);
  await api(path + 'format=csv', 403, undefined, 'NV003');
  await api(path + 'format=json', 403, undefined, 'NV002');
});

test('W2B SQLite restock and FEFO create only drafts with server costs', async t => {
  const { api, db } = await fixture(t);
  const path = 'purchases/from-restock';
  const item = { productId: 'SP006', qty: 2, unitCost: 1, expiryDate: '2099-11-30' };
  const input = { supplierId: 'NCC003', items: [item], status: 'Confirmed' };
  const state = () => db.prepare("SELECT stock_qty, cost_price, (SELECT count(*) FROM b2b_outbox_events) AS events, (SELECT count(*) FROM supplier_payables) AS ap FROM products WHERE id='SP006'").get();
  const before = state();
  await api(path, 403, input, 'NV004');
  await api(path, 403, { ...input, branchId: 'CN02' });
  await api(path, 404, { ...input, supplierId: 'missing' });
  await api(path, 400, { ...input, items: [{ ...item, productId: 'unknown' }] });
  for (const qty of [0,-1,1.2,'Infinity',true]) await api(path, 400, { ...input, items: [{ ...item, qty }] });
  const draft = (await api(path, 201, input, 'NV002')).item;
  assert.equal(draft.status, 'Draft');
  assert.equal(db.prepare('SELECT unit_cost FROM purchase_items WHERE purchase_id=?').get(draft.id).unit_cost, before.cost_price);
  assert.deepEqual(state(), before);
  db.exec("UPDATE products SET min_stock=1 WHERE id='SP006'");
  await api(path, 400, input);
  db.exec("UPDATE product_batches SET expiry_date=date('now','+7 hours','+1 day') WHERE product_id='SP006'");
  assert.equal((await api(path, 201, input)).item.status, 'Draft');
  assert.deepEqual(state(), before);
});

test('W2B housekeeping previews, bounds and preserves active overrides, other stores and immutable ledgers', async t => {
  const { api, db } = await fixture(t);
  const path = 'system/housekeeping';
  db.exec("INSERT INTO revoked_tokens VALUES('expired','NV003','2020-01-01',1),('keep','NV003','2020-01-01',4102444800)");
  const put = db.prepare("INSERT INTO supervisor_overrides(token_hash,action,actor_id,supervisor_id,actor_token_version,supervisor_token_version,expires_at,branch_id) VALUES(?,'CASH_DROP','NV003','NV002',1,1,?,?)");
  put.run('old','2020-01-01T00:00:00Z','CN01');
  put.run('new','2099-01-01T00:00:00Z','CN01');
  put.run('other','2020-01-01T00:00:00Z','CN02');
  await api(path, 403, { dryRun: false }, 'NV002');
  for (const body of [{ batchLimit: 201 }, { batchLimit: 0 }, { dryRun: 'false' }]) await api(path, 400, body);
  const report = await api(path, 200, {});
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.expired, { supervisor_overrides: 1, revoked_tokens: 1 });
  assert.deepEqual(report.deleted, { supervisor_overrides: 0, revoked_tokens: 0 });
  const first = await api(path, 200, { dryRun: false, batchLimit: 1 });
  assert.deepEqual(first.deleted, { supervisor_overrides: 1, revoked_tokens: 0 });
  const last = await api(path, 200, { dryRun: false });
  assert.deepEqual(last.deleted, { supervisor_overrides: 0, revoked_tokens: 1 });
  assert.deepEqual(last.counts, report.counts);
  assert.deepEqual(db.prepare('SELECT token_hash FROM supervisor_overrides ORDER BY token_hash').all().map(r => r.token_hash), ['new','other']);
  assert.equal(db.prepare('SELECT jti FROM revoked_tokens').get().jti, 'keep');
});

test('W2B migration ledger backfills once, compares exact bytes and rejects changed or absent files', async () => {
  const rows = [{ version: '001_schema.sql', checksum: null }];
  let backfills = 0;
  const db = { engine: 'postgres', transaction: fn => fn(db),
    queryOne: async () => ({ database: 'retailflow_gateway' }), queryMany: async () => rows,
    async execute(sql, args) {
      if (sql.startsWith('UPDATE schema_migrations')) { rows[0].checksum = args[0]; backfills++; }
      if (sql.startsWith('INSERT INTO schema_migrations')) rows.push({ version: args[0], checksum: args[1] });
    } };
  await migratePostgres(db, 'gateway');
  assert.deepEqual(await migratePostgres(db, 'gateway'), []);
  assert.equal(backfills, 1);
  assert.equal(rows[0].checksum, require('node:crypto').createHash('sha256').update(
    require('node:fs').readFileSync('migrations/pg/gateway/001_schema.sql')).digest('hex'));
  rows[0].checksum = '0'.repeat(64);
  assert.equal(await versionsMatch(db, 'gateway'), false);
  await assert.rejects(migratePostgres(db, 'gateway'), /checksum mismatch/);
  rows[0].version = 'missing.sql';
  await assert.rejects(migratePostgres(db, 'gateway'), /Missing recorded/);
});

const releases = ['v1.0.0','v1.1.0','v1.2.0','v1.3.0','v1.4.0','v2.0.0'].map((tag_name, i) =>
  ({ id: i+1, tag_name, draft: false, prerelease: false, published_at: '2025-01-01' }));
const manifest = 'application/vnd.oci.image.manifest.v1+json';
const index = 'application/vnd.oci.image.index.v1+json';
const digest = id => 'sha256:' + String(id).repeat(64);
const env = {
  GITHUB_ACTOR: 'fixture', GITHUB_TOKEN: 'repo-fixture',
  GHCR_RETENTION_USERNAME: 'fixture-user', GHCR_RETENTION_TOKEN: 'package-fixture',
};

test('W2B both packages independently retain N-2, major milestones and OCI children', async () => {
  assert.deepEqual(packages, ['retail_store_system', 'retail_store_system-gateway']);
  for (const name of packages) {
    const versions = releases.map(r => ({ id: r.id, name: digest(r.id), tags: [r.tag_name.slice(1)] }));
    versions.push({ id: 7, name: digest(7), tags: [] });
    const request = async url => {
      assert.ok(url.includes('glocalban/' + name));
      if (url.includes('/token?')) return Response.json({ token: 'fixture' });
      return Response.json(url.endsWith(digest(1)) ?
        { mediaType: index, manifests: [{ mediaType: manifest, digest: digest(7) }] } : { mediaType: manifest });
    };
    await markChildren(versions, env, name, request);
    assert.equal(versions.at(-1).referenced, true);
    assert.deepEqual(planPackage(releases, versions).filter(v => v.prune).map(v => v.id), [2]);
    assert.equal(planPackage(releases, versions.slice(0,4)).some(v => v.prune), false);
    await assert.rejects(markChildren(versions, env, name, async () => new Response('', { status: 403 })), /403/);
    await assert.rejects(markChildren(versions, env, name, async () => Response.json({ token: 'test', mediaType: 'unknown' })));
  }
});

test('W2B secondary inventory errors stop before deletion, only explicitly reported dry-run 404 allowed', async () => {
  const fixture = status => async (url, opts) => {
    assert.equal(opts.method, 'GET');
    if (url.includes('/releases?')) return Response.json(releases);
    if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
    if (url.includes('system-gateway/')) return new Response('', { status });
    return Response.json([]);
  };
  for (const status of [401,403,500]) await assert.rejects(cli(['--allow-unpublished-gateway'], env, fixture(status)), new RegExp('HTTP ' + status));
  await assert.rejects(cli([], env, fixture(404)), /404/);
  await cli(['--allow-unpublished-gateway'], env, fixture(404));
  assert.throws(() => planPackage(releases, [], 2));
});
