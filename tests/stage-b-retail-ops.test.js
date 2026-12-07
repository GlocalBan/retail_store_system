'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server.js');

async function fixture(t) {
  const server = createServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    server.db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  async function request(method, path, { token, body, status = 200, idempotencyKey } = {}) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(data));
    return data;
  }
  async function login(username) {
    return (await request('POST', '/api/auth/login', { body: { username, password: '123456' } })).token;
  }
  return { db: server.db, request, login };
}

test('B1: mixed VAT buckets freeze loyalty-adjusted amounts and survive return, reporting and restore', async (t) => {
  const { db, request, login } = await fixture(t);
  const admin = await login('admin');
  const manager = await login('quanly');
  const cashier = await login('thungan');
  const products = db.prepare(
    "SELECT id FROM products WHERE status = 'DangKinhDoanh' AND stock_qty >= 5 AND non_returnable = 0 ORDER BY id LIMIT 5",
  ).all().map((row) => row.id);
  assert.equal(products.length, 5);

  const rates = [0, 5, 8, 10, 'KCT'];
  for (const [index, id] of products.entries()) {
    await request('PUT', '/api/products/' + id, { token: manager, body: { taxRate: rates[index], salePrice: 10001 } });
  }
  await request('PUT', '/api/products/' + products[0], { token: manager, body: { taxRate: 7 }, status: 400 });

  const sale = await request('POST', '/api/pos/checkout', {
    token: cashier,
    status: 201,
    body: {
      items: products.map((productId) => ({ productId, qty: 1 })),
      customerId: 'KH001',
      redeemPoints: 10,
      paymentMethod: 'VIETQR',
      paymentRef: 'B1-MIXED-VAT',
    },
  });
  const { item: order } = sale;
  assert.equal(order.eInvoice.status, 'PENDING_ISSUE');
  assert.equal(order.eInvoice.issuedAt, null);
  assert.equal(order.eInvoice.lookupCode, 'RF-' + order.id);
  assert.deepEqual(order.taxBreakdown.map((b) => b.taxRate), [0, 5, 8, 10, null]);
  assert.deepEqual(order.taxBreakdown.map((b) => b.taxableAmount), [8001, 8001, 8001, 8001, 8001]);
  assert.deepEqual(order.taxBreakdown.map((b) => b.taxAmount), [0, 400, 640, 800, 0]);
  assert.equal(order.totalAmount, 41845);

  await request('PUT', '/api/products/' + products[3], { token: manager, body: { taxRate: 0 } });
  const returned = await request('POST', '/api/returns', {
    token: cashier, status: 201,
    body: { orderId: order.id, items: [{ productId: products[3], qty: 1 }], restock: true, reason: 'Trả một dòng 10%' },
  });
  const approved = await request('POST', '/api/returns/' + returned.item.id + '/approve', { token: manager, body: {} });
  assert.equal(approved.item.originalOrderId, order.id);
  assert.equal(approved.item.adjustmentEInvoiceCode, 'RF-DC-' + returned.item.id);
  const returnLine = db.prepare('SELECT tax_rate, taxable_amount, tax_amount FROM return_items WHERE return_id = ?').get(returned.item.id);
  assert.equal(returnLine.tax_rate, 10);
  assert.equal(returnLine.taxable_amount, 8001);
  assert.equal(returnLine.tax_amount, 800);

  const report = await request('GET', '/api/reports/sales', { token: manager });
  const breakdown = report.summary.taxBreakdown;
  assert.equal(breakdown.reduce((sum, bucket) => sum + bucket.taxAmount, 0), report.summary.netTax);
  assert.equal(breakdown.find((bucket) => bucket.taxRate === 10).taxAmount, 0);
  const backup = await request('GET', '/api/system/backup', { token: admin });
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  const restored = await request('GET', '/api/orders/' + order.id, { token: manager });
  assert.deepEqual(restored.item.taxBreakdown, order.taxBreakdown);
  assert.equal(restored.item.eInvoice.lookupCode, order.eInvoice.lookupCode);
});

test('B2: split payments reconcile the cash leg and reject partial, duplicate and changed replay', async (t) => {
  const { db, request, login } = await fixture(t);
  const cashier = await login('thungan');
  const manager = await login('quanly');
  const admin = await login('admin');
  const productId = 'SP001';
  await request('PUT', '/api/products/' + productId, { token: manager, body: { taxRate: 5, salePrice: 20000 } });
  const body = { items: [{ productId, qty: 2 }], payments: [
    { method: 'CASH', amount: 12000, receivedAmount: 15000 },
    { method: 'VIETQR', amount: 18000, paymentRef: 'B2-QR-001' },
    { method: 'CARD', amount: 12000, paymentRef: 'B2-CARD-001' },
  ] };
  await request('POST', '/api/pos/checkout', { token: cashier, body, status: 409 });
  const opened = await request('POST', '/api/shifts/open', { token: cashier, body: { openingCash: 100000 }, status: 201 });
  const invalid = structuredClone(body);
  invalid.payments[2].amount -= 1;
  await request('POST', '/api/pos/checkout', { token: cashier, body: invalid, status: 400 });
  const idempotencyKey = 'stage-b-split-001';
  const sold = await request('POST', '/api/pos/checkout', { token: cashier, body, idempotencyKey, status: 201 });
  assert.equal(sold.item.paymentMethod, 'SPLIT');
  assert.equal(sold.item.payments[0].changeAmount, 3000);
  assert.equal(sold.item.payments.reduce((sum, p) => sum + p.amount, 0), sold.item.totalAmount);
  const repeat = await request('POST', '/api/pos/checkout', { token: cashier, body, idempotencyKey });
  assert.equal(repeat.item.id, sold.item.id);
  await request('POST', '/api/pos/checkout', { token: cashier, body: invalid, idempotencyKey, status: 409 });
  await request('POST', '/api/pos/checkout', { token: cashier, body, status: 409 });
  const returned = await request('POST', '/api/returns', { token: cashier, status: 201, body: {
    orderId: sold.item.id, items: [{ productId, qty: 1 }], restock: true, reason: 'Partial split payment refund',
  } });
  const approved = await request('POST', '/api/returns/' + returned.item.id + '/approve', { token: manager, body: {} });
  assert.equal(approved.item.cashRefundAmount, 6000);
  const metrics = db.prepare(`SELECT SUM(amount) AS cash FROM order_payments WHERE order_id = ? AND method = 'CASH'`).get(sold.item.id);
  assert.equal(metrics.cash, 12000);
  const closed = await request('POST', `/api/shifts/${opened.item.id}/close`, { token: cashier, body: { actualCash: 106000 } });
  assert.equal(closed.item.expectedCash, 106000);
  assert.equal(closed.item.cashSales, 12000);
  assert.equal(closed.item.nonCashSales, 30000);
  assert.equal(closed.item.cashRefunds, 6000);
  const backup = await request('GET', '/api/system/backup', { token: admin });
  const tampered = structuredClone(backup);
  tampered.data.orderPayments = tampered.data.orderPayments.filter((leg) => leg.method !== 'CARD');
  await request('POST', '/api/system/restore', { token: admin, body: tampered, status: 400 });
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  const restored = await request('GET', '/api/orders/' + sold.item.id, { token: manager });
  assert.deepEqual(restored.item.payments, sold.item.payments);
});

test('B2: the pack price and base stock quantities remain exact across checkout and returns', async (t) => {
  const { db, request, login } = await fixture(t);
  const cashier = await login('thungan');
  const manager = await login('quanly');
  const admin = await login('admin');
  const productId = 'SP001';
  const pack = { unitCode: 'LOC', unitName: 'Lốc', conversionFactor: 6, barcode: 'B2-PACK-001', salePrice: 25001 };
  const { item: product } = await request('PUT', '/api/products/' + productId, { token: manager,
    body: { productUnits: [pack], taxRate: 8 } });
  assert.equal(product.productUnits.filter((unit) => unit.isBase).length, 1);
  assert.equal(product.productUnits.find((unit) => unit.unitCode === 'LOC').conversionFactor, 6);
  await request('PUT', '/api/products/SP002', { token: manager, body: { barcode: pack.barcode }, status: 409 });
  const requestSale = { items: [{ productId, qty: 1, unitCode: 'LOC' }], paymentMethod: 'CARD', paymentRef: 'PACK-SALE' };
  const sold = await request('POST', '/api/pos/checkout', { token: cashier, body: requestSale, status: 201 });
  assert.equal(sold.item.totalAmount, 27001);
  assert.equal(sold.item.items[0].qty, 6);
  assert.equal(sold.item.items[0].lineTotal, 25001);
  assert.equal(sold.item.items[0].saleUnit.quantity, 1);
  assert.equal(sold.item.items[0].saleUnit.price, 25001);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, product.stockQty - 6);
  assert.equal(db.prepare(`SELECT SUM(oib.qty) AS qty FROM order_item_batches oib
    JOIN order_items oi ON oi.id = oib.order_item_id WHERE oi.order_id = ?`).get(sold.item.id).qty, 6);
  const ret = await request('POST', '/api/returns', { token: cashier, status: 201, body: {
    orderId: sold.item.id, items: [{ productId, qty: 6 }], restock: true, reason: 'Return pack in base units',
  } });
  await request('POST', '/api/returns/' + ret.item.id + '/approve', { token: manager, body: {} });
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, product.stockQty);
  const backup = await request('GET', '/api/system/backup', { token: admin });
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  const { item: restored } = await request('GET', '/api/products/' + productId, { token: manager });
  assert.deepEqual(restored.productUnits, product.productUnits);
});

test('B2: receiving and blind counting convert packs to base units', async (t) => {
  const { db, request, login } = await fixture(t);
  const manager = await login('quanly');
  const warehouse = await login('kho');
  const productId = 'SP006';
  const pack = { unitCode: 'THUNG', unitName: 'Thùng', conversionFactor: 6, salePrice: 200000 };
  const { item: product } = await request('PUT', '/api/products/' + productId, { token: manager,
    body: { productUnits: [pack] } });
  const expiryDate = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
  const unitCost = 46000;
  const po = await request('POST', '/api/purchases', { token: warehouse, status: 201, body: {
    supplierId: product.supplierId, items: [{ productId, qty: 10, unitCost, expiryDate }],
  } });
  db.prepare("UPDATE purchases SET status = 'DaThongNhat' WHERE id = ?").run(po.item.id);
  const grnRequest = { purchaseId: po.item.id, items: [{ productId, receivedQty: 1, unitCode: 'THUNG', unitCost, expiryDate }] };
  const grn = await request('POST', '/api/grns', { token: warehouse, status: 201, body: grnRequest });
  await request('POST', '/api/grns', { token: warehouse, status: 400, body: grnRequest });
  await request('POST', `/api/grns/${grn.item.id}/confirm`, { token: manager, body: {} });
  const { item: updatedProduct } = await request('GET', '/api/products/' + productId, { token: manager });
  assert.equal(updatedProduct.stockQty, product.stockQty + 6);
  assert.equal(updatedProduct.costPrice, Math.round((product.stockQty * product.costPrice + 6 * unitCost) / updatedProduct.stockQty));
  const audit = await request('POST', '/api/stock-audits', { token: manager, status: 201, body: {
    mode: 'BLIND', scopeType: 'CATEGORY', scopeValue: product.categoryCode, assignedTo: 'NV004', items: [{ productId }],
  } });
  const counted = await request('POST', `/api/stock-audits/${audit.item.id}/count`, { token: warehouse, body: {
    items: [{ productId, actualQty: 2, unitCode: 'THUNG' }],
  } });
  assert.equal(counted.item.items[0].actualQty, 12);
});

test('B3: manager PIN authorizations are actor-bound, short-lived and single-use with blind cash reconciliation', async (t) => {
  const { db, request, login } = await fixture(t);
  const cashier = await login('thungan');
  const manager = await login('quanly');
  const admin = await login('admin');
  const pin = { pin: '0457', currentPassword: '123456' };
  await request('PUT', '/api/auth/supervisor-pin', { token: cashier, body: pin, status: 403 });
  await request('PUT', '/api/auth/supervisor-pin', { token: manager, body: { ...pin, currentPassword: 'invalid' }, status: 403 });
  await request('PUT', '/api/auth/supervisor-pin', { token: manager, body: pin });
  const profile = await request('GET', '/api/auth/me', { token: manager });
  assert.equal(Object.hasOwn(profile.user, 'supervisor_pin_hash'), false);
  assert.match(db.prepare("SELECT supervisor_pin_hash AS hash FROM users WHERE username = 'quanly'").get().hash, /^scrypt\$/);

  const shift = (await request('POST', '/api/shifts/open', { token: cashier, status: 201, body: { openingCash: 100000 } })).item;
  const approve = (action, suppliedPin = pin.pin, status = 201) => request('POST', '/api/auth/supervisor-override', {
    token: cashier, status, body: { action, supervisorUsername: 'quanly', pin: suppliedPin },
  });
  await approve('LINE_DISCOUNT', '0000', 403);
  const approval = await approve('LINE_DISCOUNT');
  assert.ok(Date.parse(approval.expiresAt) > Date.now());
  const item = (await request('GET', '/api/products/SP001', { token: manager })).item;
  const sale = { items: [{ productId: item.id, qty: 1, lineDiscount: Math.round(item.salePrice / 2) }],
    paymentMethod: 'CARD', paymentRef: 'B3-PIN-01' };
  await request('POST', '/api/pos/checkout', { token: cashier, body: sale, status: 403 });
  const move = (type, amount, status, overrideToken, token = cashier) => request('POST', `/api/shifts/${shift.id}/movements`, {
    token, status, body: { type, amount, reason: 'Stage B cash drawer reconciliation', overrideToken },
  });
  await move('CASH_DROP', 3000, 403, approval.token);
  const created = await request('POST', '/api/pos/checkout', {
    token: cashier, body: { ...sale, overrideToken: approval.token }, status: 201,
  });
  await request('POST', '/api/pos/checkout', { token: cashier,
    body: { ...sale, paymentRef: 'B3-PIN-02', overrideToken: approval.token }, status: 403 });
  await move('PAID_IN', 20000, 201);
  const drop = await approve('CASH_DROP');
  await move('CASH_DROP', 3000, 409, drop.token, manager);
  const withdrawn = await move('CASH_DROP', 30000, 201, drop.token);
  assert.ok(withdrawn.item.approved_by);
  await move('CASH_DROP', 3000, 403, drop.token);
  const payout = await approve('PAID_OUT');
  await move('PAID_OUT', 5000, 201, payout.token);
  const expired = await approve('PAID_OUT');
  db.exec("UPDATE supervisor_overrides SET expires_at = '2000-01-01T00:00:00.000Z'");
  await move('PAID_OUT', 5000, 403, expired.token);
  await approve('LINE_DISCOUNT', '0000', 429);
  const current = await request('GET', '/api/shifts/current', { token: cashier });
  assert.equal(current.shift.expectedCash, null);
  assert.equal(current.shift.cashSales, null);
  const closed = await request('POST', `/api/shifts/${shift.id}/close`, { token: cashier, body: { actualCash: 85000 } });
  assert.equal(closed.item.expectedCash, 85000);
  assert.equal(closed.item.paidIn, 20000);
  assert.equal(closed.item.cashDrop, 30000);
  assert.equal(closed.item.paidOut, 5000);
  assert.equal(closed.item.variance, 0);
  for (const body of [{ type: 'LINE_VOID', productId: item.id }, { type: 'CART_CLEAR' },
    { type: 'RECEIPT_REPRINT', orderId: created.item.id }]) {
    await request('POST', '/api/pos/exceptions', { token: cashier, body, status: 201 });
  }
  await request('GET', '/api/pos/exceptions', { token: cashier, status: 403 });
  assert.equal((await request('GET', '/api/pos/exceptions', { token: admin })).items.length, 4);
  assert.equal((await request('GET', '/api/pos/exceptions?type=OVERRIDE_DENIED', { token: manager })).items.length, 1);
  const backup = await request('GET', '/api/system/backup', { token: admin });
  assert.equal(JSON.stringify(backup).includes('supervisor_pin_hash'), false);
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  assert.equal(db.prepare('SELECT COUNT(*) AS qty FROM shift_cash_movements').get().qty, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS qty FROM pos_exception_logs').get().qty, 4);
});
