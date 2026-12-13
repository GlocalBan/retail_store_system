'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const { createServer } = require('../server');
const { signToken } = require('../src/server/bll/security');
const { withTransaction } = require('../src/server/dal/dbAdapter');
const { signedHeaders } = require('../src/server/b2b/protocol');
const { jitter, effective } = require('../src/server/b2b/connections');
const { digest, tables, upgrade } = require('../src/server/bll/pgBackupFormat');

const secret = () => randomBytes(32).toString('hex');
const connection = code => ({
  endpointUrl: 'https://' + code + '.example', enabled: true, activeKeyId: 'new',
  activeSecret: secret(), failureThreshold: 1, cooldownMs: 2000,
});

async function fixture(t, runtime = {}) {
  const server = createServer({
    dbPath: ':memory:', b2b: { partnerId: 'default', secret: secret(), url: 'https://default.example' },
    b2bRuntime: { autoStart: false, lookup: async () => [{ address: '8.8.8.8' }], ...runtime },
  });
  t.after(async () => {
    try { await new Promise(resolve => server.close(resolve)); } finally { server.db.close(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  async function api(path, status, body, method = body ? 'POST' : 'GET', sub = /^(payables|b2b\/outbox)/.test(path) ? 'NV002' : 'NV001') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      headers: { Authorization: 'Bearer ' + signToken({ sub, tv: 1 }).token, 'Content-Type': 'application/json' },
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + (data.error?.code ?? response.status));
    return data;
  }
  return { db: server.db, worker: server.b2bTransport, api };
}

test('W2A upgrade checks digest, schema and exact legacy outbox shape before defaults', () => {
  const data = Object.fromEntries([...tables.values()].map(k => [k, []]));
  data.b2bOutboxEvents.push({ event_id: 'old' });
  const old = { data, counts: Object.fromEntries(Object.entries(data).map(([k,v]) => [k,v.length])),
    exportedBy: 'test', exportedAt: new Date().toISOString(), storeConfig: {}, userStubs: [],
    formatVersion: 1, schemaVersion: 'v2.0.0' };
  old.digest = digest(old);
  assert.equal(upgrade(old).b2bOutboxEvents[0].delivery_id, null);
  assert.throws(() => upgrade({ ...old, formatVersion: 3 }), { code: 'INVALID_BACKUP_VERSION' });
  data.b2bOutboxEvents[0].delivery_id = null;
  assert.throws(() => upgrade(old), { code: 'INVALID_BACKUP_DIGEST' });
  assert.throws(() => upgrade({ ...old, digest: digest(old) }), { code: 'INVALID_BACKUP_COLUMN' });
});

test('W2A scoped profiles, DNS recheck, jitter, breaker isolation, replay audit and delivery trace', async t => {
  let now = Date.now(), blocked = false;
  const sent = [];
  const { db, worker, api } = await fixture(t, {
    clock: () => now,
    lookup: async host => [{ address: host === 'a.example' && blocked ? '127.0.0.1' : '8.8.8.8' }],
    send: async (url, init) => {
      sent.push({ url, headers: init.headers });
      if (url.includes('a.example') && sent.length === 1) throw Error('offline');
      return Response.json({ eventId: init.headers['X-B2B-Event-Id'] });
    },
  });
  const route = 'b2b/connections/';
  const a = connection('a');
  await api(route + 'A', 403, a, 'PUT', 'NV003');
  await api(route + 'A', 400, { ...a, endpointUrl: 'https://127.0.0.1' }, 'PUT');
  assert.equal((await api('b2b/status', 200)).items.length, 1);
  await api(route + 'A', 200, a, 'PUT');
  await api(route + 'B', 200, connection('b'), 'PUT');
  assert.ok(!JSON.stringify(await api('b2b/connections', 200)).includes(a.activeSecret));
  const enqueue = code => withTransaction(db, () =>
    worker.enqueue('PO_DISPATCHED', randomUUID(), { branchId: 'CN01' }, code));
  const id = enqueue('A');
  enqueue('B');
  await worker.deliverOne();
  const health = async code => (await api('b2b/status', 200)).items.find(r => r.supplierCode === code);
  assert.equal((await health('A')).circuit, 'OPEN');
  assert.equal((await health('B')).delivered, 1);
  assert.equal(sent[0].headers['X-B2B-Key-Id'], 'new');
  assert.equal(jitter(1000, () => 0), 800);
  assert.equal(jitter(1000, () => 1), 1000);
  now += 1500;
  enqueue('B');
  await worker.deliverOne();
  assert.equal((await health('B')).delivered, 2);
  assert.equal(sent.length, 3);
  now += 600;
  await worker.deliverOne();
  assert.equal((await health('A')).circuit, 'CLOSED');
  assert.equal(sent[3].headers['X-B2B-Event-Id'], id);
  assert.notEqual(sent[0].headers['X-B2B-Delivery-Id'], sent[3].headers['X-B2B-Delivery-Id']);
  blocked = true;
  const dead = enqueue('A');
  db.prepare('UPDATE b2b_outbox_events SET attempts=4 WHERE event_id=?').run(dead);
  await worker.deliverOne();
  assert.equal(sent.length, 4);
  assert.equal((await health('A')).deadLetter, 1);
  const replay = 'b2b/outbox/' + dead + '/replay';
  await api(replay, 403, {}, 'POST', 'NV003');
  await api(replay, 200, { reason: 'Đã kết nối' });
  await api(replay, 409, {});
  const row = worker.list().find(r => r.eventId === dead);
  assert.equal(row.replayedBy, 'NV002');
  assert.equal(row.replayReason, 'Đã kết nối');
  assert.equal(Date.parse(row.replayedAt), now);
  assert.equal(effective(worker, 'default').partnerId, 'default');
  await api(route + 'default', 200, { ...connection('default'), enabled: false }, 'PUT');
  assert.equal(effective(worker, 'default'), null);
});

test('W2A active/grace rotation separates signed attempts from business deduplication', async t => {
  let now = Date.now(), applied = 0;
  const { api, worker } = await fixture(t, { clock: () => now });
  worker.applyEvent = () => applied++;
  const row = { ...connection('a'), graceKeyId: 'old', graceSecret: secret(),
    graceExpiresAt: new Date(now + 5000).toISOString() };
  await api('b2b/connections/A', 200, row, 'PUT');
  const event = { schemaVersion: '1.0', partnerId: 'A', producer: 'supplier-gateway', eventId: randomUUID(),
    eventType: 'PO_ACKNOWLEDGED', correlationId: 'PO1', occurredAt: new Date(now).toISOString(), payload: { branchId: 'CN01' } };
  function send(id, key, value = event) {
    const raw = JSON.stringify(value);
    const req = Readable.from([Buffer.from(raw)]);
    req.headers = Object.fromEntries(Object.entries(signedHeaders(value, raw, key, now, id, randomUUID()))
      .map(([k,v]) => [k.toLowerCase(), v]));
    return worker.receive(req);
  }
  assert.equal((await send('old', row.graceSecret)).duplicate, false);
  assert.equal((await send('new', row.activeSecret)).duplicate, true);
  assert.equal((await send(undefined, row.activeSecret)).duplicate, true);
  await assert.rejects(send('other', row.activeSecret), { statusCode: 401 });
  await assert.rejects(send('new', row.activeSecret, { ...event, extra: true }), { statusCode: 409 });
  now += 5000;
  await assert.rejects(send('old', row.graceSecret), { statusCode: 401 });
  assert.equal(applied, 1);
});

test('W2A SQLite payment history, balance guard and HQ shift boundary', async t => {
  const { api, db } = await fixture(t);
  db.exec(`INSERT INTO purchases(id,supplier_id,created_by,status,created_at) VALUES('W2','NCC003','NV001','Confirmed',datetime('now'));
    INSERT INTO supplier_payables(id,supplier_id,purchase_id,total_amount,balance_amount,due_date,created_at,updated_at)
    VALUES('W2','NCC003','W2',100,100,'2020-01-01',datetime('now'),datetime('now'))`);
  const pay = 'payables/W2/pay';
  await api(pay, 400, { amount: -1 });
  assert.equal((await api(pay, 200, { amount: 40, paymentRef: 'W2' })).item.balanceAmount, 60);
  await api(pay, 409, { amount: 5, paymentRef: ' w2 ' });
  await api(pay, 400, { amount: 61 });
  assert.equal((await api(pay, 200, { amount: 60 })).item.balanceAmount, 0);
  assert.equal((await api('payables/W2', 200)).item.payments.length, 2);
  await api('staff/NV001/branch', 403, { branchId: 'CN01' }, 'PATCH');
  await api('shifts/open', 201, { openingCash: 1000 }, 'POST', 'NV003');
  await api('staff/NV003/branch', 409, { branchId: 'CN01' }, 'PATCH');
});
