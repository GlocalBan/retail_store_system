'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { createServer } = require('../server.js');
const { replayOrders } = require('../src/core/offline-pos.js');
const { signedHeaders } = require('../src/server/b2b/protocol.js');
const { openStorage, withTransaction, isSqliteLockError } = require('../src/server/dal/dbAdapter.js');

const MIDNIGHT = Date.parse('2032-02-01T17:00:00.000Z');
const B2B = { partnerId: 'STEP2-NCC', secret: 'step2-local-fixture-signing-key-only', url: 'http://127.0.0.1:1' };

async function fixture(t, { file = false, b2b = {} } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: MIDNIGHT - 1000 });
  const directory = file ? mkdtempSync(join(tmpdir(), 'retailflow-step2-')) : null;
  const dbPath = directory ? join(directory, 'fixture.sqlite') : ':memory:';
  let server;
  t.after(async () => {
    try {
      if (server?.listening) {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
      server?.db.close();
    } finally {
      if (directory) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(dbPath + suffix, { force: true });
        rmdirSync(directory);
      }
    }
  });
  server = createServer({ dbPath, b2b, b2bRuntime: { autoStart: false } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;

  async function request(method, path, { token, branch, register, key, body, headers = {}, status = 200 } = {}) {
    const response = await fetch(url + path, {
      method,
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(branch && { 'X-Branch-Id': branch }),
        ...(register && { 'X-Register-Id': register }),
        ...(key && { 'Idempotency-Key': key }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json = await response.json();
    if (status !== null) assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json.error)}`);
    return { status: response.status, retryAfter: response.headers.get('retry-after'), ...json };
  }

  async function login(username, password = '123456') {
    return (await request('POST', '/api/auth/login', { body: { username, password } })).token;
  }
  return { db: server.db, dbPath, request, login };
}

function createProduct(request, token, { stockQty = 10, expiryDate = '2032-03-01' } = {}) {
  return request('POST', '/api/products', { token, status: 201, body: {
    name: 'Step 2 fixture', sku: 'STEP2-FIXTURE', barcode: 'STEP2-FIXTURE', categoryCode: 'DM01',
    unitCode: 'DVT01', supplierId: 'NCC001', salePrice: 100000, costPrice: 40000, stockQty, expiryDate,
  } }).then(({ item }) => item);
}

function createBranch(request, token) {
  return request('POST', '/api/branches', { token, status: 201, body: { code: 'CN02', name: 'Step 2 branch' } });
}

function createTransfer(request, token, productId, quantity) {
  return request('POST', '/api/stock-transfers', { token, status: 201,
    body: { destinationBranchId: 'CN02', items: [{ productId, quantity }] } }).then(({ item }) => '/api/stock-transfers/' + item.id);
}

function balance(db, productId, branch = 'CN01') {
  const row = branch === 'CN01'
    ? db.prepare('SELECT stock_qty, cost_price FROM products WHERE id = ?').get(productId)
    : db.prepare('SELECT stock_qty, cost_price FROM branch_inventory WHERE product_id = ? AND branch_id = ?').get(productId, branch);
  const { lotQty } = db.prepare(`SELECT COALESCE(SUM(qty_remaining), 0) AS lotQty FROM product_batches
    WHERE product_id = ? AND branch_id = ? AND status IN ('ConHan', 'CanDate')`).get(productId, branch);
  const qty = row?.stock_qty ?? 0;
  assert.equal(qty, lotQty, `Cached stock and sellable lots for ${branch}`);
  return { qty, value: qty * (row?.cost_price ?? 0) };
}

function cardSale(productId, paymentRef) {
  return { items: [{ productId, qty: 1 }], paymentMethod: 'CARD', paymentRef };
}

function saleMovements(db, productId) {
  return db.prepare(`SELECT doc_id, stock_before, delta, stock_after FROM stock_movements
    WHERE product_id = ? AND doc_type = 'BAN_HANG' ORDER BY stock_before DESC`)
    .all(productId).map((row) => [row.doc_id, row.stock_before, row.delta, row.stock_after]);
}

function tenderRows(db, orderId) {
  return db.prepare('SELECT method, amount FROM order_payments WHERE order_id = ?')
    .all(orderId).map((row) => [row.method, row.amount]);
}

function assertRetryableLock(response) {
  assert.equal(response.error.code, 'DB_BUSY_RETRYABLE');
  assert.equal(response.error.retryable, true);
  assert.equal(response.retryAfter, '1');
}

test('RF-09 recognizes only SQLite lock codes as retryable', () => {
  for (const code of ['SQLITE_BUSY', 'SQLITE_LOCKED']) assert.equal(isSqliteLockError({ code }), true);
  for (const errcode of [5, 6, 517, 262]) assert.equal(isSqliteLockError({ code: 'ERR_SQLITE_ERROR', errcode }), true);
  assert.equal(isSqliteLockError({ code: 'ERR_SQLITE_ERROR', errcode: 2067 }), false);
  assert.equal(isSqliteLockError({ code: 'ERR_OTHER', errcode: 5 }), false);
  assert.equal(isSqliteLockError(new Error('database is locked')), false);
});

test('STEP2-01 expiry writes contend on real WAL and post once per branch at Vietnam midnight', async (t) => {
  const { db, dbPath, request, login } = await fixture(t, { file: true });
  const [admin, manager, warehouse] = await Promise.all(['admin', 'quanly', 'kho'].map((username) => login(username)));
  await createBranch(request, admin);
  const product = await createProduct(request, manager, { expiryDate: '2032-02-02' });
  const transfer = await createTransfer(request, warehouse, product.id, 4);
  await request('POST', transfer + '/dispatch', { token: warehouse });
  await request('POST', transfer + '/receive', {
    token: manager, branch: 'CN02', body: { items: [{ productId: product.id, quantity: 4 }] },
  });
  const branches = ['CN01', 'CN02'];
  const quantities = () => branches.map((branch) => balance(db, product.id, branch).qty);
  const expiryLedger = () => db.prepare(`SELECT branch_id, stock_before, delta, stock_after FROM stock_movements
    WHERE product_id = ? AND doc_type = 'HET_HAN_KHOA_LO' ORDER BY branch_id`)
    .all(product.id).map((row) => [row.branch_id, row.stock_before, row.delta, row.stock_after]);
  const detail = '/api/products/' + product.id;
  await Promise.all(branches.map((branch) => request('GET', detail, { token: manager, branch })));
  assert.deepEqual(quantities(), [6, 4]);
  assert.deepEqual(expiryLedger(), []);

  t.mock.timers.setTime(MIDNIGHT);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  db.exec('PRAGMA busy_timeout = 20');
  const lock = openStorage(dbPath);
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.throws(() => withTransaction(db, () => assert.fail('The blocked transaction must not start')),
      { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    const blocked = await request('GET', detail, { token: manager, status: 503 });
    assertRetryableLock(blocked);
    assert.deepEqual(quantities(), [6, 4]);
    assert.deepEqual(expiryLedger(), []);
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
    db.exec('PRAGMA busy_timeout = 5000');
  }
  await Promise.all(branches.flatMap((branch) => [detail, '/api/reports/inventory']
    .map((path) => request('GET', path, { token: manager, branch }))));
  assert.deepEqual(quantities(), [0, 0]);
  assert.deepEqual(expiryLedger(), [['CN01', 6, -6, 0], ['CN02', 4, -4, 0]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM product_batches WHERE product_id = ? AND status = 'HetHan'")
    .get(product.id).n, 2);
});

test('RF-09 locked checkout retries and replays once with the original key', async (t) => {
  const { db, dbPath, request, login } = await fixture(t, { file: true });
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map((username) => login(username)));
  const product = await createProduct(request, manager);
  const key = 'rf09-retry-checkout';
  const paymentRef = 'RF09-CARD';
  const body = cardSale(product.id, paymentRef);
  const checkout = (status) => request('POST', '/api/pos/checkout', { token: cashier, body, key, status });
  const orderCount = () => db.prepare('SELECT COUNT(*) AS n FROM orders WHERE idempotency_key = ?').get(key).n;
  const tenderCount = () => db.prepare('SELECT COUNT(*) AS n FROM order_payments WHERE payment_ref = ?').get(paymentRef).n;
  const before = balance(db, product.id);

  using lock = openStorage(dbPath);
  db.exec('PRAGMA busy_timeout = 20');
  lock.exec('BEGIN IMMEDIATE');
  try {
    assertRetryableLock(await checkout(503));
    assert.deepEqual(balance(db, product.id), before);
    assert.deepEqual(saleMovements(db, product.id), []);
    assert.equal(orderCount(), 0);
    assert.equal(tenderCount(), 0);
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    db.exec('PRAGMA busy_timeout = 5000');
  }

  const { item: sale } = await checkout(201);
  const replay = await checkout(200);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.item.id, sale.id);
  assert.equal(orderCount(), 1);
  assert.equal(tenderCount(), 1);
  assert.equal(balance(db, product.id).qty, before.qty - 1);
  assert.deepEqual(saleMovements(db, product.id), [[sale.id, before.qty, -1, before.qty - 1]]);
  assert.deepEqual(tenderRows(db, sale.id), [['CARD', sale.totalAmount]]);
});

test('RF-09 busy replay pauses in order without replacing a pending receipt or a shift conflict', async () => {
  const busy = Object.assign(new Error('busy'), { status: 503, code: 'DB_BUSY_RETRYABLE', retryable: true });
  for (const previous of [undefined, { status: 'CONFLICT', code: 'OFFLINE_SHIFT_CONFLICT' }]) {
    const rows = [{ key: 'a' }, { key: 'b', result: previous }, { key: 'c' }];
    const attempts = [];
    const saved = new Map();
    const save = (result) => saved.set(result.key, result);
    const submit = async ({ key }) => {
      attempts.push(key);
      if (attempts.length === 2) throw busy;
      return { id: key };
    };
    await assert.rejects(replayOrders(rows, submit, save), (error) => error === busy);
    assert.deepEqual(attempts, ['a', 'b']);
    assert.deepEqual([...saved.keys()], ['a']);
    assert.equal(rows[1].result, previous);
    if (!previous) {
      const next = rows.map((row) => ({ ...row, result: saved.get(row.key) }));
      assert.deepEqual(await replayOrders(next, submit, save), { synced: 2, conflict: null });
      assert.deepEqual(attempts, ['a', 'b', 'b', 'c']);
    }
  }
});

test('RF-09 a partial busy signal must not hide a replay conflict', async () => {
  for (const error of [
    { status: 409, code: 'OFFLINE_PRICE_CONFLICT', retryable: true },
    { status: 409, code: 'DB_BUSY_RETRYABLE', retryable: true },
    { status: 503, code: 'OTHER', retryable: true },
    { status: 503, code: 'DB_BUSY_RETRYABLE', retryable: false },
  ]) {
    const saved = [];
    const result = await replayOrders([{ key: 'b' }], () => Promise.reject(error), (row) => saved.push(row));
    assert.deepEqual(result, { synced: 0, conflict: 'b' });
    assert.deepEqual(saved.map((row) => [row.status, row.code]), [['CONFLICT', error.code]]);
  }
});

test('STEP2-02 offline queue resumes after a lost response after commit across Vietnam midnight', async (t) => {
  const { db, request, login } = await fixture(t);
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map((username) => login(username)));
  const product = await createProduct(request, manager);
  const totalAmount = product.salePrice + Math.round(product.salePrice * product.taxRate / 100);
  const offlineQuote = { totalAmount, shiftId: null, lines: [{ productId: product.id, unitPrice: product.salePrice,
    taxRate: product.taxRate, conversionFactor: 1, taxCategory: 'TAXABLE' }] };
  const rows = [1, 2, 3].map((number) => ({
    key: 'step2-offline-' + number,
    body: { ...cardSale(product.id, 'STEP2-OFFLINE-' + number), offlineQuote,
      offlineReceiptId: 'CN01-POS-01-' + String(number).padStart(6, '0'),
      offlineSoldAt: new Date(MIDNIGHT + (number === 3 ? 1000 : -1000)).toISOString() },
  }));
  t.mock.timers.setTime(MIDNIGHT + 2000);
  const revenue = async (day) => (await request('GET', `/api/reports/sales?fromDate=${day}&toDate=${day}`,
    { token: manager })).summary.grossCollected;
  const days = ['2032-02-01', '2032-02-02'];
  const before = await Promise.all(days.map(revenue));
  const saved = new Map();
  const responses = [];
  const outage = Object.assign(new Error('Fixture response lost after commit'), { offline: true });
  async function submit(row) {
    const response = await request('POST', '/api/pos/checkout', { token: cashier, body: row.body, key: row.key, status: null });
    assert.ok(response.status === 201 || response.status === 200, JSON.stringify(response.error));
    responses.push([row.key, response.status, response.item.id]);
    return response.item;
  }
  const save = (result) => saved.set(result.key, result);
  await assert.rejects(replayOrders(rows, async (row) => {
    const order = await submit(row);
    if (row === rows[1]) throw outage;
    return order;
  }, save), outage);
  assert.deepEqual([...saved.keys()], [rows[0].key]);
  assert.equal(balance(db, product.id).qty, 8);

  const reloaded = rows.map((row) => ({ ...row, result: saved.get(row.key) }));
  assert.deepEqual(await replayOrders(reloaded, submit, save), { synced: 2, conflict: null });
  const [first, second, duplicate, third] = responses;
  assert.deepEqual(responses.map(([key, status]) => [key, status]),
    [[rows[0].key, 201], [rows[1].key, 201], [rows[1].key, 200], [rows[2].key, 201]]);
  assert.equal(second[2], duplicate[2]);
  const ids = [first[2], second[2], third[2]];
  assert.deepEqual([...saved.values()].map((row) => [row.status, row.orderId]), ids.map((id) => ['SYNCED', id]));
  assert.deepEqual(saleMovements(db, product.id), ids.map((id, i) => [id, 10 - i, -1, 9 - i]));
  assert.equal(balance(db, product.id).qty, 7);
  for (const id of ids) assert.deepEqual(tenderRows(db, id), [['CARD', totalAmount]]);
  const posted = db.prepare(`SELECT offline_receipt_id, offline_sold_at, created_at FROM orders
    WHERE idempotency_key IN (?, ?, ?) ORDER BY idempotency_key`).all(...rows.map((row) => row.key));
  assert.deepEqual(posted.map((row) => Object.values(row)), rows.map(({ body }) =>
    [body.offlineReceiptId, body.offlineSoldAt, new Date(MIDNIGHT + 2000).toISOString()]));
  assert.deepEqual(await Promise.all(days.map(revenue)), [before[0] + 2 * totalAmount, before[1] + totalAmount]);
});

test('STEP2-03 parallel cash and card postings keep branch stock, orders and both terminals isolated', async (t) => {
  const { db, request, login } = await fixture(t);
  const [admin, manager, warehouse, cashier] = await Promise.all(['admin', 'quanly', 'kho', 'thungan'].map((username) => login(username)));
  await createBranch(request, admin);
  const { item: terminal } = await request('POST', '/api/branches/CN01/registers', { token: admin, status: 201,
    body: { code: 'POS-02', name: 'Second till' } });
  const product = await createProduct(request, manager);
  const transfer = await createTransfer(request, warehouse, product.id, 4);
  await request('POST', transfer + '/dispatch', { token: warehouse });
  await request('POST', transfer + '/receive', { token: manager, branch: 'CN02',
    body: { items: [{ productId: product.id, quantity: 4 }] } });
  const { item: shift } = await request('POST', '/api/shifts/open', { token: cashier, register: 'POS-01', status: 201,
    body: { openingCash: 10000 } });
  const checkout = '/api/pos/checkout';
  const cashBody = { items: [{ productId: product.id, qty: 1 }], paymentMethod: 'CASH', cashReceived: 200000 };
  await request('POST', checkout, { token: cashier, branch: 'CN02', body: cashBody, status: 403 });
  await request('POST', checkout, { token: manager, branch: 'CN02', register: terminal.id, body: cashBody, status: 403 });
  const wrongTill = await request('POST', checkout, { token: cashier, register: terminal.id, body: cashBody, status: 409 });
  assert.equal(wrongTill.error.code, 'OPEN_SHIFT_REQUIRED');
  assert.deepEqual(['CN01', 'CN02'].map((branch) => balance(db, product.id, branch).qty), [6, 4]);

  const [{ item: cash }, { item: card }, { item: otherBranch }] = await Promise.all([
    request('POST', checkout, { token: cashier, key: 'step2-till-cash', body: cashBody, status: 201 }),
    request('POST', checkout, { token: cashier, register: terminal.id, key: 'step2-till-card', status: 201,
      body: cardSale(product.id, 'STEP2-TILL-CARD') }),
    request('POST', checkout, { token: manager, branch: 'CN02', key: 'step2-branch-card', status: 201,
      body: cardSale(product.id, 'STEP2-BRANCH-CARD') }),
  ]);
  const conflict = await request('POST', checkout, { token: cashier, key: 'step2-till-card', status: 409,
    body: cardSale(product.id, 'STEP2-TILL-CARD') });
  assert.equal(conflict.error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  await request('GET', '/api/orders/' + otherBranch.id, { token: cashier, status: 404 });
  await request('GET', '/api/orders/' + cash.id, { token: manager, branch: 'CN02', status: 404 });
  assert.equal((await request('GET', '/api/shifts/current', { token: cashier, register: terminal.id })).shift, null);
  for (const [order, branch, register, shiftId, method] of [
    [cash, 'CN01', 'POS-01', shift.id, 'CASH'],
    [card, 'CN01', terminal.id, null, 'CARD'],
    [otherBranch, 'CN02', 'CN02-POS-01', null, 'CARD'],
  ]) {
    const row = db.prepare('SELECT branch_id, register_id, shift_id FROM orders WHERE id = ?').get(order.id);
    assert.deepEqual(Object.values(row), [branch, register, shiftId]);
    assert.deepEqual(tenderRows(db, order.id), [[method, order.totalAmount]]);
  }
  const { item: closed } = await request('POST', `/api/shifts/${shift.id}/close`, {
    token: cashier, body: { actualCash: 10000 + cash.totalAmount },
  });
  assert.deepEqual([closed.cashSales, closed.nonCashSales, closed.orderCount, closed.expectedCash, closed.variance],
    [cash.totalAmount, 0, 1, 10000 + cash.totalAmount, 0]);
  assert.deepEqual(['CN01', 'CN02'].map((branch) => balance(db, product.id, branch).qty), [4, 3]);
});

test('STEP2-04 full transfer conserves carrying value through simultaneous dispatch and receipt retries', async (t) => {
  const { db, request, login } = await fixture(t);
  const [admin, manager, warehouse] = await Promise.all(['admin', 'quanly', 'kho'].map((username) => login(username)));
  await createBranch(request, admin);
  const product = await createProduct(request, manager);
  const { item: purchase } = await request('POST', '/api/purchases', { token: warehouse, status: 201,
    body: { supplierId: product.supplierId, items: [{ productId: product.id, qty: 10, unitCost: 80000,
      expiryDate: '2032-04-01' }] } });
  await request('POST', `/api/purchases/${purchase.id}/confirm`, { token: manager });
  const balances = () => ['CN01', 'CN02'].map((branch) => balance(db, product.id, branch));
  assert.deepEqual(balances(), [{ qty: 20, value: 1200000 }, { qty: 0, value: 0 }]);
  const transfer = await createTransfer(request, warehouse, product.id, 10);
  const dispatches = await Promise.all([1, 2].map(() =>
    request('POST', transfer + '/dispatch', { token: warehouse, status: null })));
  assert.deepEqual(dispatches.map((result) => result.status).sort(), [200, 409]);
  const dispatched = dispatches.find((result) => result.status === 200).item;
  assert.equal(dispatched.status, 'InTransit');
  const basis = db.prepare('SELECT quantity, carrying_unit_cost, unit_cost FROM stock_transfer_items WHERE transfer_id = ?')
    .get(dispatched.id);
  assert.deepEqual(Object.values(basis), [10, 60000, 40000]);
  assert.deepEqual(balances(), [{ qty: 10, value: 600000 }, { qty: 0, value: 0 }]);
  assert.equal(balances()[0].value + basis.quantity * basis.carrying_unit_cost, 1200000);

  const receive = { token: manager, branch: 'CN02', body: { items: [{ productId: product.id, quantity: 10 }] } };
  const receipts = await Promise.all([1, 2].map(() => request('POST', transfer + '/receive', { ...receive, status: null })));
  assert.deepEqual(receipts.map((result) => result.status).sort(), [200, 409]);
  assert.equal(receipts.find((result) => result.status === 200).item.status, 'Received');
  assert.deepEqual(balances(), [{ qty: 10, value: 600000 }, { qty: 10, value: 600000 }]);
  const ledger = db.prepare(`SELECT branch_id, stock_before, delta, stock_after FROM stock_movements
    WHERE doc_id = ? AND product_id = ? ORDER BY branch_id`).all(dispatched.id, product.id);
  assert.deepEqual(ledger.map((row) => Object.values(row)), [['CN01', 20, -10, 10], ['CN02', 0, 10, 10]]);
});

test('STEP2-05 only one parallel checkout consumes the last voucher and replay leaves the ledger intact', async (t) => {
  const { db, request, login } = await fixture(t);
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map((username) => login(username)));
  const product = await createProduct(request, manager);
  const { item: voucher } = await request('POST', '/api/vouchers', { token: manager, status: 201, body: {
    code: 'STEP2-LAST-VOUCHER', name: 'Step 2 voucher', discountType: 'FIXED', discountValue: 10000,
    minOrderAmount: 0, usageLimit: 1, maxUsesPerCustomer: 1, startDate: '2032-02-01', endDate: '2032-02-01',
    status: 'DangDienRa',
  } });
  const checkout = (number) => request('POST', '/api/pos/checkout', { token: cashier, status: null,
    key: 'step2-voucher-' + number, body: { ...cardSale(product.id, 'STEP2-VOUCHER-' + number), voucherCode: voucher.code } });
  const contenders = await Promise.all([1, 2].map(checkout));
  assert.deepEqual(contenders.map((result) => result.status).sort(), [201, 400]);
  assert.match(contenders.find((result) => result.status === 400).error.message, /hết lượt/);
  const winner = contenders.findIndex((result) => result.status === 201);
  const { item: order } = contenders[winner];
  const retries = await Promise.all([checkout(winner + 1), checkout(winner + 1)]);
  assert.deepEqual(retries.map((result) => [result.status, result.idempotentReplay, result.item?.id]),
    [[200, true, order.id], [200, true, order.id]]);
  assert.equal(db.prepare('SELECT used_count FROM vouchers WHERE id = ?').get(voucher.id).used_count, 1);
  const redemptions = db.prepare('SELECT order_id, discount_amount FROM voucher_redemptions WHERE voucher_id = ?').all(voucher.id);
  assert.deepEqual(redemptions.map((row) => Object.values(row)), [[order.id, 10000]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE idempotency_key LIKE 'step2-voucher-%'").get().n, 1);
  assert.equal(balance(db, product.id).qty, 9);
  assert.deepEqual(saleMovements(db, product.id), [[order.id, 10, -1, 9]]);
  assert.deepEqual(tenderRows(db, order.id), [['CARD', order.totalAmount]]);
});

test('STEP2-06 concurrent checkout stops at zero sellable FEFO units', async (t) => {
  const { db, request, login } = await fixture(t);
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map((username) => login(username)));
  const product = await createProduct(request, manager, { stockQty: 2 });
  const results = await Promise.all([1, 2, 3, 4].map((number) => request('POST', '/api/pos/checkout', {
    token: cashier, key: 'step2-stock-' + number, status: null, body: cardSale(product.id, 'STEP2-STOCK-' + number),
  })));
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 201, 400, 400]);
  assert.deepEqual(results.filter((result) => result.status === 400).map((result) => result.error.code),
    ['INSUFFICIENT_STOCK', 'INSUFFICIENT_STOCK']);
  const orders = results.filter((result) => result.status === 201).map((result) => result.item);
  const movements = saleMovements(db, product.id);
  assert.deepEqual(movements.map((row) => row.slice(1)), [[2, -1, 1], [1, -1, 0]]);
  assert.deepEqual(movements.map(([id]) => id).sort(), orders.map(({ id }) => id).sort());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE idempotency_key LIKE 'step2-stock-%'").get().n, 2);
  for (const order of orders) assert.deepEqual(tenderRows(db, order.id), [['CARD', order.totalAmount]]);
  assert.equal(balance(db, product.id).qty, 0);
});

test('STEP2-07 parallel refund requests reserve one unit and approval deducts cash once', async (t) => {
  const { db, request, login } = await fixture(t);
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map((username) => login(username)));
  const product = await createProduct(request, manager);
  const { item: shift } = await request('POST', '/api/shifts/open', { token: cashier, status: 201,
    body: { openingCash: 10000 } });
  const { item: order } = await request('POST', '/api/pos/checkout', { token: cashier, status: 201,
    body: { items: [{ productId: product.id, qty: 1 }], paymentMethod: 'CASH', cashReceived: 200000 } });
  const payload = { orderId: order.id, reason: 'Step 2 return', items: [{ productId: product.id, qty: 1 }] };
  const proposals = await Promise.all([1, 2].map(() =>
    request('POST', '/api/returns', { token: cashier, body: payload, status: null })));
  assert.deepEqual(proposals.map((result) => result.status).sort(), [201, 400]);
  assert.match(proposals.find((result) => result.status === 400).error.message, /đang chờ duyệt/);
  assert.equal(balance(db, product.id).qty, 9);
  const { item: pending } = proposals.find((result) => result.status === 201);
  const approvals = await Promise.all([1, 2].map(() => request('POST', `/api/returns/${pending.id}/approve`, {
    token: manager, status: null, body: { refundShiftId: shift.id },
  })));
  assert.deepEqual(approvals.map((result) => result.status).sort(), [200, 409]);
  const refund = db.prepare('SELECT status, refund_amount, cash_refund_amount, refund_shift_id FROM returns WHERE order_id = ?')
    .all(order.id).map((row) => Object.values(row));
  assert.deepEqual(refund, [['DaXacNhan', order.totalAmount, order.totalAmount, shift.id]]);
  const restock = db.prepare("SELECT stock_before, delta, stock_after FROM stock_movements WHERE doc_id = ? AND doc_type = 'TRA_HANG'")
    .all(pending.id).map((row) => Object.values(row));
  assert.deepEqual(restock, [[9, 1, 10]]);
  assert.equal(balance(db, product.id).qty, 10);
  const { item: closed } = await request('POST', `/api/shifts/${shift.id}/close`, {
    token: cashier, body: { actualCash: 10000 },
  });
  assert.deepEqual([closed.cashSales, closed.cashRefunds, closed.expectedCash, closed.variance],
    [order.totalAmount, order.totalAmount, 10000, 0]);
});

test('STEP2-08 B2B verifies signature and replay window and blocks a privileged GRN creator from approving', async (t) => {
  const { db, request, login } = await fixture(t, { b2b: B2B });
  const [admin, manager, warehouse] = await Promise.all(['admin', 'quanly', 'kho'].map((username) => login(username)));
  const username = 'step2_manager';
  const currentPassword = 'Step2FixtureTemporary';
  const newPassword = 'Step2FixtureChanged';
  await request('POST', '/api/staff', { token: admin, status: 201, body: {
    username, password: currentPassword, role: 'MANAGER', fullName: 'Step 2 independent approver',
  } });
  const initialToken = await login(username, currentPassword);
  const { token: approver } = await request('POST', '/api/auth/change-password', {
    token: initialToken, body: { currentPassword, newPassword, confirmPassword: newPassword },
  });
  const productId = 'SP006';
  await request('PUT', '/api/b2b/suppliers/NCC003/terms', { token: manager,
    body: { partnerId: B2B.partnerId, endpointUrl: B2B.url, catalog: [{ productId, unitCost: 1000, minOrderQty: 1 }] } });
  const { item: po } = await request('POST', '/api/purchases', { token: warehouse, status: 201,
    body: { supplierId: 'NCC003', items: [{ productId, qty: 4, unitCost: 1000, expiryDate: '2032-05-01' }] } });
  const { item: dispatched } = await request('POST', `/api/purchases/${po.id}/send`, { token: warehouse });
  const event = (eventType, extra) => ({ schemaVersion: '1.0', eventType, eventId: 'step2-' + eventType,
    correlationId: dispatched.b2b.correlationId, occurredAt: new Date().toISOString(), producer: 'supplier-gateway',
    partnerId: B2B.partnerId, payload: { purchaseId: po.id, branchId: 'CN01', ...extra } });
  function webhook(value, { status = 200, key = B2B.secret, time = Date.now() } = {}) {
    const body = JSON.stringify(value);
    return request('POST', '/api/b2b/webhooks', { body, status, headers: signedHeaders(value, body, key, time) });
  }
  const inboxRows = (eventId) => db.prepare('SELECT branch_id FROM b2b_inbox_events WHERE event_id = ?')
    .all(eventId).map((row) => row.branch_id);
  const verifiedRevision = () => db.prepare('SELECT verified_revision FROM b2b_purchase_terms WHERE purchase_id = ?')
    .get(po.id).verified_revision;

  const ack = event('PO_ACKNOWLEDGED', { revision: 1 });
  const badSignature = await webhook(ack, { status: 401, key: 'different-local-test-key' });
  const stale = await webhook(ack, { status: 401, time: Date.now() - 301000 });
  assert.equal(badSignature.error.code, 'B2B_INVALID_SIGNATURE');
  assert.equal(stale.error.code, 'REPLAY_WINDOW_EXCEEDED');
  assert.deepEqual(inboxRows(ack.eventId), []);
  assert.equal(verifiedRevision(), null);
  const boundary = Date.now() - 300000;
  const delivered = await Promise.all([webhook(ack, { time: boundary }), webhook(ack, { time: boundary })]);
  assert.deepEqual(delivered.map((result) => Number(result.duplicate)).sort(), [0, 1]);
  assert.deepEqual(inboxRows(ack.eventId), ['CN01']);
  assert.equal(verifiedRevision(), 1);
  t.mock.timers.setTime(MIDNIGHT);
  assert.equal((await webhook(ack, { status: 401, time: boundary })).error.code, 'REPLAY_WINDOW_EXCEEDED');
  assert.deepEqual(inboxRows(ack.eventId), ['CN01']);

  const asn = event('ASN_DISPATCHED', { asnNo: 'STEP2-ASN', carrierName: 'Step 2 carrier', trackingNo: 'STEP2-TRACK',
    expectedArrivalDate: '2032-02-02', lines: [{ productId, batchCode: 'STEP2-ASN-LOT', shippedQty: 4,
      mfgDate: '2032-01-29', expiryDate: '2032-05-01' }] });
  await webhook(asn);
  const { item: grn } = await request('POST', '/api/grns', { token: manager, status: 201,
    body: { purchaseId: po.id, asnNo: asn.payload.asnNo, items: [{ asnLineNo: 1, receivedQty: 4, rejectedQty: 0 }] } });
  const confirmation = `/api/grns/${grn.id}/confirm`;
  const receiptState = () => db.prepare('SELECT received_by, approved_by, branch_id, status FROM purchase_receipts WHERE id = ?')
    .get(grn.id);
  const payableStates = () => db.prepare('SELECT branch_id, b2b_match_status FROM supplier_payables WHERE receipt_id = ?')
    .all(grn.id).map((row) => Object.values(row));
  const grnLedger = () => db.prepare('SELECT branch_id, delta FROM stock_movements WHERE doc_id = ?')
    .all(grn.id).map((row) => Object.values(row));
  const before = receiptState();
  assert.equal(before.status, 'ChoDuyet');
  const denial = await request('POST', confirmation, { token: manager, status: 403 });
  assert.match(denial.error.message, /F-01D/);
  assert.deepEqual(receiptState(), before);
  assert.deepEqual(payableStates(), []);
  assert.deepEqual(grnLedger(), []);
  await request('POST', confirmation, { token: approver });
  await request('POST', confirmation, { token: approver, status: 409 });
  const after = receiptState();
  assert.deepEqual([after.received_by, after.branch_id, after.status], [before.received_by, 'CN01', 'DaDuyet']);
  assert.ok(after.approved_by && after.received_by !== after.approved_by);
  assert.deepEqual(payableStates(), [['CN01', 'VARIANCE_HOLD']]);
  assert.deepEqual(grnLedger(), [['CN01', 4]]);
});
