'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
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

test('P0-1: concurrent branch expiry sweeps are isolated, repeatable and atomic', async (t) => {
  const { db, request, login } = await setup(t);
  const [admin, manager, warehouse] = await Promise.all(['admin', 'quanly', 'kho'].map(login));
  await request('POST', '/api/branches', { token: admin, status: 201, body: { code: 'CN02', name: 'Expiry branch' } });

  const expiryDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const { item: product } = await request('POST', '/api/products', { token: manager, status: 201,
    body: { name: 'Expiry fixture', sku: 'P0-EXPIRY', barcode: 'P0-EXPIRY', categoryCode: 'DM01', unitCode: 'DVT01',
      supplierId: 'NCC001', salePrice: 20000, costPrice: 10000, stockQty: 10, expiryDate } });
  const { item: transfer } = await request('POST', '/api/stock-transfers', { token: warehouse, status: 201,
    body: { destinationBranchId: 'CN02', items: [{ productId: product.id, quantity: 4 }] } });
  await request('POST', `/api/stock-transfers/${transfer.id}/dispatch`, { token: warehouse });
  await request('POST', `/api/stock-transfers/${transfer.id}/receive`, { token: manager, branch: 'CN02',
    body: { items: [{ productId: product.id, quantity: 4 }] } });

  const lotState = () => db.prepare('SELECT branch_id, qty_remaining, status FROM product_batches WHERE product_id = ? ORDER BY branch_id')
    .all(product.id).map((lot) => [lot.branch_id, lot.qty_remaining, lot.status]);
  const stockState = () => [
    db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(product.id).stock_qty,
    db.prepare("SELECT stock_qty FROM branch_inventory WHERE branch_id = 'CN02' AND product_id = ?").get(product.id).stock_qty,
  ];
  const expiryLedger = () => db.prepare(`SELECT branch_id, stock_before, delta, stock_after FROM stock_movements
    WHERE product_id = ? AND doc_type = 'HET_HAN_KHOA_LO' ORDER BY branch_id`).all(product.id)
    .map((row) => [row.branch_id, row.stock_before, row.delta, row.stock_after]);
  const originalLots = lotState();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(expiryDate + 'T00:01:00+07:00') });
  const token = await login('quanly');
  const detail = '/api/products/' + product.id;

  db.exec(`CREATE TEMP TRIGGER reject_expiry_movement BEFORE INSERT ON stock_movements
    WHEN NEW.doc_type = 'HET_HAN_KHOA_LO' BEGIN SELECT RAISE(ABORT, 'Fixture movement rejected'); END;`);
  await request('GET', detail, { token, status: 500 });
  assert.deepEqual(lotState(), originalLots);
  assert.deepEqual(stockState(), [6, 4]);
  assert.deepEqual(expiryLedger(), []);
  db.exec('DROP TRIGGER reject_expiry_movement');

  const requests = ['CN01', 'CN02'].flatMap((branch) => [detail, '/api/reports/inventory']
    .map((path) => [path, { token, branch }]));
  for (let run = 0; run < 2; run += 1) {
    await Promise.all(requests.map(([path, scope]) => request('GET', path, scope)));
    assert.deepEqual(lotState(), [['CN01', 6, 'HetHan'], ['CN02', 4, 'HetHan']]);
    assert.deepEqual(stockState(), [0, 0]);
    assert.deepEqual(expiryLedger(), [['CN01', 6, -6, 0], ['CN02', 4, -4, 0]]);
  }
});

test('P0-2: a fresh backup after Vietnam midnight restores with reconciled branch balances', async (t) => {
  const source = await setup(t);
  const target = await setup(t);
  const [admin, manager, warehouse, targetAdmin] = await Promise.all([
    source.login('admin'), source.login('quanly'), source.login('kho'), target.login('admin'),
  ]);
  await source.request('POST', '/api/branches', { token: admin, status: 201,
    body: { code: 'CN02', name: 'Backup branch' } });
  const expiryDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const { item: product } = await source.request('POST', '/api/products', { token: manager, status: 201,
    body: { name: 'Backup fixture', sku: 'P0-BACKUP', barcode: 'P0-BACKUP', categoryCode: 'DM01', unitCode: 'DVT01',
      supplierId: 'NCC001', salePrice: 20000, costPrice: 10000, stockQty: 10, expiryDate } });
  const { item: transfer } = await source.request('POST', '/api/stock-transfers', { token: warehouse, status: 201,
    body: { destinationBranchId: 'CN02', items: [{ productId: product.id, quantity: 4 }] } });
  await source.request('POST', `/api/stock-transfers/${transfer.id}/dispatch`, { token: warehouse });
  await source.request('POST', `/api/stock-transfers/${transfer.id}/receive`, { token: manager, branch: 'CN02',
    body: { items: [{ productId: product.id, quantity: 4 }] } });

  const midnight = Date.parse(expiryDate + 'T00:01:00+07:00');
  t.mock.timers.enable({ apis: ['Date'], now: midnight });
  const backup = await source.request('GET', '/api/system/backup', { token: await source.login('admin') });
  const token = await target.login('admin');
  await target.request('POST', '/api/system/restore', { token, body: backup });
  assert.equal(backup.exportedAt, new Date(midnight).toISOString());

  const snapshotProduct = backup.data.products.find((row) => row.id === product.id);
  const snapshotBranch = backup.data.branchInventory.find((row) => row.product_id === product.id && row.branch_id === 'CN02');
  assert.equal(snapshotProduct.stock_qty, 0);
  assert.equal(snapshotBranch.stock_qty, 0);
  for (const fixture of [source, target]) {
    assert.deepEqual(fixture.db.prepare(`SELECT branch_id, status, qty_remaining FROM product_batches
      WHERE product_id = ? ORDER BY branch_id`).all(product.id).map((row) => [row.branch_id, row.status, row.qty_remaining]),
    [['CN01', 'HetHan', 6], ['CN02', 'HetHan', 4]]);
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS count FROM stock_movements WHERE product_id = ? AND doc_type = ?')
      .get(product.id, 'HET_HAN_KHOA_LO').count, 2);
  }
  assert.deepEqual(target.db.prepare('PRAGMA foreign_key_check').all(), []);
  snapshotProduct.stock_qty = 1;
  const rejected = await target.request('POST', '/api/system/restore', { token, body: backup, status: 400 });
  assert.equal(rejected.error.code, 'INVALID_BACKUP_INVARIANT');
  assert.equal(target.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(product.id).stock_qty, 0);
});

test('P0-3: POS reload reserves acknowledged orders until a fresh catalog covers them', async (t) => {
  const { db, request, login } = await setup(t);
  const token = await login('thungan');
  const { item: product } = await request('GET', '/api/products/SP001', { token });
  const { id: productId, stockQty, salePrice: unitPrice, taxRate } = product;
  const orders = [1, 2].map((seq) => ({
    seq, key: 'p0-interruption-' + seq,
    body: { items: [{ productId, qty: 1 }], paymentMethod: 'CARD', paymentRef: 'P0-INTERRUPT-' + seq,
      offlineReceiptId: 'CN01-POS-01-00000' + seq, offlineQuote: {
        totalAmount: unitPrice + Math.round(unitPrice * taxRate / 100), shiftId: null,
        lines: [{ productId, unitPrice, taxRate, conversionFactor: 1, taxCategory: 'TAXABLE' }],
      } },
  }));
  const results = new Map();
  const list = async () => orders.map((row) => ({ ...row, result: results.get(row.key) }));
  const loadCatalog = async () => catalog;
  let catalog = { products: [{ id: productId, stockQty }], customers: [], settledThrough: 0 };
  const browserCode = readFileSync(require.resolve('../src/features/offline-checkout.js'), 'utf8');
  const reload = async () => {
    const context = vm.createContext({
      RetailOfflinePos: { createStore: () => ({ list, loadCatalog, loadCatalogState: async () => ({ catalog, orders: await list() }) }) },
      getAuthToken: () => token, atob, indexedDB: {}, store: { user: { id: 'NV003' } },
      activeBranchContext: { branchId: 'CN01', registerId: 'POS-01' }, apiState: {},
      window: { addEventListener() {} }, setInterval() {},
    });
    assert.equal(await vm.runInContext(browserCode + '\nrestoreOfflineCatalog()', context), true);
    return context.apiState.products[0].stockQty;
  };
  const submit = async (row, status = 201) => (await request('POST', '/api/pos/checkout',
    { token, body: row.body, key: row.key, status })).item;
  const save = (result) => results.set(result.key, result);
  const disconnected = Object.assign(new Error('Network lost before the second submit'), { offline: true });
  assert.equal(await reload(), stockQty - 2);
  await assert.rejects(replayOrders(await list(), (row) => row.seq === 1 ? submit(row) : Promise.reject(disconnected), save), disconnected);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, stockQty - 1);
  assert.equal(await reload(), stockQty - 2);
  await submit(orders[0], 200);
  await replayOrders(await list(), (row) => submit(row), save);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders WHERE offline_receipt_id IS NOT NULL').get().count, 2);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty, stockQty - 2);
  assert.equal(await reload(), stockQty - 2);
  catalog = { ...catalog, products: [{ id: productId, stockQty: stockQty - 2 }], settledThrough: 2 };
  assert.equal(await reload(), stockQty - 2);
});

test('P0-4: live and closed shifts exclude card sales from other registers', async (t) => {
  const { request, login } = await setup(t);
  const [admin, cashier, manager] = await Promise.all(['admin', 'thungan', 'quanly'].map(login));
  const { item: terminal } = await request('POST', '/api/branches/CN01/registers', { token: admin, status: 201,
    body: { code: 'POS-02', name: 'Second till' } });
  const { item: shift } = await request('POST', '/api/shifts/open', { token: cashier, status: 201,
    body: { openingCash: 10000 } });
  const sale = async (paymentRef, register) => (await request('POST', '/api/pos/checkout', {
    token: cashier, register, status: 201,
    body: { items: [{ productId: 'SP001', qty: 1 }], paymentMethod: 'CARD', paymentRef },
  })).item;
  const local = await sale('P0-REGISTER-01', shift.registerId);
  const remote = await sale('P0-REGISTER-02', terminal.id);
  assert.equal(local.shiftId, shift.id);
  assert.equal(remote.shiftId, null);
  assert.equal(remote.registerId, terminal.id);

  const list = await request('GET', '/api/shifts', { token: manager, register: terminal.id });
  const live = list.items.find((row) => row.id === shift.id);
  assert.equal(live.nonCashSales, local.totalAmount);
  assert.equal(live.orderCount, 1);
  const { item: closed } = await request('POST', `/api/shifts/${shift.id}/close`, {
    token: cashier, register: shift.registerId, body: { actualCash: 10000 },
  });
  assert.equal(closed.nonCashSales, local.totalAmount);
  assert.equal(closed.orderCount, 1);
  assert.equal(closed.expectedCash, 10000);
  assert.equal(closed.variance, 0);
});

test('P0-5: full and short transfers use the source carrying cost through receipt', async (t) => {
  const { db, request, login } = await setup(t);
  const [admin, manager, warehouse] = await Promise.all(['admin', 'quanly', 'kho'].map(login));
  await request('POST', '/api/branches', { token: admin, status: 201,
    body: { code: 'CN02', name: 'Valuation branch' } });
  const expiryDate = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
  const { item: product } = await request('POST', '/api/products', { token: manager, status: 201,
    body: { name: 'Valuation fixture', sku: 'P0-CARRY', barcode: 'P0-CARRY', categoryCode: 'DM01', unitCode: 'DVT01',
      supplierId: 'NCC001', salePrice: 100000, costPrice: 40000, stockQty: 10, expiryDate } });
  const addExpensiveLot = async () => {
    const { item: purchase } = await request('POST', '/api/purchases', { token: warehouse, status: 201,
      body: { supplierId: product.supplierId, items: [{ productId: product.id, qty: 10, unitCost: 80000,
        expiryDate: new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10) }] } });
    await request('POST', `/api/purchases/${purchase.id}/confirm`, { token: manager });
  };
  const balances = async () => Promise.all(['CN01', 'CN02'].map(async (branch) =>
    (await request('GET', '/api/products/' + product.id, { token: manager, branch })).item));
  const totalValue = (rows) => rows.reduce((sum, row) => sum + row.inventoryValue, 0);
  const dispatch = async (quantity) => {
    const { item: draft } = await request('POST', '/api/stock-transfers', { token: warehouse, status: 201,
      body: { destinationBranchId: 'CN02', items: [{ productId: product.id, quantity }] } });
    return (await request('POST', `/api/stock-transfers/${draft.id}/dispatch`, { token: warehouse })).item;
  };
  const receive = (transfer, quantity, varianceReason) => request('POST', `/api/stock-transfers/${transfer.id}/receive`, {
    token: manager, branch: 'CN02', body: { items: [{ productId: product.id, quantity }], varianceReason },
  });

  await addExpensiveLot();
  const initial = totalValue(await balances());
  assert.equal(initial, 1200000);
  const full = await dispatch(10);
  assert.equal(full.status, 'InTransit');
  const afterDispatch = totalValue(await balances());
  assert.equal(afterDispatch, 600000);
  await receive(full, 10);
  assert.equal(totalValue(await balances()), initial);

  const fullBasis = db.prepare('SELECT unit_cost, carrying_unit_cost FROM stock_transfer_items WHERE transfer_id = ?').get(full.id);
  assert.equal(afterDispatch + fullBasis.carrying_unit_cost * full.items[0].quantity, initial);
  assert.equal(fullBasis.unit_cost, 40000);
  assert.equal(full.items[0].batches[0].unit_cost, 40000);

  await addExpensiveLot();
  const short = await dispatch(4);
  // Reprice the source after dispatch to verify that receiving uses the original carrying cost.
  await addExpensiveLot();
  const beforeReceive = await balances();
  const destinationValue = beforeReceive[1].inventoryValue;
  assert.notEqual(beforeReceive[0].costPrice, 70000);
  const { item: shortReceipt } = await receive(short, 3, 'One unit missing');
  assert.equal(shortReceipt.status, 'ReceivedWithDiscrepancy');
  assert.equal(shortReceipt.items[0].variance_quantity, -1);
  const [source, destination] = await balances();
  assert.equal(destination.stockQty, 13);
  assert.equal(destination.costPrice, Math.round((destinationValue + 3 * 70000) / destination.stockQty));
  assert.ok(Math.abs(destination.inventoryValue - (destinationValue + 3 * 70000)) <= destination.stockQty / 2);
  assert.equal(source.inventoryValue, beforeReceive[0].inventoryValue);
  await request('POST', `/api/stock-transfers/${short.id}/receive`, { token: manager, branch: 'CN02', status: 409,
    body: { items: [{ productId: product.id, quantity: 3 }], varianceReason: 'One unit missing' } });
  assert.equal((await balances())[1].stockQty, 13);

  const legacy = await dispatch(1);
  const snapshot = await request('GET', '/api/system/backup', { token: admin });
  for (const item of snapshot.data.stockTransferItems) delete item.carrying_unit_cost;
  await request('POST', '/api/system/restore', { token: admin, body: snapshot });
  assert.equal(db.prepare('SELECT carrying_unit_cost FROM stock_transfer_items WHERE transfer_id = ?').get(legacy.id).carrying_unit_cost, null);
  await receive(legacy, 1);
  const restoredDestination = (await balances())[1];
  assert.equal(restoredDestination.stockQty, 14);
  assert.equal(restoredDestination.costPrice, Math.round((destination.inventoryValue + legacy.items[0].batches[0].unit_cost) / 14));
});

async function returnFixture(t, sku, overrides = {}) {
  const { db, request, login } = await setup(t);
  let [manager, cashier] = await Promise.all(['quanly', 'thungan'].map(login));
  const warehouse = await login('kho');
  const refreshAuth = async () => {
    [manager, cashier] = await Promise.all(['quanly', 'thungan'].map(login));
  };
  const dayFromNow = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const { item: product } = await request('POST', '/api/products', { token: manager, status: 201,
    body: { name: 'Return fixture ' + sku, sku, barcode: sku, categoryCode: 'DM01', unitCode: 'DVT01',
      supplierId: 'NCC001', salePrice: 100000, costPrice: 40000, taxRate: 0, stockQty: 10,
      expiryDate: dayFromNow(2), ...overrides } });
  const sell = async (qty, extras = {}) => (await request('POST', '/api/pos/checkout', { token: cashier, status: 201,
    body: { paymentMethod: 'CARD', paymentRef: sku + '-SALE', items: [{ productId: product.id, qty }], ...extras } })).item;
  const approve = async (orderId, qty) => {
    const { item } = await request('POST', '/api/returns', { token: cashier, status: 201,
      body: { orderId, reason: 'Return fixture', restock: true, items: [{ productId: product.id, qty }] } });
    return (await request('POST', `/api/returns/${item.id}/approve`, { token: manager })).item;
  };
  const purchase = async (qty, cost) => {
    const { item } = await request('POST', '/api/purchases', { token: warehouse, status: 201,
      body: { supplierId: product.supplierId, items: [{ productId: product.id, qty, unitCost: cost, expiryDate: dayFromNow(32) }] } });
    await request('POST', `/api/purchases/${item.id}/confirm`, { token: manager });
  };
  const getProduct = async () => (await request('GET', '/api/products/' + product.id, { token: manager })).item;
  const report = (day) => request('GET', `/api/reports/sales?categoryCode=DM01&fromDate=${day}&toDate=${day}`, { token: manager });
  return { db, request, manager, cashier, product, sell, approve, purchase, getProduct, report, refreshAuth };
}

test('Issue #12: split refunds account for loyalty already recovered in cash', async (t) => {
  const { request, manager, cashier, sell, approve } = await returnFixture(t, 'RF-LOYALTY-12');
  const { item: customer } = await request('POST', '/api/customers', { token: cashier, status: 201,
    body: { name: 'Refund points fixture', phone: '0917000012' } });
  const sale = await sell(2, { customerId: customer.id });
  assert.equal(sale.pointsEarned, 10);
  await request('POST', `/api/customers/${customer.id}/points/adjust`, { token: manager, status: 201,
    body: { delta: -sale.pointsEarned, reason: 'Spent earned points prior to return' } });
  const first = await approve(sale.id, 1);
  const last = await approve(sale.id, 1);
  assert.deepEqual([first.pointShortfallDeduction, last.pointShortfallDeduction], [5000, 5000]);
  assert.equal(first.refundAmount + last.refundAmount, 190000);
});

test('Issue #14: returns restore original sale cost after a higher-priced purchase', async (t) => {
  const { sell, approve, purchase, getProduct } = await returnFixture(t, 'RF-VALUE-14');
  const sale = await sell(10);
  await purchase(10, 80000);
  assert.equal((await getProduct()).inventoryValue, 800000);
  await approve(sale.id, 10);
  const after = await getProduct();
  assert.equal(after.stockQty, 20);
  assert.equal(after.costPrice, 60000);
  assert.equal(after.inventoryValue, 1200000);
});

test('Issues #15 and #16: a mixed return keeps expired stock separate in reports and on the stock card', async (t) => {
  const { db, product, sell, approve, purchase, report, getProduct, refreshAuth } = await returnFixture(t, 'RF-EXPIRY-15', { stockQty: 2 });
  await purchase(4, 40000);
  const sale = await sell(3);
  const allocations = db.prepare('SELECT batch_id, qty FROM order_item_batches WHERE order_id = ? ORDER BY id').all(sale.id);
  assert.deepEqual(allocations.map((row) => row.qty), [2, 1]);
  // Return one unit while its original lot is still sellable.
  await approve(sale.id, 1);
  const { expiry_date } = db.prepare('SELECT expiry_date FROM product_batches WHERE id = ?').get(allocations[0].batch_id);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(expiry_date + 'T00:01:00+07:00') });
  await refreshAuth();
  const result = await approve(sale.id, 2);
  const rows = db.prepare(`SELECT doc_type, stock_before, delta, stock_after FROM stock_movements
    WHERE product_id = ? AND (doc_id = ? OR doc_type = 'HET_HAN_KHOA_LO') ORDER BY rowid`).all(product.id, result.id);
  assert.deepEqual(rows.map((row) => [row.doc_type, row.stock_before, row.delta, row.stock_after]), [
    ['HET_HAN_KHOA_LO', 4, -1, 3], ['TRA_HANG_HET_HAN', 3, 0, 3], ['TRA_HANG', 3, 1, 4],
  ]);
  assert.equal((await getProduct()).stockQty, 4);
  const salesReport = await report(expiry_date);
  assert.equal(salesReport.summary.restockedQtyTotal, 1);
  assert.equal(salesReport.summary.nonRestockedQtyTotal, 1);
  assert.equal(salesReport.summary.restockedReturnCogs, 40000);
  assert.equal(salesReport.summary.nonRestockedReturnCogs, 40000);
  // A restored legacy return predates the new column but still has its original stock card.
  db.prepare('UPDATE return_items SET restocked_qty = NULL WHERE return_id = ?').run(result.id);
  assert.equal((await report(expiry_date)).summary.restockedReturnCogs, 40000);
});

test('Issue #7: independent device sequences and previously printed receipts can coexist', async (t) => {
  const { request, login } = await setup(t);
  const token = await login('thungan');
  const { item: product } = await request('GET', '/api/products/SP001', { token });
  const body = {
    items: [{ productId: product.id, qty: 1 }], paymentMethod: 'CARD',
    offlineQuote: { totalAmount: product.salePrice + Math.round(product.salePrice * product.taxRate / 100), shiftId: null,
      lines: [{ productId: product.id, unitPrice: product.salePrice, taxRate: product.taxRate,
        conversionFactor: 1, taxCategory: 'TAXABLE' }] },
  };
  const receipts = ['CN01-POS-01-000001', ...['a', 'b'].map((device) => 'CN01-POS-01-' + device.repeat(32) + '-000001')];
  const ids = [];
  for (const [index, offlineReceiptId] of receipts.entries()) {
    const sale = { ...body, offlineReceiptId, paymentRef: 'DEVICE-7-' + index };
    const key = 'device-key-7-' + index;
    const { item } = await request('POST', '/api/pos/checkout', { token, key, status: 201, body: sale });
    const retry = await request('POST', '/api/pos/checkout', { token, key, body: sale });
    assert.equal(retry.item.id, item.id);
    assert.equal(retry.item.offlineReceiptId, offlineReceiptId);
    ids.push(item.id);
  }
  assert.equal(new Set(ids).size, receipts.length);
  await request('POST', '/api/pos/checkout', { token, key: 'device-key-other', status: 400,
    body: { ...body, offlineReceiptId: receipts[1].replace('CN01', 'CN02'), paymentRef: 'DEVICE-7-OTHER' } });
});

test('Issue #18: an offline sale retains its Vietnamese business day on replay after midnight', async (t) => {
  const { db, request, login } = await setup(t);
  const nextDay = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const localMidnight = Date.parse(nextDay + 'T00:00:00+07:00');
  const offlineSoldAt = new Date(localMidnight - 120000).toISOString();
  const postedAt = new Date(localMidnight + 120000).toISOString();
  const priorDay = new Date(localMidnight - 120000 + 7 * 3600000).toISOString().slice(0, 10);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(postedAt) });
  const [cashier, manager] = await Promise.all(['thungan', 'quanly'].map(login));
  const { item: product } = await request('GET', '/api/products/SP001', { token: manager });
  const totalAmount = product.salePrice + Math.round(product.salePrice * product.taxRate / 100);
  const body = { items: [{ productId: product.id, qty: 1 }], paymentMethod: 'CARD', paymentRef: 'BUSINESS-DAY-18',
    offlineReceiptId: 'CN01-POS-01-000091', offlineSoldAt,
    offlineQuote: { totalAmount, shiftId: null, lines: [{ productId: product.id, unitPrice: product.salePrice,
      taxRate: product.taxRate, conversionFactor: 1, taxCategory: 'TAXABLE' }] } };
  const revenue = async (day) => (await request('GET', `/api/reports/sales?fromDate=${day}&toDate=${day}`,
    { token: manager })).summary.grossCollected;
  const [previousRevenue, nextRevenue] = await Promise.all([revenue(priorDay), revenue(nextDay)]);
  const key = 'business-day-18';
  const future = await request('POST', '/api/pos/checkout', { token: cashier, key, status: 400,
    body: { ...body, offlineSoldAt: new Date(localMidnight + 180000).toISOString() } });
  assert.equal(future.error.code, 'INVALID_OFFLINE_SOLD_AT');
  const { item } = await request('POST', '/api/pos/checkout', { token: cashier, key, status: 201, body });
  assert.equal(item.soldAt, offlineSoldAt);
  assert.equal(item.createdAt, postedAt);
  const replay = await request('POST', '/api/pos/checkout', { token: cashier, key, body });
  assert.equal(replay.item.id, item.id);
  assert.equal(replay.item.soldAt, offlineSoldAt);
  const differentDate = await request('POST', '/api/pos/checkout', { token: cashier, key, status: 409,
    body: { ...body, offlineSoldAt: postedAt } });
  assert.equal(differentDate.error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  const stamps = db.prepare('SELECT offline_sold_at, created_at, einvoice_issued_at FROM orders WHERE id = ?').get(item.id);
  assert.deepEqual(Object.values(stamps), [offlineSoldAt, postedAt, null]);
  assert.equal(await revenue(priorDay), previousRevenue + totalAmount);
  assert.equal(await revenue(nextDay), nextRevenue);
});

test('Issue #8: a closed shift keeps its closing figures when a supervisor posts offline cash', async (t) => {
  const { db, request, login } = await setup(t);
  const [cashier, manager, admin] = await Promise.all(['thungan', 'quanly', 'admin'].map(login));
  const product = (await request('GET', '/api/products/SP001', { token: manager })).item;
  const open = async () => (await request('POST', '/api/shifts/open', { token: cashier, status: 201,
    body: { openingCash: 10000 } })).item;
  const originalShift = await open();
  const offlineSoldAt = new Date().toISOString();
  const totalAmount = product.salePrice + Math.round(product.salePrice * product.taxRate / 100);
  const checkout = { items: [{ productId: product.id, qty: 1 }], offlineReceiptId: 'CN01-POS-01-000081', offlineSoldAt,
    payments: [{ method: 'CARD', amount: totalAmount - 1000, paymentRef: 'CASH-RECON-8' },
      { method: 'CASH', amount: 1000, receivedAmount: 2000 }],
    offlineQuote: { totalAmount, shiftId: originalShift.id, lines: [{ productId: product.id, unitPrice: product.salePrice,
      taxRate: product.taxRate, conversionFactor: 1, taxCategory: 'TAXABLE' }] } };
  const approval = { supervisorUsername: 'quanly', pin: '2468', reason: 'Khớp phiếu thu tại quầy' };
  await request('PUT', '/api/auth/supervisor-pin', { token: manager, body: { pin: approval.pin, currentPassword: '123456' } });
  const key = 'closed-shift-8';
  const reconcile = (status, sale = checkout, proof = approval) => request('POST', '/api/pos/offline-reconcile', {
    token: cashier, key, status, body: { checkout: sale, approval: proof },
  });
  assert.equal((await reconcile(409)).error.code, 'INVALID_OFFLINE_RECONCILIATION_SHIFT');
  await request('POST', `/api/shifts/${originalShift.id}/close`, { token: cashier, body: { actualCash: 10000 } });
  const activeShift = await open();
  const readShift = (id) => db.prepare('SELECT * FROM cashier_shifts WHERE id = ?').get(id);
  const closedSnapshot = readShift(originalShift.id);
  const currentSnapshot = readShift(activeShift.id);
  assert.equal((await request('POST', '/api/pos/checkout', { token: cashier, key, status: 409,
    body: { ...checkout, offlineReconciliation: { approvedBy: 'NV002' } } })).error.code, 'OFFLINE_SHIFT_CONFLICT');
  assert.equal((await reconcile(403, checkout, { ...approval, pin: '1111' })).error.code, 'SUPERVISOR_PIN_INVALID');
  assert.equal((await reconcile(409, { ...checkout, offlineQuote: { ...checkout.offlineQuote,
    totalAmount: totalAmount + 100 } })).error.code, 'OFFLINE_PRICE_CONFLICT');
  assert.equal((await reconcile(400, { ...checkout, items: [{ productId: product.id, qty: 99999 }] })).error.code, 'INSUFFICIENT_STOCK');
  assert.equal(db.prepare('SELECT count(*) AS qty FROM shift_offline_adjustments').get().qty, 0);

  const { item } = await reconcile(201);
  assert.equal(item.offlineReceiptId, checkout.offlineReceiptId);
  assert.equal(item.soldAt, offlineSoldAt);
  assert.equal(item.shiftId, originalShift.id);
  const retry = await request('POST', '/api/pos/checkout', { token: cashier, key, body: checkout });
  assert.equal(retry.item.id, item.id);
  assert.equal(retry.idempotentReplay, true);
  assert.equal(db.prepare('SELECT stock_qty AS qty FROM products WHERE id = ?').get(product.id).qty, product.stockQty - 1);
  assert.deepEqual(readShift(originalShift.id), closedSnapshot);
  assert.deepEqual(readShift(activeShift.id), currentSnapshot);
  assert.equal((await request('GET', '/api/shifts/current', { token: cashier })).shift.orderCount, 0);
  const listAdjustments = async () => (await request('GET', '/api/shifts?status=DaDong', { token: manager }))
    .items.find((row) => row.id === originalShift.id).offlineAdjustments;
  const approvedBy = db.prepare("SELECT id FROM users WHERE username = 'quanly'").get().id;
  const [adjustment] = await listAdjustments();
  assert.deepEqual(adjustment, { orderId: item.id, receiptId: checkout.offlineReceiptId, amount: 1000,
    approvedBy, reason: approval.reason, createdAt: item.createdAt });
  const audit = db.prepare("SELECT detail FROM audit_logs WHERE action = 'OFFLINE_CASH_RECONCILED' AND entity_id = ?").all(originalShift.id);
  assert.deepEqual(audit.map((row) => row.detail), [checkout.offlineReceiptId]);
  const backup = await request('GET', '/api/system/backup', { token: admin });
  assert.equal(backup.data.shiftOfflineAdjustments.length, 1);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const beforeRestore = changes();
  for (const change of [{ amount: totalAmount }, { shift_id: activeShift.id }, { approved_by: closedSnapshot.cashier_id }]) {
    const inconsistent = structuredClone(backup);
    Object.assign(inconsistent.data.shiftOfflineAdjustments[0], change);
    const rejected = await request('POST', '/api/system/restore', { token: admin, status: 400, body: inconsistent });
    assert.equal(rejected.error.code, 'INVALID_BACKUP_INVARIANT');
    assert.equal(changes(), beforeRestore);
  }
  await request('POST', '/api/system/restore', { token: admin, body: backup });
  const afterRestore = await request('POST', '/api/pos/checkout', { token: cashier, key, body: checkout });
  assert.equal(afterRestore.idempotentReplay, true);
  assert.equal(afterRestore.item.id, item.id);
  assert.equal(db.prepare('SELECT stock_qty FROM products WHERE id=?').get(product.id).stock_qty, product.stockQty - 1);
  assert.deepEqual(await listAdjustments(), [adjustment]);
  assert.deepEqual(readShift(originalShift.id), closedSnapshot);
});

test('restore rejects a wrong movement before replacing SQLite data, then accepts the clean export', async (t) => {
  const source = await setup(t);
  const target = await setup(t);
  const token = await target.login('admin');
  const backup = await source.request('GET', '/api/system/backup', { token: await source.login('admin') });
  const sample = backup.data.stockMovements.at(-1);
  assert.ok(sample);
  const count = () => target.db.prepare('SELECT total_changes() AS n').get().n;
  const before = count();
  for (const [change, expected] of [
    [{ delta: sample.delta + 1 }, 'INVALID_BACKUP_INVARIANT'],
    [{ stock_before: -1, delta: 1, stock_after: 0 }, 'INVALID_BACKUP_INVARIANT'],
    [{ stock_before: 2 ** 53 }, 'INVALID_BACKUP_ROW'],
  ]) {
    const body = structuredClone(backup);
    Object.assign(body.data.stockMovements.at(-1), change);
    const rejected = await target.request('POST', '/api/system/restore', { token, body, status: 400 });
    assert.equal(rejected.error.code, expected);
    assert.equal(count(), before);
  }
  await target.request('POST', '/api/system/restore', { token, body: backup });
  assert.deepEqual(target.db.prepare('PRAGMA foreign_key_check').all(), []);
});

function busyQueue() {
  const rows = ['A', 'B', 'C'].map((key) => ({ key, createdAt: '2026-12-16T01:00:00.000Z', body: { offlineReceiptId: key } }));
  const attempts = [];
  const timers = new Map();
  const busy = Object.assign(new Error('busy'), { status: 503, code: 'DB_BUSY_RETRYABLE', retryable: true });
  const storage = {
    list: async () => structuredClone(rows),
    saveResult: async (result) => { rows.find((row) => row.key === result.key).result = result; },
    listExceptions: async () => [],
  };
  const context = vm.createContext({
    window: { addEventListener() {} }, navigator: { onLine: true }, indexedDB: {}, atob, setInterval() {},
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(id) { timers.delete(id); },
    RetailOfflinePos: { createStore: () => storage, replayOrders },
    store: { user: { id: 'cashier' }, hasPermission: () => true },
    activeBranchContext: { branchId: 'CN01', registerId: 'POS-01' },
    getAuthToken: () => 'fixture.' + btoa(JSON.stringify({ sub: 'cashier', exp: 4102444800 })) + '.fixture',
    apiRequest: async () => ({}), loadPosData: async () => {}, modalContext: null,
    api: {
      async checkoutPos(body, key) {
        attempts.push([key, body.offlineReceiptId]);
        if (key === 'B' && context.busy) throw busy;
        return { item: { id: 'order-' + key } };
      },
      async reconcileOfflineCheckout() { throw busy; },
    },
    busy: true,
  });
  vm.runInContext(readFileSync(require.resolve('../src/features/offline-checkout.js'), 'utf8'), context);
  async function tick(ms) {
    assert.equal(timers.size, 1, 'exactly one retry should be scheduled');
    const [[callback, delay]] = timers;
    assert.equal(delay, ms);
    timers.delete(callback);
    callback();
    await vm.runInContext('offlineSyncPromise', context)?.catch((e) => assert.equal(e, busy));
  }
  return { context, rows, attempts, timers, tick, busy };
}

test('RF-09 a busy queue resumes without reload and keeps receipt identity and order', async () => {
  const { context, rows, attempts, timers, tick, busy } = busyQueue();
  const original = structuredClone(rows);
  await assert.rejects(context.syncOfflineOrders(), (e) => e === busy);
  assert.equal(rows[0].result.status, 'SYNCED');
  assert.deepEqual(rows.slice(1), original.slice(1));
  assert.equal(context.posIsOffline(), false);
  await tick(1000);
  context.busy = false;
  await tick(2000);
  assert.deepEqual(attempts, ['A', 'B', 'B', 'B', 'C'].map((key) => [key, key]));
  assert.deepEqual(rows.map((r) => r.result.orderId), ['order-A', 'order-B', 'order-C']);
  assert.equal(timers.size, 0);
});

test('RF-09 retries stop after three delays and a manual sync cancels a pending timer', async () => {
  const { context, attempts, timers, tick } = busyQueue();
  await assert.rejects(context.syncOfflineOrders(), { code: 'DB_BUSY_RETRYABLE' });
  for (const delay of [1000, 2000, 4000]) await tick(delay);
  assert.equal(timers.size, 0);
  assert.equal(attempts.length, 5);
  await assert.rejects(context.syncOfflineOrders(), { code: 'DB_BUSY_RETRYABLE' });
  assert.equal(timers.size, 1);
  context.busy = false;
  await context.syncOfflineOrders();
  assert.equal(timers.size, 0);
});

test('RF-09 a pending timer cannot resume in a changed session, register or conflict', async () => {
  for (const change of [
    (ctx) => { ctx.store.user = { id: 'other' }; },
    (ctx) => { ctx.activeBranchContext = { branchId: 'CN01', registerId: 'POS-02' }; },
    (ctx) => { ctx.getAuthToken = () => ''; },
    (ctx) => { ctx.navigator.onLine = false; },
    (_, rows) => { rows[1].result = { status: 'CONFLICT', code: 'OFFLINE_SHIFT_CONFLICT' }; },
  ]) {
    const { context, rows, attempts, tick, timers } = busyQueue();
    await assert.rejects(context.syncOfflineOrders(), { code: 'DB_BUSY_RETRYABLE' });
    change(context, rows);
    await tick(1000);
    assert.equal(attempts.length, 2);
    assert.equal(timers.size, 0);
  }
});

test('RF-09 manager approval and existing conflicts never schedule automatic checkout', async () => {
  const { context, rows, timers, busy } = busyQueue();
  rows[0].result = { status: 'SYNCED' };
  rows[1].result = { status: 'CONFLICT', code: 'OFFLINE_SHIFT_CONFLICT' };
  await assert.rejects(context.syncOfflineOrders({ key: 'B', approval: {} }), (e) => e === busy);
  await assert.rejects(context.syncOfflineOrders(), (e) => e === busy);
  assert.equal(timers.size, 0);
  assert.equal(rows[1].result.code, 'OFFLINE_SHIFT_CONFLICT');
});
