'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SystemService } = require('../src/server/bll/systemService');
const {
  version,
  tables,
  digest,
  validate,
  validateRows,
  normalize,
  safeText,
  cleanRow,
} = require('../src/server/bll/pgBackupFormat');
const { documents, resetParams } = require('../src/server/dal/pgBackup');

function manifest() {
  const data = Object.fromEntries(Array.from(tables.values(), (key) => [key, []]));
  const counts = Object.fromEntries(Object.keys(data).map((key) => [key, 0]));
  const snapshot = {
    schemaVersion: version,
    exportedBy: 'admin',
    exportedAt: '2026-05-02T00:00:00.000Z',
    userStubs: [],
    storeConfig: {},
    data,
    counts,
  };
  return { ...snapshot, digest: digest(snapshot) };
}

test('backup checksum covers metadata and rows independently of object key order', () => {
  const snapshot = manifest();
  assert.equal(tables.size, 64);
  assert.match(snapshot.digest, /^[a-f0-9]{64}$/);
  validate({ ...snapshot, data: Object.fromEntries(Object.entries(snapshot.data).reverse()) });
  snapshot.exportedBy = 'changed';
  assert.throws(() => validate(snapshot), { code: 'INVALID_BACKUP_DIGEST' });
  snapshot.digest = digest(snapshot);
  snapshot.data.orders.push({ id: 'HD01' });
  assert.throws(() => validate(snapshot), { code: 'INVALID_BACKUP_DIGEST' });
  snapshot.digest = digest(snapshot);
  assert.throws(() => validate(snapshot), { code: 'INVALID_BACKUP_TABLE' });
  delete snapshot.data.orders;
  snapshot.digest = digest(snapshot);
  assert.throws(() => validate(snapshot), { code: 'INVALID_BACKUP_TABLE' });
});

test('PostgreSQL backup and restore require ADMIN and reject corrupt input before a storage transaction', () => {
  let calls = 0;
  const service = new SystemService(
    {
      engine: 'postgres',
      transaction() {
        calls++;
        throw Error('Unexpected transaction');
      },
    },
    {},
  );
  for (const actor of [null, { role_code: 'MANAGER' }, { role_code: 'SUPPLIER' }]) {
    assert.throws(() => service.exportBackupSnapshot(actor), { statusCode: 403 });
    assert.throws(() => service.restoreBackupSnapshot(actor, {}), { statusCode: 403 });
  }
  const actor = { role_code: 'ADMIN' };
  assert.throws(
    () => service.restoreBackupSnapshot(actor, { ...manifest(), schemaVersion: 'next' }),
    { code: 'INVALID_BACKUP_VERSION' },
  );
  assert.throws(
    () => service.restoreBackupSnapshot(actor, { ...manifest(), digest: '0'.repeat(64) }),
    { code: 'INVALID_BACKUP_DIGEST' },
  );
  assert.equal(calls, 0);
});

test('setval parameters preserve exact populated high water and start empty sequences at one', () => {
  assert.deepEqual(documents.map((d) => d[2]).sort(), [
    'order_doc_seq',
    'payable_doc_seq',
    'receipt_doc_seq',
    'return_doc_seq',
    'shift_doc_seq',
    'transfer_doc_seq',
  ]);
  for (const name of ['purchase_items_id_seq', ...documents.map((d) => d[2])]) {
    assert.deepEqual(resetParams(name, null), [name, '1', false]);
    assert.deepEqual(resetParams(name, '1'), [name, '1', true]);
    assert.deepEqual(resetParams(name, '9007199254740993'), [name, '9007199254740993', true]);
  }
});

test('snapshot codecs keep exact numeric, boolean, civil date and UTC microseconds', () => {
  assert.equal(normalize('numeric', '442.5600'), '442.5600');
  assert.equal(normalize('int8', '9007199254740993'), '9007199254740993');
  assert.equal(normalize('int8', '28'), 28);
  assert.equal(normalize('bool', true), 1);
  assert.equal(normalize('bool', false), 0);
  assert.equal(normalize('date', ''), null);
  assert.equal(normalize('date', '2028-02-29'), '2028-02-29');
  assert.equal(
    normalize('timestamptz', '2026-06-02T00:00:00.000123Z'),
    '2026-06-02T00:00:00.000123Z',
  );
  assert.equal(normalize('timestamptz', '2026-06-02T00:00:00+07:00'), '2026-06-01T17:00:00.000Z');
});

test('snapshot strips nested credentials and paths without changing signed B2B payloads', () => {
  const path = String.fromCharCode(81, 58, 92) + 'fixture';
  const value = JSON.stringify({
    nested: [{ accessToken: 'sensitive', password: 'sensitive', file: path }],
  });
  const clean = safeText('before_json', value);
  assert.ok(!clean.includes('sensitive') && !clean.includes('fixture'));
  assert.equal(safeText('note', path), '[redacted]');
  assert.equal(safeText('endpoint', 'http://gateway'), 'http://gateway');
  assert.throws(() => safeText('raw_body', value), { code: 'UNSAFE_BACKUP_CONTENT' });
  const raw = '{"eventId": "one", "payload": {"branchId":"CN01"}}';
  assert.equal(safeText('raw_body', raw), raw);
  const columns = ['ma_tham_so', 'gia_tri'].map((name) => ({ name, type: 'text' }));
  const config = { ma_tham_so: 'webhook_secret', gia_tri: 'sensitive' };
  assert.equal(cleanRow(config, columns).gia_tri, '[redacted]');
  const validateRow = (row) => validateRows([{ key: 'thamSo', columns }], { thamSo: [row] });
  assert.throws(() => validateRow(config), { code: 'INVALID_BACKUP_ROW' });
  assert.throws(() => validateRow({ ...config, extra: 1 }), { code: 'INVALID_BACKUP_COLUMN' });
});

test('stock report validates PG digest and retains exact large quantities and closing balances', () => {
  const { inspectStock } = require('../scripts/check-backup-stock.cjs');
  const snapshot = manifest();
  const n = '9007199254740993';
  snapshot.data.products.push({ id: 'P', stock_qty: n });
  snapshot.data.productBatches.push({
    product_id: 'P', branch_id: 'CN01', status: 'ConHan', expiry_date: null, qty_remaining: n,
  });
  snapshot.data.stockMovements.push({
    product_id: 'P', branch_id: 'CN01', stock_before: 0, delta: n, stock_after: n, created_at: snapshot.exportedAt,
  });
  for (const key of Object.keys(snapshot.data)) snapshot.counts[key] = snapshot.data[key].length;
  snapshot.digest = digest(snapshot);
  assert.equal(inspectStock(snapshot).review, false);
  snapshot.data.products[0].stock_qty = '9007199254740992';
  assert.throws(() => inspectStock(snapshot), { code: 'INVALID_BACKUP_DIGEST' });
  snapshot.digest = digest(snapshot);
  const report = inspectStock(snapshot);
  assert.equal(report.closingMismatchPairs, 1);
  assert.equal(report.balanceMismatchPairs, 1);
  snapshot.data.products[0].stock_qty = n;
  snapshot.exportedAt = '2026-12-15T17:01:00.000Z';
  snapshot.data.productBatches[0].expiry_date = '2026-12-16';
  snapshot.digest = digest(snapshot);
  assert.equal(inspectStock(snapshot).pendingExpiryPairs, 1);
});

function ledgerSnapshot() {
  const snap = { ...manifest(), schemaVersion: 'v2.1.0', formatVersion: 2, exportedAt: '2026-12-15T17:01:00.000Z' };
  const data = snap.data;
  const big = '9007199254740993';
  data.products.push({ id: 'P', stock_qty: big });
  data.branchInventory.push({ branch_id: 'CN02', product_id: 'P', stock_qty: 7 });
  data.productBatches.push(
    { branch_id: 'CN01', product_id: 'P', status: 'ConHan', expiry_date: null, qty_remaining: big },
    { branch_id: 'CN02', product_id: 'P', status: 'CanDate', expiry_date: '2026-12-16', qty_remaining: 2 },
    { branch_id: 'CN02', product_id: 'P', status: 'ConHan', expiry_date: '2026-12-17', qty_remaining: 5 },
    { branch_id: 'CN02', product_id: 'P', status: 'HetHan', expiry_date: '2026-12-15', qty_remaining: 11 },
  );
  data.customers.push({ id: 'C', loyalty_points: '9007199254740992' }, { id: 'D', loyalty_points: 0 });
  data.customerPointTransactions.push({ customer_id: 'C', delta_points: big }, { customer_id: 'C', delta_points: -1 });
  const sale = { branch_id: 'CN02', register_id: 'R', cashier_id: 'A' };
  data.cashierShifts.push({ ...sale, id: 'S', status: 'DaDong', opened_at: '2026-12-15T08:00:00.000Z',
    closed_at: '2026-12-15T15:00:00.000Z' });
  data.orders.push({ ...sale, id: 'O', shift_id: 'S', offline_receipt_id: 'CN02-R-000001',
    offline_sold_at: '2026-12-15T10:30:00.000Z', total_amount: 43000 });
  data.orderPayments.push({ order_id: 'O', method: 'CARD', amount: 42000 }, { order_id: 'O', method: 'CASH', amount: 1000 });
  data.shiftOfflineAdjustments.push({ order_id: 'O', shift_id: 'S', amount: 1000, approved_by: 'M' });
  return snap;
}

function preflight(snapshot) {
  let calls = 0;
  const service = new SystemService({ engine: 'postgres', transaction() { calls++; return Promise.resolve(); } }, {});
  for (const [key, rows] of Object.entries(snapshot.data)) snapshot.counts[key] = rows.length;
  snapshot.digest = digest(snapshot);
  service.restoreBackupSnapshot({ role_code: 'ADMIN' }, snapshot);
  return calls;
}

test('PG preflight accepts exact int8, pending expiry and fully swept stock without touching the snapshot', () => {
  for (const stock of [5, 7]) {
    const snapshot = ledgerSnapshot();
    snapshot.data.branchInventory[0].stock_qty = stock;
    const before = structuredClone(snapshot.data);
    assert.equal(preflight(snapshot), 1);
    assert.deepEqual(snapshot.data, before);
  }
});

for (const [label, alter] of [
  ['int8 stock drift', (d) => { d.products[0].stock_qty = '9007199254740992'; }],
  ['partial expiry gap', (d) => { d.branchInventory[0].stock_qty = 6; }],
  ['missing branch balance', (d) => { d.branchInventory = []; }],
  ['orphan positive balance', (d) => { d.productBatches = d.productBatches.filter((lot) => lot.branch_id !== 'CN02'); }],
  ['point ledger drift', (d) => { d.customers[0].loyalty_points = '9007199254740993'; }],
  ['missing point history', (d) => { d.customerPointTransactions = []; }],
  ['incorrect cash leg', (d) => { d.shiftOfflineAdjustments[0].amount = 43000; }],
  ['wrong register', (d) => { d.orders[0].register_id = 'OTHER'; }],
  ['sale outside shift', (d) => { d.orders[0].offline_sold_at = '2026-12-15T16:00:00.000Z'; }],
]) {
  test('PG preflight refuses ' + label + ' before transaction', () => {
    const snap = ledgerSnapshot();
    alter(snap.data);
    assert.throws(() => preflight(snap), { code: 'INVALID_BACKUP_INVARIANT', statusCode: 400 });
  });
}
