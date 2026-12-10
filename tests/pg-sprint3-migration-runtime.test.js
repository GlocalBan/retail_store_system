'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');

async function verifyHistoricalSequences(db) {
  const documents = [
    ['orders', 'HD', 'order_doc_seq'],
    ['returns', 'TH', 'return_doc_seq'],
    ['stock_transfers', 'STO-', 'transfer_doc_seq'],
    ['purchase_receipts', 'GRN', 'receipt_doc_seq'],
    ['cashier_shifts', 'CA', 'shift_doc_seq'],
  ];
  const rollback = new Error('fixture complete');
  await assert.rejects(
    db.transaction(async (tx) => {
      assert.equal((await tx.queryOne("SELECT to_regclass('orders') AS existing")).existing, null);
      for (const [table, prefix] of documents) {
        await tx.execute(
          'CREATE TABLE ' +
            table +
            '(id text PRIMARY KEY, cashier_id text, status text, branch_id text)',
        );
        await tx.execute('INSERT INTO ' + table + '(id,branch_id) VALUES ($1,$2),($3,$4),($5,$6)', [
          prefix + '0004',
          'A',
          prefix + '0100',
          'B',
          prefix + 'historical-uuid',
          'A',
        ]);
        await tx.execute('ALTER TABLE ' + table + ' ENABLE ROW LEVEL SECURITY');
        await tx.execute('ALTER TABLE ' + table + ' FORCE ROW LEVEL SECURITY');
        await tx.execute(
          'CREATE POLICY branch_access ON ' +
            table +
            " USING (branch_id=current_setting('app.current_branch_id',true) OR current_setting('app.scope_mode',true)='global')",
        );
      }
      await tx.queryOne("SELECT set_config('app.current_branch_id','A',true)");
      await tx.execute(
        readFileSync(
          resolve(__dirname, '../migrations/pg/erp/004_write_policies_and_sequences.sql'),
          'utf8',
        ),
      );
      for (const [, , sequence] of documents)
        assert.equal((await tx.queryOne('SELECT nextval($1::regclass) AS n', [sequence])).n, '101');
      throw rollback;
    }),
    (err) => err === rollback,
  );
  assert.equal((await db.queryOne("SELECT to_regclass('orders') AS existing")).existing, null);
  console.log('Populated migration: five sequences continued at 101 across branches');
}

test('004 starts above historical document numbers across forced branch policies', async () => {
  const db = createAsyncAdapter({
    engine: 'postgres',
    pool: new Pool({
      host: 'postgres',
      database: 'retailflow_erp',
      user: 'retailflow_erp_app',
      password: process.env.ERP_PASSWORD,
      max: 12,
      connectionTimeoutMillis: 3000,
    }),
  });
  try {
    await verifyHistoricalSequences(db);
  } finally {
    await db.close();
  }
});
