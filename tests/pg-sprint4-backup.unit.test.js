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
const { documents, resetParams, projectValue } = require('../src/server/dal/pgBackup');
const { reconcileBackupLedger } = require('../scripts/verify-backup-ledger.cjs');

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
  assert.equal(normalize('int8', '9223372036854775807'), '9223372036854775807');
  assert.equal(normalize('int8', '-9223372036854775808'), '-9223372036854775808');
  assert.equal(normalize('int8', 9007199254740993n), '9007199254740993');
  assert.throws(() => normalize('int8', 9007199254740992), RangeError);
  assert.throws(() => normalize('int8', '9223372036854775808'), RangeError);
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

test('Issue #62: PG restore rejects valid-digest stock_movements drift/negatives before transaction and preserves int64', () => {
  assert.equal(projectValue({ name: 'stock_before', type: 'int8' }), '"stock_before"::text AS "stock_before"');
  let txCalls = 0;
  const service = new SystemService(
    {
      engine: 'postgres',
      transaction() {
        txCalls++;
        throw Error('Unexpected transaction');
      },
    },
    {},
  );
  const admin = { role_code: 'ADMIN' };
  const makeWithMovement = (row) => {
    const snap = manifest();
    snap.data.branches.push({ id: 'CN01', name: 'Chi nhánh chính' });
    snap.counts.branches = 1;
    const productStock =
      row.stock_after !== undefined && !String(row.stock_after).startsWith('-')
        ? row.stock_after
        : 7;
    snap.data.products.push({ id: 'SP001', sku: 'SP001', stock_qty: productStock });
    snap.counts.products = 1;
    snap.data.stockMovements.push({
      id: 'MOV-1',
      product_id: 'SP001',
      stock_before: 10,
      delta: -3,
      stock_after: 7,
      doc_type: 'BAN_HANG',
      doc_id: 'HD001',
      batch_code: 'LO1',
      actor_id: 'NV001',
      actor_name: 'Admin',
      note: '',
      created_at: '2026-05-01T10:00:00.000Z',
      branch_id: 'CN01',
      ...row,
    });
    snap.counts.stockMovements = 1;
    snap.digest = digest(snap);
    return snap;
  };

  // Formula mismatch (10 + (-3) != 8), negative balances, and >2^53 off-by-1 all reject before tx
  for (const badRow of [
    { stock_before: 10, delta: -3, stock_after: 8 },
    { stock_before: -1, delta: 2, stock_after: 1 },
    { stock_before: 1, delta: -2, stock_after: -1 },
    { stock_before: '9007199254740992', delta: 0, stock_after: '9007199254740993' },
  ]) {
    const snap = makeWithMovement(badRow);
    assert.throws(() => service.restoreBackupSnapshot(admin, snap), {
      statusCode: 400,
      code: 'INVALID_BACKUP_INVARIANT',
    });
    const report = reconcileBackupLedger(snap);
    assert.equal(report.ok, false);
    assert.equal(report.status, 'INVALID');
    assert.ok(report.errors.length >= 1);
  }
  assert.equal(txCalls, 0);

  // Valid 64-bit integer movement passes validate() and offline reconciliation
  const valid64 = makeWithMovement({
    stock_before: '9007199254740992',
    delta: 1,
    stock_after: '9007199254740993',
  });
  validate(valid64);
  const okReport = reconcileBackupLedger(valid64);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.errors.length, 0);
});
