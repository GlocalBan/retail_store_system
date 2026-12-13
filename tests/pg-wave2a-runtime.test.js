'use strict';

// Continues on the populated Sprint 4 fixture, before the disposable cluster is removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { signToken } = require('../src/server/bll/security');
const { digest, outboxFields } = require('../src/server/bll/pgBackupFormat');
const { documents, quote } = require('../src/server/dal/pgBackup');
const { signedHeaders } = require('../src/server/b2b/protocol');
const { urls, globalTx, listen, stop, state } = require('./pg-sprint5-fixtures.cjs');
assert.match(process.env.PG_PROOF_PROJECT || '', /^rf-pg-test-[a-z0-9-]+$/);
const key = () => randomBytes(32).toString('hex');

async function request(base, path, token, body, method = body ? 'POST' : 'GET', headers = {}) {
  const r = await fetch(base + '/api/' + path, {
    method, signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}

async function verifySequences(tx) {
  const identities = await tx.queryMany(`SELECT table_name AS tab, column_name AS col,
    pg_get_serial_sequence(table_name,column_name) AS seq FROM information_schema.columns
    WHERE table_schema=current_schema() AND is_identity='YES'`);
  assert.equal(identities.length, 14);
  assert.equal(documents.length, 6);
  for (const { tab, col, seq } of identities) {
    const { high } = await tx.queryOne('SELECT max(' + quote(col) + ') AS high FROM ' + quote(tab));
    assert.deepEqual(await tx.queryOne('SELECT last_value,is_called FROM ' + quote(seq.split('.').at(-1))),
      { last_value: high ?? '1', is_called: high != null });
  }
  for (const [table, prefix, seq] of documents) {
    const { high } = await tx.queryOne('SELECT max(substring(id from $1)::bigint) AS high FROM ' + quote(table),
      ['^' + prefix + '([0-9]+)$']);
    assert.deepEqual(await tx.queryOne('SELECT last_value,is_called FROM ' + quote(seq)),
      { last_value: high, is_called: true });
  }
}

async function restoreAndPay(db, api) {
  const old = await api('system/backup');
  assert.equal(old.formatVersion, 2);
  assert.equal(old.schemaVersion, 'v2.1.0');
  assert.equal(old.digest, digest(old));
  assert.equal(Object.keys(old.data).length, 64);
  assert.ok(old.data.b2bOutboxEvents.length);
  for (const row of old.data.b2bOutboxEvents) for (const name of outboxFields) delete row[name];
  assert.ok(old.data.auditLogs.length);
  for (const row of old.data.auditLogs) delete row.branch_id;
  old.formatVersion = 1;
  old.schemaVersion = 'v2.0.0';
  old.digest = digest(old);
  const before = await state(db, 'erp');
  await api('system/restore', 400, { ...old, digest: '0'.repeat(64) });
  const future = { ...old, schemaVersion: 'future' };
  await api('system/restore', 400, { ...future, digest: digest(future) });
  assert.deepEqual(await state(db, 'erp'), before);
  await globalTx(db, tx => tx.execute("DELETE FROM purchase_items WHERE purchase_id='W2-PO'"));
  const result = await api('system/restore', 200, old);
  assert.deepEqual(result.counts, old.counts);
  const after = await api('system/backup');
  assert.deepEqual(after.counts, old.counts);
  assert.ok(after.data.auditLogs.every(row => row.branch_id === null));
  assert.ok(after.data.b2bOutboxEvents.every(row => outboxFields.every(name => row[name] === null)));
  await globalTx(db, async tx => {
    await tx.execute('SET CONSTRAINTS ALL IMMEDIATE');
    assert.equal((await tx.queryOne("SELECT count(*)::int AS n FROM pg_constraint WHERE contype='f' AND NOT convalidated")).n, 0);
    await verifySequences(tx);
  });
  const sale = await api('pos/checkout', 201, { items: [{ productId: 'OPS-GRN', qty: 1 }], cashReceived: 50000 }, 'BK-M');
  assert.equal((sale.item || sale).id, 'HD90003');
  const grn = await api('grns', 201, { purchaseId: 'W2-PO', items: [
    { productId: 'OPS-GRN', receivedQty: 1, unitCost: 2002, expiryDate: '2099-11-30' },
  ] }, 'BK-M');
  assert.equal(grn.item.id, 'GRN90003');
  await api('grns/GRN90003/confirm', 200, {}, 'OPS-A');
  const path = 'payables/CNCC90003';
  const read = async () => (await api(path, 200, undefined, 'BK-M')).item;
  const initial = await read();
  assert.equal(initial.receiptId, 'GRN90003');
  assert.ok(initial.balanceAmount > 100);
  const pay = (amount, status, paymentRef) => api(path + '/pay', status, { amount, paymentRef }, 'BK-M');
  for (const amount of [-1, 'Infinity', initial.balanceAmount + 1]) await pay(amount, 400);
  await pay(100, 200, 'W2-First');
  await pay(1, 409, ' w2-first ');
  const balance = initial.balanceAmount - 100;
  assert.equal((await read()).balanceAmount, balance);
  const raced = await Promise.all([pay(balance, null), pay(balance, null)]);
  assert.deepEqual(raced.sort(), [200, 400]);
  const paid = await read();
  assert.equal(paid.balanceAmount, 0);
  assert.equal(paid.status, 'DaThanhToanNCC');
  assert.equal(paid.payments.length, 2);
  assert.equal(paid.payments.reduce((n,r) => n+r.amount, 0), initial.balanceAmount);
  const list = await api('payables?supplierId=OPS', 200, undefined, 'BK-M');
  assert.ok(list.items.some(r => r.id === paid.id));
  assert.equal(list.summary.overdueCount, list.items.filter(r => r.isOverdue).length);
  await api(path, 404, undefined, 'OPS-D');
  console.log('W2A W1-F06 400/400 unchanged, v2.0.0 -> v2.1.0 64/64 FK valid, 14+6 sequences, HD90003 GRN90003 CNCC90003');
  console.log('W2A RF21-06 partial 100, race 200/400, payments=2 balance=0 overdue=' + list.summary.overdueCount + ' foreign=404');
}

async function trade(db, api, worker, gateway, clock) {
  const old = key(), active = key(), operator = key();
  const gw = await createSupplierGateway({ engine: 'postgres', gatewayDatabaseUrl: urls.gateway, operatorPassword: operator,
    b2b: { partnerId: 'GOOD', secret: old, url: 'http://erp', allowedOrigins: ['http://erp'] },
    b2bRuntime: { autoStart: false, clock }, requestLogger: () => {} });
  gateway.push(gw);
  const base = await listen(gw);
  worker.config.allowedOrigins.push(base);
  const profile = { endpointUrl: base, enabled: true, activeKeyId: 'old', activeSecret: old,
    maxConcurrency: 1, failureThreshold: 1, cooldownMs: 1000 };
  const rotated = { ...profile, activeKeyId: 'new', activeSecret: active, graceKeyId: 'old',
    graceSecret: old, graceExpiresAt: new Date(clock() + 60000).toISOString() };
  const path = 'b2b/connections/GOOD';
  const auth = await request(base, 'auth/login', '', { password: operator });
  assert.equal(auth.status, 200);
  const gwSave = await request(base, path, auth.data.token, { ...rotated, endpointUrl: 'http://erp' }, 'PUT');
  assert.equal(gwSave.status, 200);
  await api(path, 403, profile, 'OPS-D', 'PUT');
  await api(path, 400, { ...profile, endpointUrl: 'https://127.0.0.1' }, 'BK-A', 'PUT');
  await api(path, 200, profile, 'BK-A', 'PUT');
  await api('b2b/connections/DOWN', 200, { ...profile, activeSecret: key() }, 'BK-A', 'PUT');
  const enqueue = (code, id) => globalTx(db, tx => worker.enqueue(tx, 'PO_DISPATCHED', 'CN01:' + id,
    { branchId: 'CN01', purchaseId: id, revision: 1, status: 'GuiNCC',
      items: [{ productId: 'OPS-GRN', qty: 1, unitCost: 2002, sku: 'OPS', productName: 'OPS' }] }, code));
  const dead = await enqueue('DOWN', 'W2-DOWN');
  await globalTx(db, tx => tx.execute('UPDATE b2b_outbox_events SET attempts=4 WHERE event_id=$1', [dead]));
  const first = await enqueue('GOOD', 'W2-FIRST');
  await worker.deliverBatch(2);
  const status = async code => (await api('b2b/status')).items.find(row => row.supplierCode === code);
  assert.equal((await status('DOWN')).circuit, 'OPEN');
  assert.equal((await status('DOWN')).deadLetter, 1);
  assert.equal((await status('GOOD')).delivered, 1);
  await api(path, 200, rotated, 'BK-A', 'PUT');
  const replay = 'b2b/outbox/' + dead + '/replay';
  await api(replay, 403, {}, 'BK-A');
  await api(replay, 200, { reason: 'W2 retry' }, 'OPS-A');
  await api(replay, 409, {}, 'OPS-A');
  const second = await enqueue('GOOD', 'W2-SECOND');
  await worker.deliverBatch(2);
  assert.equal((await status('GOOD')).delivered, 2);
  const rows = (await api('b2b/outbox', 200, undefined, 'OPS-A')).items;
  const replayed = rows.find(row => row.eventId === dead);
  assert.equal(replayed.replayedBy, 'OPS-A');
  assert.equal(replayed.replayReason, 'W2 retry');
  assert.ok(replayed.replayedAt);
  assert.equal(replayed.attempts, 0);
  assert.equal(new Set(rows.filter(r => [first, second].includes(r.eventId)).map(r => r.deliveryId)).size, 2);
  const { raw_body: raw } = await globalTx(db, tx => tx.queryOne('SELECT raw_body FROM b2b_outbox_events WHERE event_id=$1', [first]));
  const event = JSON.parse(raw);
  const post = (body, id, secret) => request(base, 'b2b/webhooks', '', body, 'POST',
    signedHeaders(event, body, secret, clock(), id, randomUUID()));
  const duplicate = await post(raw, 'new', active);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.duplicate, true);
  assert.equal((await post(raw + ' ', 'new', active)).status, 409);
  assert.equal((await post(raw, 'unknown', active)).status, 401);
  const exported = JSON.stringify([await api('system/backup'), await api('b2b/status'), gwSave.data]);
  assert.ok(!exported.includes(active) && !exported.includes(old));
  assert.equal((await gw.db.queryOne("SELECT count(*)::int AS n FROM gateway_orders WHERE partner_id='GOOD'")).n, 2);
  console.log('W2A RF21-01/02/04 PG Gateway grace+active delivered=2 duplicate=200 conflict=409 unknown=401 OPEN isolated replay 403/200/409 masked');
}

test('W2A live upgrade, settlement, assignment and partner isolation', { timeout: 120000 }, async () => {
  const db = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
  const servers = [];
  const now = Date.now(), clock = () => now;
  try {
    const server = createServer({ db, b2b: { partnerId: 'unused', secret: key(), url: 'https://unused.example', allowedOrigins: [] },
      b2bRuntime: { autoStart: false, clock }, requestLogger: () => {} });
    servers.push(server);
    const url = await listen(server);
    async function api(path, status = 200, body, sub = 'BK-A', method) {
      const result = await request(url, path, signToken({ sub, tv: 1 }).token, body, method);
      if (status === null) return result.status;
      assert.equal(result.status, status, path + ' ' + (result.data.error?.code || result.status));
      return result.data;
    }
    await globalTx(db, tx => tx.execute(`UPDATE users SET is_hq=true WHERE id='BK-A';
      INSERT INTO permissions(code,module) VALUES('STAFF_MANAGE','ops') ON CONFLICT DO NOTHING;
      INSERT INTO role_permissions VALUES('ADMIN','STAFF_MANAGE') ON CONFLICT DO NOTHING;
      INSERT INTO purchases(id,supplier_id,created_by,status,created_at) VALUES('W2-PO','OPS','BK-M','DaThongNhat',now());
      INSERT INTO purchase_items(purchase_id,product_id,qty,unit_cost,expiry_date)
        VALUES('W2-PO','OPS-GRN',1,2002,'2099-11-30')`));
    await restoreAndPay(db, api);
    const move = (target, status, actor = 'BK-A', branchId = 'CN02') =>
      api('staff/' + target + '/branch', status, { branchId }, actor, 'PATCH');
    await move('BK-M', 403, 'OPS-A');
    await move('BK-A', 403);
    await move('BK-M', 409);
    await move('BK-H', 404, 'BK-A', 'missing');
    await move('BK-H', 200);
    const staff = await globalTx(db, tx => tx.queryOne("SELECT branch_id,token_version FROM users WHERE id='BK-H'"));
    assert.equal(staff.branch_id, 'CN02');
    assert.ok(Number(staff.token_version) > 1);
    console.log('W2A W1-A08 staff non-admin/self 403/403 open 409 invalid 404 reassigned 200');
    await trade(db, api, server.b2bTransport, servers, clock);
  } finally {
    try { await stop(servers); } finally { await db.close(); }
  }
});
