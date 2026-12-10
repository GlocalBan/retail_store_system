'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createServer } = require('../server.js');
const { openDatabase } = require('../src/server/dal/database.js');
const { readJsonBody } = require('../src/server/middleware/rbac.js');

async function fixture(t) {
  const server = createServer({ dbPath: ':memory:', b2b: {} });
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    server.db.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, { method = 'GET', token, body, status = 200, headers = {} } = {}) {
    const response = await fetch(base + path, { method, headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json.error)}`);
    return { ...json, headers: response.headers };
  }
  async function login(username) {
    return (await request('/api/auth/login', { method: 'POST', body: { username, password: '123456' } })).token;
  }
  return { request, login, db: server.db };
}

test('STEP3-01 staff-only routes deny anonymous requests, disallowed roles and expired sessions', async (t) => {
  const { request, login } = await fixture(t);
  const [admin, cashier] = await Promise.all(['admin', 'thungan'].map(login));
  const routes = [
    ['GET', '/api/system/backup'], ['POST', '/api/system/restore'],
    ['GET', '/api/audit-logs'], ['GET', '/api/b2b/outbox'],
    ['POST', '/api/b2b/outbox/nonexistent/replay'],
  ];
  for (const [method, path] of routes) {
    await request(path, { method, status: 401 });
    await request(path, { method, token: cashier, status: 403 });
  }
  await request('/api/audit-logs', { token: admin });
  const wrongBranch = await request('/api/products', { token: cashier, status: 403, headers: { 'X-Branch-Id': 'CN02' } });
  assert.equal(wrongBranch.error.code, 'BRANCH_ACCESS_DENIED');
  await request('/api/auth/me', { token: 'invalid-session', status: 401 });
  await request('/api/auth/me', { token: cashier });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 90 * 86400000 });
  await request('/api/auth/me', { token: cashier, status: 401 });
});

test('STEP3-02 CORS grants neither origin nor credentials and cookie-only requests stay unauthenticated', async (t) => {
  const { request, login } = await fixture(t);
  const token = await login('admin');
  const origin = 'https://retailflow-test.invalid';
  const corsHeaders = { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' };
  const checks = [
    await request('/api/audit-logs', { method: 'OPTIONS', headers: corsHeaders, status: 404 }),
    await request('/api/audit-logs', { headers: { Origin: origin, Cookie: 'rf_token=' + token }, status: 401 }),
    await request('/api/audit-logs', { headers: { Origin: origin }, token }),
  ];
  for (const response of checks) {
    for (const name of ['access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers']) {
      assert.equal(response.headers.get(name), null, name);
    }
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') || '', /object-src 'none'/);
  }
});

test('STEP3-03 another supplier cannot list, read or respond to a sent PO', async (t) => {
  const { request, login, db } = await fixture(t);
  // A second synthetic principal uses the fixture password and the same role, with different supplier ownership.
  db.exec(`INSERT INTO users
    (id, username, password_hash, full_name, role_code, supplier_id, branch_id, status, created_at, updated_at)
    SELECT 'STEP3-NCC', 'step3_supplier', password_hash, 'Step 3 supplier', role_code, 'NCC001', branch_id,
      'ACTIVE', created_at, updated_at FROM users WHERE username = 'ncc01'`);
  const [warehouse, owner, other] = await Promise.all(['kho', 'ncc01', 'step3_supplier'].map(login));
  const expiryDate = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
  const { item: po } = await request('/api/purchases', { method: 'POST', token: warehouse, status: 201,
    body: { supplierId: 'NCC003', items: [{ productId: 'SP006', qty: 2, unitCost: 45000, expiryDate }] } });
  const portal = '/api/supplier-portal/purchases';
  await request(portal + '/' + po.id, { token: owner, status: 404 });
  await request(`/api/purchases/${po.id}/send`, { method: 'POST', token: warehouse });
  assert.equal((await request(portal + '/' + po.id, { token: owner })).item.id, po.id);
  const list = await request(portal + '?supplierId=NCC003', { token: other });
  assert.equal(list.supplierId, 'NCC001');
  assert.ok(!list.items.some((item) => item.id === po.id));
  await request(portal + '/' + po.id, { token: other, status: 403 });
  await request(`/api/purchases/${po.id}/respond`, { method: 'POST', token: other, status: 403, body: { action: 'ACCEPT' } });
  assert.equal(db.prepare('SELECT status FROM purchases WHERE id = ?').get(po.id).status, 'GuiNCC');
});

test('STEP3-04 JSON reserved keys and SQL filter boundaries preserve ordinary data and authorization', async (t) => {
  const parsed = await readJsonBody(Readable.from([Buffer.from(
    '{"name":"Fixture","__proto__":"reserved","nested":[{"constructor":"reserved","prototype":"reserved","text":"kept"}]}',
  )]));
  assert.deepEqual(parsed, { name: 'Fixture', nested: [{ text: 'kept' }] });
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  const { db, request, login } = await fixture(t);
  const [admin, manager] = await Promise.all(['admin', 'quanly'].map(login));
  const customers = db.prepare('SELECT COUNT(*) AS n FROM customers');
  const before = customers.get().n;
  for (const [body, code] of [['[]', 'INVALID_JSON_OBJECT'], ['[', 'INVALID_JSON']]) {
    const rejected = await request('/api/customers', { method: 'POST', token: manager, body, status: 400 });
    assert.equal(rejected.error.code, code);
  }
  assert.equal(customers.get().n, before);
  const badRange = await request('/api/products?minPrice=20&maxPrice=10', { token: manager, status: 400 });
  assert.equal(badRange.error.code, 'INVALID_PRICE_RANGE');
  const search = new URLSearchParams({ search: "Step 3 O'Brien", status: 'HoatDong' });
  assert.deepEqual((await request('/api/products?' + search, { token: manager })).items, []);
  const audits = await request('/api/audit-logs?page=-2&limit=1000', { token: admin });
  assert.deepEqual([audits.page, audits.limit], [1, 100]);
  assert.ok(audits.items.every((row, index, rows) => index === 0 || rows[index - 1].created_at >= row.created_at));
});

test('RF-12 audit pagination rejects invalid integers and preserves defaults and bounds', async (t) => {
  const { request, login } = await fixture(t);
  const token = await login('admin');
  const path = '/api/audit-logs';
  for (const query of ['page=1.5', 'limit=2.5', 'page=abc', 'limit=Infinity',
    'page=9007199254740992', 'page=9007199254740991&limit=100', 'limit=1e1']) {
    const response = await request(`${path}?${query}`, { token, status: 400 });
    assert.equal(response.error.code, 'INVALID_AUDIT_PAGINATION', query);
  }
  const defaults = await request(path, { token });
  assert.deepEqual([defaults.page, defaults.limit], [1, 15]);
  const clipped = await request(`${path}?page=-2&limit=1000`, { token });
  assert.deepEqual([clipped.page, clipped.limit], [1, 100]);
  const valid = await request(`${path}?page=1&limit=1`, { token });
  assert.deepEqual([valid.page, valid.limit, valid.items.length], [1, 1, 1]);
  assert.equal(valid.items[0].id, defaults.items[0].id);
});

test('STEP3-05 B2B additive migration recreates a column before its index and survives two startups', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'retailflow-step3-'));
  const path = join(directory, 'fixture.sqlite');
  t.after(() => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true });
    rmdirSync(directory);
  });
  {
    using db = openDatabase(path);
    db.exec(`UPDATE suppliers SET payment_terms_days = 45 WHERE id = 'NCC003';
      DROP INDEX idx_suppliers_b2b_partner;
      ALTER TABLE suppliers DROP COLUMN b2b_partner_code;`);
    assert.ok(!db.prepare('PRAGMA table_info(suppliers)').all().some(({ name }) => name === 'b2b_partner_code'));
  }
  for (let startup = 1; startup <= 2; startup += 1) {
    using db = openDatabase(path);
    assert.deepEqual(db.prepare("PRAGMA index_info('idx_suppliers_b2b_partner')").all().map(({ name }) => name),
      ['b2b_partner_code']);
    const terms = db.prepare("SELECT payment_terms_days, b2b_partner_code FROM suppliers WHERE id = 'NCC003'").get();
    assert.deepEqual(Object.values(terms), [45, startup === 1 ? null : 'STEP3-PARTNER']);
    db.exec("UPDATE suppliers SET b2b_partner_code = 'STEP3-PARTNER' WHERE id = 'NCC003'");
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  }
});
