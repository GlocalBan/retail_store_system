'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseOptions, failure } = require('../scripts/migrate-sqlite-to-pg.cjs');
const {
  plan,
  convert,
  signature,
  tieOut,
  controls,
  withCopies,
} = require('../src/server/dal/pgSqliteMigrator');
const { resetParams, documents } = require('../src/server/dal/pgBackup');

const args = ['--erp-sqlite', 'source-a', '--gateway-sqlite', 'source-b'];
const schema = [{ table: 'parent' }, { table: 'child' }];

test('migration CLI requires both sources and unambiguous flags', () => {
  for (const invalid of [
    [],
    args.slice(0, 2),
    [...args, '--verify-only', '--truncate-target'],
    [...args, '--verify-only', '--dry-run'],
    [...args, '--dry-run', '--dry-run'],
    [...args, '--truncate'],
  ])
    assert.throws(() => parseOptions(invalid), /INVALID_OPTIONS/);
  assert.deepEqual(parseOptions(args).files, { erp: 'source-a', gateway: 'source-b' });
});

test('migration preview preserves dependency order and populated targets fail closed', () => {
  for (const flag of ['--dry-run', '--verify-only']) {
    const p = plan(schema, false, parseOptions([...args, flag]));
    assert.equal(p.write, false);
    assert.deepEqual(p.order, ['parent', 'child']);
  }
  assert.throws(() => plan(schema, true, parseOptions(args)), /TARGET_NOT_EMPTY/);
  assert.equal(plan(schema, true, parseOptions([...args, '--truncate-target'])).mode, 'replace');
  assert.equal(plan(schema, true, parseOptions([...args, '--verify-only'])).write, false);
  assert.equal(
    plan(schema, true, parseOptions([...args, '--truncate-target', '--dry-run'])).write,
    false,
  );
});

test('migration digest orders composite keys and detects changes at equal counts', () => {
  const def = { columns: [{ name: 'a', pk: true }, { name: 'b', pk: true }, { name: 'v' }] };
  const rows = [
    { a: 1, b: 'B', v: 'Hạt %_' },
    { a: 1, b: 'A', v: null },
  ];
  const summary = (data) => ({ tables: { items: signature(def, data) }, controls: { stock: '0' } });
  const before = summary(rows);
  assert.ok(tieOut(before, summary([...rows].reverse())).match);
  assert.equal(tieOut(before, summary([{ ...rows[0], v: 'khác' }, rows[1]])).match, false);
  assert.equal(tieOut(before, summary(rows.slice(1))).match, false);
  assert.equal(tieOut(before, { ...before, controls: { stock: '1' } }).match, false);
});

test('migration preserves integers, scale, empty dates, UTC+7 midnight and both epoch units', () => {
  const stamp = { type: 'timestamptz' };
  assert.equal(convert({ type: 'int8' }, 9007199254740993n), '9007199254740993');
  assert.equal(convert({ type: 'numeric' }, '12000000000000.1234'), '12000000000000.1234');
  assert.equal(convert({ type: 'numeric' }, 42n), '42.0000');
  assert.throws(() => convert({ type: 'numeric' }, '1.23456'), /INVALID_DECIMAL/);
  assert.equal(convert({ type: 'date' }, ''), null);
  assert.throws(() => convert({ type: 'numeric' }, '-0.5'), /INVALID_DECIMAL/);
  assert.equal(convert({ type: 'bool' }, 1n), 1);
  assert.equal(convert(stamp, '2030-02-02T00:00:00.123456+07:00'), '2030-02-01T17:00:00.123456Z');
  assert.equal(convert(stamp, '2026-01-01 00:00:00'), '2026-01-01T00:00:00.000Z');
  assert.equal(
    convert(stamp, 1000n),
    convert({ ...stamp, tab: 'revoked_tokens', name: 'expires_at' }, 1n),
  );
});

test('migration ledger refuses offsetting branch differences and includes exact VND totals', () => {
  const c = controls(
    {
      products: [{ id: 'P', stock_qty: 1 }],
      branch_inventory: [{ branch_id: 'B', product_id: 'P', stock_qty: 1 }],
      product_batches: [
        { branch_id: 'CN01', product_id: 'P', status: 'ConHan', qty_remaining: 2 },
        {
          branch_id: 'B',
          product_id: 'P',
          status: 'ConHan',
          qty_remaining: 1,
          expiry_date: '2026-12-12',
        },
      ],
      orders: [{ total_amount: '9007199254740993' }, { total_amount: 7 }],
      cashier_shifts: [{ actual_cash: 12 }],
      supplier_payables: [{ balance_amount: 9 }],
      b2b_outbox_events: [],
      b2b_inbox_events: [],
    },
    '2026-12-12',
  );
  assert.equal(c.stock, c.eligibleBatches);
  assert.equal(c.stockMismatches, 2);
  assert.equal(c.orders, '9007199254741000');
  assert.equal(c.shifts.actual_cash, '12');
  assert.equal(c.payables, '9');
});

test('migration resets populated and unused sequences including payables', () => {
  assert.equal(documents.length, 6);
  assert.ok(documents.some((d) => d[2] === 'payable_doc_seq'));
  for (const name of ['order_payments_id_seq', ...documents.map((d) => d[2])]) {
    assert.deepEqual(resetParams(name, null), [name, '1', false]);
    assert.deepEqual(resetParams(name, '70001'), [name, '70001', true]);
  }
});

test('migration removes both disposable copies on failure and omits paths and driver detail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-copy-test-'));
  const files = { erp: join(root, 'erp.db'), gateway: join(root, 'gateway.db') };
  let copy;
  try {
    for (const file of Object.values(files))
      for (const suffix of ['', '-shm', '-wal']) writeFileSync(file + suffix, 'fixture');
    await assert.rejects(
      withCopies(files, async (tmp) => {
        copy = tmp;
        for (const path of Object.values(tmp))
          for (const suffix of ['', '-shm', '-wal']) assert.ok(existsSync(path + suffix));
        throw Error('stop-copy');
      }),
      /stop-copy/,
    );
    for (const file of Object.values(copy)) assert.ok(!existsSync(file));
    const message = String.fromCharCode(81, 58, 92) + 'private';
    assert.deepEqual(failure(Object.assign(Error(message), { code: '23503', detail: root })), {
      ok: false,
      error: 'MIGRATION_FAILED',
      sqlstate: '23503',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
