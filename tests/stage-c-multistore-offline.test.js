'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createServer } = require('../server.js');
const { replayOrders } = require('../src/core/offline-pos.js');

async function setup(t) {
  const server = createServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    server.db.close();
  });
  async function request(method, path, { token, branch, register, body, status = 200, key } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(branch ? { 'X-Branch-Id': branch } : {}),
        ...(register ? { 'X-Register-Id': register } : {}), ...(key ? { 'Idempotency-Key': key } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json)}`);
    return json;
  }
  const login = async (username) => (await request('POST', '/api/auth/login', { body: { username, password: '123456' } })).token;
  return { db: server.db, request, login };
}

test('C1: branch and register isolate stock, orders and shifts through an in-transit transfer and restore', async (t) => {
  const { db, request, login } = await setup(t);
  const admin = await login('admin');
  const manager = await login('quanly');
  const warehouseBefore = await login('kho');
  for (const code of ['CN02', 'CN03']) {
    await request('POST', '/api/branches', { token: admin, status: 201, body: { code, name: `Branch ${code}` } });
  }
  const newRegister = (await request('POST', '/api/branches/CN02/registers', { token: admin, status: 201,
    body: { code: 'POS-02', name: 'Register 2' } })).item.id;
  await request('PATCH', '/api/staff/NV004/branch', { token: admin, body: { branchId: 'CN02' } });
  await request('GET', '/api/products', { token: warehouseBefore, status: 401 });
  const warehouse = await login('kho');
  const hqDest = { token: manager, branch: 'CN02' };
  await request('GET', '/api/products/SP001', { token: warehouse, branch: 'CN01', status: 403 });
  await request('POST', '/api/products/SP001/stock-adjust', { token: warehouse, branch: 'CN01', status: 403,
    body: { newStock: 0, reason: 'Cross-branch mutation' } });
  assert.equal((await request('GET', '/api/products/SP001', { token: warehouse })).item.stockQty, 0);
  const sourceStock = (await request('GET', '/api/products/SP001', { token: manager })).item.stockQty;
  const oldOrder = db.prepare('SELECT id FROM orders ORDER BY id LIMIT 1').get().id;
  await request('GET', '/api/orders/' + oldOrder, { ...hqDest, status: 404 });

  const draft = (await request('POST', '/api/stock-transfers', { token: manager, status: 201, body: {
    destinationBranchId: 'CN02', items: [{ productId: 'SP001', quantity: 10 }],
  } })).item;
  assert.equal(draft.status, 'Draft');
  await request('GET', '/api/stock-transfers/' + draft.id, { token: manager, branch: 'CN03', status: 404 });
  await request('POST', `/api/stock-transfers/${draft.id}/dispatch`, { ...hqDest, status: 403, body: {} });
  const dispatched = (await request('POST', `/api/stock-transfers/${draft.id}/dispatch`, { token: manager, body: {} })).item;
  assert.equal(dispatched.status, 'InTransit');
  assert.equal(dispatched.items[0].batches.reduce((sum, batch) => sum + batch.quantity, 0), 10);
  assert.equal((await request('GET', '/api/products/SP001', { ...hqDest })).item.stockQty, 0);
  await request('POST', `/api/stock-transfers/${draft.id}/dispatch`, { token: manager, status: 409 });
  const receive = { items: [{ productId: 'SP001', quantity: 8 }], varianceReason: 'Two units missing in transit' };
  await request('POST', `/api/stock-transfers/${draft.id}/receive`, { ...hqDest, status: 403, body: receive });
  await request('POST', `/api/stock-transfers/${draft.id}/receive`, { token: warehouse, status: 400, body: { items: receive.items } });
  const received = (await request('POST', `/api/stock-transfers/${draft.id}/receive`, { token: warehouse, body: receive })).item;
  assert.equal(received.status, 'ReceivedWithDiscrepancy');
  assert.equal(received.items[0].variance_quantity, -2);
  assert.equal((await request('GET', '/api/products/SP001', { token: manager })).item.stockQty, sourceStock - 10);
  assert.equal((await request('GET', '/api/products/SP001', { ...hqDest })).item.stockQty, 8);
  assert.deepEqual(db.prepare('SELECT branch_id, doc_type, delta FROM stock_movements WHERE doc_id = ? ORDER BY created_at').all(draft.id)
    .map((row) => [row.branch_id, row.doc_type, row.delta]), [['CN01', 'CHUYEN_KHO_XUAT', -10], ['CN02', 'CHUYEN_KHO_NHAP', 8]]);

  await request('PATCH', '/api/staff/NV003/branch', { token: admin, body: { branchId: 'CN02' } });
  const cashier = await login('thungan');
  await request('POST', '/api/shifts/open', { token: cashier, register: 'POS-01', status: 403, body: { openingCash: 0 } });
  const opened = (await request('POST', '/api/shifts/open', { token: cashier, register: newRegister, status: 201, body: { openingCash: 0 } })).item;
  assert.equal(opened.registerId, newRegister);
  assert.equal((await request('GET', '/api/shifts/current', { token: cashier })).shift, null);
  await request('GET', `/api/shifts/current`, { token: cashier, branch: 'CN01', status: 403 });
  const sale = { items: [{ productId: 'SP001', qty: 1 }], paymentMethod: 'VIETQR', paymentRef: 'CHAIN-SALE-01' };
  const ordered = (await request('POST', '/api/pos/checkout', { token: cashier, register: newRegister, status: 201, body: sale, key: 'chain-sale' })).item;
  await request('GET', '/api/orders/' + ordered.id, { token: manager, status: 404 });
  await request('POST', '/api/pos/checkout', { token: cashier, status: 409, body: sale, key: 'chain-sale' });
  assert.equal((await request('GET', '/api/products/SP001', { ...hqDest })).item.stockQty, 7);

  const backup = await request('GET', '/api/system/backup', { token: admin });
  const malformed = structuredClone(backup);
  malformed.data.orders.find((order) => order.id === ordered.id).register_id = 'POS-01';
  await request('POST', '/api/system/restore', { token: admin, status: 400, body: malformed });
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  const restored = (await request('GET', '/api/stock-transfers/' + draft.id, { ...hqDest })).item;
  assert.deepEqual(restored, received);
  assert.equal((await request('GET', '/api/products/SP001', { ...hqDest })).item.stockQty, 7);

  const fullDraft = (await request('POST', '/api/stock-transfers', { token: manager, status: 201, body: {
    destinationBranchId: 'CN02', items: [{ productId: 'SP001', quantity: 2 }],
  } })).item;
  await request('POST', `/api/stock-transfers/${fullDraft.id}/dispatch`, { token: manager });
  const fullReceipt = await request('POST', `/api/stock-transfers/${fullDraft.id}/receive`, { token: warehouse,
    body: { items: [{ productId: 'SP001', quantity: 2 }] } });
  assert.equal(fullReceipt.item.status, 'Received');
  assert.equal(fullReceipt.item.items[0].variance_quantity, 0);
  assert.equal((await request('GET', '/api/products/SP001', { ...hqDest })).item.stockQty, 9);
});

test('C2: the offline outbox replays in sequence, preserves conflicts and never double-sells', async (t) => {
  const { db, request, login } = await setup(t);
  const cashier = await login('thungan');
  const manager = await login('quanly');
  const productId = 'SP001';
  const product = (await request('GET', `/api/products/${productId}`, { token: manager })).item;
  const unitPrice = product.salePrice;
  const taxRate = product.taxRate;
  const sale = { items: [{ productId, qty: 1 }], paymentMethod: 'VIETQR', paymentRef: 'OFFLINE-C2-1' };
  const quote = { totalAmount: unitPrice + Math.round(unitPrice * taxRate / 100), shiftId: null,
    lines: [{ productId, unitPrice, taxRate, conversionFactor: 1, taxCategory: 'TAXABLE' }] };
  const first = { key: 'offline-key-1', body: { ...sale, offlineReceiptId: 'CN01-POS-01-000001', offlineQuote: quote } };
  const second = { key: 'offline-key-2', body: { ...sale, paymentRef: 'OFFLINE-C2-2',
    offlineReceiptId: 'CN01-POS-01-000002', offlineQuote: quote } };
  const onlineResult = await request('POST', '/api/pos/checkout', { token: cashier, body: sale, key: first.key, status: 201 });
  const results = new Map();
  const record = (result) => results.set(result.key, result);
  await request('PUT', `/api/products/${productId}`, { token: manager, body: { salePrice: unitPrice + 100 } });
  const firstReplay = await replayOrders([first, second], async (row) => {
    const response = await request('POST', '/api/pos/checkout', { token: cashier, key: row.key, body: row.body,
      status: row.key === first.key ? 200 : 409 });
    if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.item;
  }, record);
  assert.deepEqual(firstReplay, { synced: 1, conflict: second.key });
  assert.equal(results.get(first.key).orderId, onlineResult.item.id);
  assert.equal(results.get(second.key).code, 'OFFLINE_PRICE_CONFLICT');
  assert.equal(db.prepare('SELECT COUNT(*) AS qty FROM orders WHERE offline_receipt_id IS NOT NULL').get().qty, 1);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, product.stockQty - 1);
  await request('PUT', `/api/products/${productId}`, { token: manager, body: { salePrice: unitPrice } });
  const retried = await replayOrders([first, second].map((row) => ({ ...row, result: results.get(row.key) })),
    async ({ key, body }) => (await request('POST', '/api/pos/checkout', { token: cashier, body, key, status: 201 })).item, record);
  assert.equal(retried.synced, 1);
  const same = await request('POST', '/api/pos/checkout', { token: cashier, body: second.body, key: second.key });
  assert.equal(same.item.id, results.get(second.key).orderId);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, product.stockQty - 2);
  const oversold = { ...second.body, offlineReceiptId: 'CN01-POS-01-000003', paymentRef: 'OFFLINE-C2-3', items: [{ productId, qty: 100000 }] };
  assert.equal((await request('POST', '/api/pos/checkout', { token: cashier, body: oversold, key: 'offline-key-3', status: 400 })).error.code,
    'INSUFFICIENT_STOCK');
  await request('POST', '/api/pos/checkout', { token: cashier, key: 'offline-key-4', status: 409,
    body: { ...second.body, paymentRef: 'OFFLINE-C2-4' } });
  await request('POST', '/api/shifts/open', { token: cashier, status: 201, body: { openingCash: 10000 } });
  const cashConflict = await request('POST', '/api/pos/checkout', { token: cashier, key: 'offline-key-5', status: 409,
    body: { ...first.body, offlineReceiptId: 'CN01-POS-01-000005', paymentRef: '', paymentMethod: 'CASH',
      cashReceived: quote.totalAmount, offlineQuote: { ...quote, shiftId: 'OLD-SHIFT' } } });
  assert.equal(cashConflict.error.code, 'OFFLINE_SHIFT_CONFLICT');
  assert.equal(db.prepare('SELECT COUNT(*) AS qty FROM orders WHERE offline_receipt_id IS NOT NULL').get().qty, 2);
  const down = new Error('connection lost');
  down.offline = true;
  await assert.rejects(replayOrders([second], () => Promise.reject(down), record), down);
  assert.equal(results.get(second.key).status, 'SYNCED');
});
