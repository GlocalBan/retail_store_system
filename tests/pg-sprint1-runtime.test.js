'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');

function connect(role, database = role) {
  const pool = new Pool({
    host: 'postgres', database: 'retailflow_' + database, user: 'retailflow_' + role + '_app',
    password: process.env[role.toUpperCase() + '_PASSWORD'], max: 1, connectionTimeoutMillis: 5000,
  });
  return createAsyncAdapter({ engine: 'postgres', pool });
}

test('each app login reaches only its own database and schema', async () => {
  for (const role of ['erp', 'gateway']) {
    const own = connect(role);
    const otherDb = role === 'erp' ? 'gateway' : 'erp';
    const cross = connect(role, otherDb);
    try {
      const row = await own.queryOne(`SELECT current_database() AS db, current_user AS login, current_schema() AS schema,
        has_schema_privilege('public','CREATE') AS public_create, rolsuper, rolcreatedb, rolcreaterole,
        1 AS ready FROM pg_roles WHERE rolname = current_user`);
      assert.deepEqual(row, { db: 'retailflow_' + role, login: 'retailflow_' + role + '_app', schema: 'retailflow_' + role + '_app',
        public_create: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, ready: 1 });
      console.log(row.login, row.db, 'SELECT', row.ready);
      await assert.rejects(cross.healthCheck(), err => {
        assert.equal(err.code, '42501');
        console.log(row.login, '-> retailflow_' + otherDb, 'denied', err.code);
        return true;
      });
    } finally { await Promise.all([own.close(), cross.close()]); }
  }
});

test('single-client transactions, savepoint recovery, full rollback and clean pool shutdown', async () => {
  const db = connect('erp');
  const ids = tx => tx.queryMany('SELECT id FROM entries ORDER BY id').then(rows => rows.map(row => row.id));
  const pid = tx => tx.queryOne('SELECT pg_backend_pid() AS pid').then(row => row.pid);
  try {
    await db.execute('CREATE TABLE entries (id integer PRIMARY KEY)');
    assert.deepEqual(await ids(db), []);
    const backend = await db.transaction(async tx => {
      const outer = await pid(tx);
      assert.equal((await tx.queryOne('SHOW lock_timeout')).lock_timeout, '125ms');
      await tx.execute('INSERT INTO entries VALUES ($1)', [1]);
      const nested = await db.transaction(pid, { tx });
      assert.equal(nested, outer);
      await assert.rejects(tx.transaction(async inner => {
        const saved = await pid(inner);
        assert.equal(saved, outer);
        console.log('pg_backend_pid outer / joined / savepoint', outer, nested, saved);
        await inner.execute('INSERT INTO entries VALUES (2)');
        await inner.execute('INSERT INTO entries VALUES (1)');
      }, { savepoint: true }), { code: '23505' });
      assert.deepEqual(await ids(tx), [1]);
      await tx.execute('INSERT INTO entries VALUES (3)');
      return outer;
    }, { lockTimeoutMs: 125 });
    await assert.rejects(db.transaction(async tx => {
      await tx.execute('INSERT INTO entries VALUES (4)');
      await tx.execute('INSERT INTO entries VALUES (1)');
    }), { code: '23505' });
    assert.equal(await pid(db), backend);
    assert.deepEqual(await ids(db), [1, 3]);
    const precise = await db.queryOne('SELECT 9007199254740993::int8 AS units, 12345.67890123456789::numeric AS cost');
    assert.deepEqual(precise, { units: '9007199254740993', cost: '12345.67890123456789' });
    console.log('rows [] -> [1,3] -> [1,3], healthy backend', backend);
  } finally { await db.close(); }
  console.log('pool.end resolved');
});
