'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { validateMovements } = require('../src/server/bll/backupStock');
const { inspectStock } = require('../scripts/check-backup-stock.cjs');

function move(before, delta, after, second = 0, branch = 'CN01') {
  return {
    product_id: 'private-product',
    branch_id: branch,
    stock_before: before,
    delta,
    stock_after: after,
    created_at: '2026-12-15T16:00:0' + second + '.000Z',
  };
}

function snapshot() {
  return {
    schemaVersion: 'retailflow-sqlite-v2',
    exportedAt: '2026-12-15T17:01:00.000Z',
    data: {
      products: [{ id: 'private-product', stock_qty: 7 }],
      branchInventory: [],
      productBatches: [
        {
          product_id: 'private-product',
          branch_id: 'CN01',
          status: 'ConHan',
          expiry_date: '',
          qty_remaining: 7,
        },
      ],
      stockMovements: [move(10, -3, 7, 1), move(0, 10, 10)],
    },
  };
}

test('restore checks equation, signs, safe JSON integers and exact PostgreSQL int8', () => {
  const n = '9007199254740993';
  validateMovements([move(n, -1, '9007199254740992'), move(7, -7, 0)], true);
  for (const row of [move(n, -1, n), move(-1, 1, 0), move(1, -2, -1), move(10, -3, 8)]) {
    assert.throws(() => validateMovements([row], true), { code: 'INVALID_BACKUP_INVARIANT' });
  }
  for (const value of [
    null,
    false,
    undefined,
    0.5,
    '01',
    '5',
    2 ** 53,
    '9223372036854775808',
    '1e9',
  ]) {
    assert.throws(() => validateMovements([move(0, value, value)], true), {
      code: 'INVALID_BACKUP_ROW',
    });
  }
  assert.throws(() => validateMovements([move(0, n, n)], false), { code: 'INVALID_BACKUP_ROW' });
});

test('offline check uses the export day in Vietnam, excludes quarantined lots and separates branches', () => {
  const s = snapshot();
  const lot = s.data.productBatches[0];
  s.data.productBatches.push({ ...lot, status: 'HetHan', qty_remaining: 10 });
  assert.equal(inspectStock(s).review, false);
  lot.expiry_date = '2026-12-16';
  const report = inspectStock(s);
  assert.equal(report.pendingExpiryPairs, 1);
  assert.equal(report.balanceMismatchPairs, 0);
  assert.equal(report.review, true);
  s.exportedAt = '2026-12-15T16:59:59.999Z';
  assert.equal(inspectStock(s).review, false);
  lot.branch_id = 'CN02';
  assert.equal(inspectStock(s).balanceMismatchPairs, 2);
});

test('offline check distinguishes discontinuity, ambiguous timestamps, missing history and branch isolation', () => {
  const s = snapshot();
  const rows = s.data.stockMovements;
  rows.push(move(12, -2, 10, 2));
  const copy = structuredClone(s);
  assert.equal(inspectStock(s).discontinuousPairs, 1);
  assert.deepEqual(s, copy);
  rows.push(move(7, 5, 12, 2));
  assert.equal(inspectStock(s).ambiguousPairs, 1);
  assert.equal(inspectStock(s).ambiguousShare, 1);
  assert.equal(inspectStock(s).discontinuousPairs, 0);
  s.data.stockMovements = [move(0, 7, 7), move(0, 3, 3, 0, 'CN02')];
  assert.equal(inspectStock(s).ambiguousPairs, 0);
  delete s.data.stockMovements;
  s.schemaVersion = 'retailflow-sqlite-v1';
  assert.equal(inspectStock(s).historyAvailable, false);
  assert.equal(inspectStock(s).review, true);
});

test('offline CLI only emits aggregate counters, with distinct status for review and invalid input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-stock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private-name.json');
  const s = snapshot();
  const check = (status) => {
    const raw = JSON.stringify(s);
    fs.writeFileSync(file, raw);
    const res = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../scripts/check-backup-stock.cjs'), file],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, status, res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /private-|stock_before/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  };
  check(0);
  s.padding = '';
  s.padding = 'x'.repeat(10 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(s)));
  check(0);
  s.padding += 'x';
  check(1);
  delete s.padding;
  s.data.products[0].stock_qty = 8;
  check(2);
  s.data.stockMovements[0].delta = 0;
  check(1);
});
