'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { createServer } = require('../server.js');
const { signedHeaders } = require('../src/server/b2b/protocol.js');
const { B2B_BACKUP_TABLES } = require('../src/server/b2b/erpSchema.js');
const { openStorage, withTransaction } = require('../src/server/dal/dbAdapter.js');
const { B2bTransport, createTransportTables } = require('../src/server/b2b/transport.js');
const { transportConfig } = require('../src/server/b2b/protocol.js');

const settings = { partnerId: 'FIXTURE-NCC', secret: 'isolated-b2b-test-fixture-0123456789', allowedOrigins: ['http://127.0.0.1:1'], url: 'http://127.0.0.1:1' };
const day = (offset) => new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10);

async function fixture(t) {
  const server = createServer({ dbPath: ':memory:', b2b: settings, b2bRuntime: { autoStart: false } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    server.db.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  async function submit(path, { method = 'GET', token, branch, body, status = 200, headers = {} } = {}) {
    const response = await fetch(url + path, { method, headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(branch ? { 'X-Branch-Id': branch } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers,
    }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json.error ?? json)}`);
    return json;
  }
  async function login(username) {
    return (await submit('/api/auth/login', { method: 'POST', body: { username, password: '123456' } })).token;
  }
  return { submit, login, db: server.db };
}

test('B2B ERP posts branch-scoped PO, signed replay, multi-ASN QC, payable holds and credit with a populated backup round-trip', async (t) => {
  const { submit, login, db } = await fixture(t);
  const [admin, manager] = await Promise.all(['admin', 'quanly'].map(login));
  await submit('/api/branches', { method: 'POST', token: admin, status: 201, body: { code: 'CN02', name: 'B2B Fixture' } });
  await submit('/api/staff/NV004/branch', { method: 'PATCH', token: admin, body: { branchId: 'CN02' } });
  const [warehouse, supplier] = await Promise.all(['kho', 'ncc01'].map(login));
  const branch = 'CN02';
  const create = (path, token, body, status = 200) => submit(path, { method: 'POST', token, branch, body, status });
  const productId = 'SP006';
  const paymentDays = (await submit('/api/b2b/suppliers/NCC003/terms', { token: manager })).item.paymentTermsDays;
  await submit('/api/b2b/suppliers/NCC003/terms', { method: 'PUT', token: manager,
    body: { partnerId: settings.partnerId, endpointUrl: settings.url,
      catalog: [{ productId, unitCost: 1000, minOrderQty: 12 }] } });
  const { item: draft } = await create('/api/purchases', warehouse, { supplierId: 'NCC003',
    items: [{ productId, qty: 10, unitCost: 1000, expiryDate: day(31) }] }, 201);
  assert.ok(draft.b2b.warnings.some((warning) => warning.includes('MOQ')));
  const poPath = '/api/purchases/' + draft.id;
  const { item: po } = await create(poPath + '/send', warehouse, {});
  assert.equal(po.status, 'GuiNCC');
  const correlationId = po.b2b.correlationId;
  const outgoing = db.prepare('SELECT branch_id, raw_body FROM b2b_outbox_events WHERE event_type = ?').get('PO_DISPATCHED');
  assert.equal(outgoing.branch_id, branch);
  assert.equal(JSON.parse(outgoing.raw_body).payload.branchId, branch);
  assert.equal((await submit('/api/b2b/outbox', { token: manager })).items.length, 0);
  await create(poPath + '/agree', manager, {}, 409);
  await submit(poPath + '/respond', { method: 'POST', token: supplier, body: { action: 'ACCEPT' }, status: 404 });

  const event = (eventType, extra) => ({ schemaVersion: '1.0', eventId: randomUUID(), eventType, correlationId,
    occurredAt: new Date().toISOString(), producer: 'supplier-gateway', partnerId: settings.partnerId,
    payload: { branchId: branch, purchaseId: po.id, ...extra } });
  const webhook = (value, status = 200, { body = JSON.stringify(value), time = Date.now(), signed = body } = {}) =>
    submit('/api/b2b/webhooks', { method: 'POST', status, body, headers: signedHeaders(value, signed, settings.secret, time) });
  const ack = event('PO_ACKNOWLEDGED', { revision: 1 });
  assert.equal((await webhook(ack, 401, { body: JSON.stringify(ack) + ' ', signed: JSON.stringify(ack) })).error.code, 'B2B_INVALID_SIGNATURE');
  assert.equal((await webhook(ack, 401, { time: Date.now() - 301000 })).error.code, 'REPLAY_WINDOW_EXCEEDED');
  assert.equal((await webhook(event('PO_ACKNOWLEDGED', { revision: 1, branchId: 'CN01' }), 403)).error.code, 'B2B_SCOPE_MISMATCH');
  assert.equal((await webhook(ack)).duplicate, false);
  assert.equal((await webhook(ack)).duplicate, true);
  assert.equal((await webhook({ ...ack, payload: { ...ack.payload, revision: 2 } }, 409)).error.code, 'B2B_IDEMPOTENCY_CONFLICT');

  function manifest(asnNo, qty, nearExpiry) {
    return { asnNo, carrierName: 'Vận tải thử nghiệm', trackingNo: asnNo, expectedArrivalDate: day(0), lines: [
      { productId, batchCode: asnNo, shippedQty: qty, mfgDate: day(nearExpiry ? -100 : -1), expiryDate: day(nearExpiry ? 2 : 90) },
    ] };
  }
  await webhook(event('ASN_DISPATCHED', manifest('ASN-B2B-1', 4, true)));
  await webhook(event('ASN_DISPATCHED', manifest('ASN-B2B-2', 6, false)));
  const grnInput = { purchaseId: po.id, asnNo: 'ASN-B2B-1', items: [
    { asnLineNo: 1, receivedQty: 3, rejectedQty: 1, qcNote: 'Bao bì rách' },
  ] };
  assert.equal((await create('/api/grns', warehouse, grnInput, 409)).error.code, 'B2B_SHELF_LIFE_HOLD');
  const { item: grn } = await create('/api/grns', warehouse, { ...grnInput, items: [
    { ...grnInput.items[0], qcOverride: 'Duyệt giao cho khuyến mãi nội bộ trong ngày' },
  ] }, 201);
  await create('/api/grns/' + grn.id + '/confirm', warehouse, {}, 403);
  await create('/api/grns/' + grn.id + '/confirm', manager, {});
  const payablePath = '/api/payables';
  const payables = async () => (await submit(payablePath + '?supplierId=NCC003', { token: manager, branch })).items;
  const initial = (await payables()).find((row) => row.receiptId === grn.id);
  assert.equal(initial.matchStatus, 'VARIANCE_HOLD');
  const closeDate = (await submit('/api/grns/' + grn.id, { token: manager, branch })).item.confirmedAt;
  assert.equal(initial.dueDate, new Date(Date.parse(closeDate) + 7 * 3600000 + paymentDays * 86400000).toISOString().slice(0, 10));
  assert.equal((await create(payablePath + '/' + initial.id + '/pay', manager, { amount: 1 }, 409)).error.code, 'MATCH_VARIANCE_HOLD');
  const invoice = (asnNo, qty) => ({ asnNo, invoiceNo: 'INV-' + asnNo, invoiceDate: day(0), subtotal: qty * 1000,
    vatAmount: qty * 80, totalAmount: qty * 1080, lines: [{ lineNo: 1, qty, unitCost: 1000, vatAmount: qty * 80 }] });
  await webhook(event('INVOICE_SUBMITTED', invoice('ASN-B2B-1', 4)));
  const claims = db.prepare('SELECT * FROM debit_notes WHERE branch_id = ? ORDER BY amount DESC').all(branch);
  assert.deepEqual(claims.map((row) => row.amount), [1000, 80]);
  const accept = (claim) => event('DEBIT_NOTE_RESOLVED', { debitNoteId: claim.id, action: 'ACCEPT_CREDIT',
    creditRef: 'NC-' + claim.id, amount: claim.amount });
  for (const claim of claims) {
    const resolution = accept(claim);
    await webhook(resolution);
    await webhook(resolution);
  }
  const reconciled = (await payables()).find((row) => row.id === initial.id);
  assert.equal(reconciled.matchStatus, 'MATCHED');
  assert.equal(reconciled.totalAmount, 3240);
  await create(payablePath + '/' + initial.id + '/pay', manager, { amount: 3240, referenceNo: 'B2B-PAY-TEST' });

  await webhook(event('INVOICE_SUBMITTED', invoice('ASN-B2B-2', 6)));
  const { item: second } = await create('/api/grns', warehouse, { purchaseId: po.id, asnNo: 'ASN-B2B-2',
    items: [{ asnLineNo: 1, receivedQty: 6, rejectedQty: 0 }] }, 201);
  await create('/api/grns/' + second.id + '/confirm', manager, {});
  await create(poPath + '/cancel', manager, { reason: 'Không được hủy PO đã nhận' }, 409);
  assert.deepEqual(db.prepare("SELECT branch_id, SUM(delta) AS delta FROM stock_movements WHERE doc_id IN (?, ?) GROUP BY branch_id")
    .all(grn.id, second.id).map((row) => [row.branch_id, row.delta]), [[branch, 9]]);

  const batch = db.prepare('SELECT id FROM product_batches WHERE branch_id = ? AND product_id = ? AND batch_code = ?')
    .get(branch, productId, 'ASN-B2B-1');
  const { item: returned } = await create('/api/supplier-returns', warehouse, { supplierId: 'NCC003', purchaseId: po.id,
    receiptId: grn.id, reason: 'Trả một đơn vị đã nhập', items: [{ productId, batchId: batch.id, qty: 1, unitCost: 1000 }] }, 201);
  await create('/api/supplier-returns/' + returned.id + '/approve', manager, {});
  assert.equal((await payables()).find((row) => row.id === initial.id).creditAmount, 0);
  const claim = db.prepare('SELECT * FROM debit_notes WHERE supplier_return_id = ?').get(returned.id);
  const credit = accept(claim);
  await webhook(credit);
  await webhook(credit);
  const settledReturn = (await payables()).find((row) => row.id === initial.id);
  assert.equal(settledReturn.paidAmount, 3240);
  assert.equal(settledReturn.totalAmount, 2240);
  assert.equal(settledReturn.creditAmount, 1000);

  const snapshot = await submit('/api/system/backup', { token: admin });
  for (const { key } of B2B_BACKUP_TABLES) assert.ok(snapshot.data[key].length > 0, key);
  await submit('/api/system/restore', { method: 'POST', token: admin, body: snapshot });
  const restored = await submit('/api/system/backup', { token: admin });
  for (const { key } of B2B_BACKUP_TABLES) assert.deepEqual(restored.data[key], snapshot.data[key], key);
  const invalid = structuredClone(snapshot);
  invalid.data.purchaseAsns[0].branch_id = 'CN01';
  assert.equal((await submit('/api/system/restore', { method: 'POST', token: admin, body: invalid, status: 400 })).error.code,
    'INVALID_BACKUP_INVARIANT');
  assert.equal(db.prepare('SELECT COUNT(*) AS qty FROM purchase_asns WHERE branch_id = ?').get(branch).qty, 2);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('B2B outbox backs off, dead-letters and replays with the original signed event and retry key', async (t) => {
  const db = openStorage(':memory:');
  t.after(() => db.close());
  createTransportTables(db);
  let now = Date.now();
  let available = false;
  const attempts = [];
  const worker = new B2bTransport(db, transportConfig('retailflow-erp', settings), () => {}, {
    clock: () => now, send: async (_, request) => {
      attempts.push(request);
      if (!available) throw new Error('Stopped fixture');
      return Response.json({ eventId: request.headers['X-B2B-Event-Id'] });
    },
  });
  assert.throws(() => withTransaction(db, () => {
    worker.enqueue('PO_DISPATCHED', 'CN02:dropped', { branchId: 'CN02' });
    throw new Error('abort');
  }), /abort/);
  assert.equal(worker.list().length, 0);
  const id = withTransaction(db, () => worker.enqueue('PO_DISPATCHED', 'CN02:1', { branchId: 'CN02' }));
  for (let i = 0; i < 5; i++) {
    assert.equal(await worker.deliverOne(), true);
    assert.equal(await worker.deliverOne(), false);
    assert.equal(worker.list('CN02')[0].attempts, i + 1);
    now += 1000 * 2 ** i;
  }
  assert.equal(worker.list()[0].status, 'DEAD_LETTER');
  assert.throws(() => worker.replay(id, 'CN01'), /Không tìm thấy/);
  worker.replay(id, 'CN02');
  available = true;
  assert.equal(await worker.deliverOne(), true);
  assert.equal(worker.list()[0].status, 'DELIVERED');
  assert.deepEqual(new Set(attempts.map((entry) => entry.headers['X-Idempotency-Key'])), new Set([id]));
  assert.equal(new Set(attempts.map((entry) => entry.body)).size, 1);
});
