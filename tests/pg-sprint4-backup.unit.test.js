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
