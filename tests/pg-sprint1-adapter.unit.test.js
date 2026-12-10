'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');

function fakePool() {
  const calls = [];
  const failure = Object.assign(new Error('duplicate'), { code: '23505' });
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === 'duplicate') throw failure;
      return { rowCount: 1, rows: [{ ok: 1 }] };
    },
    release(err) { calls.push(err ?? 'release'); },
  };
  return {
    calls, failure, client,
    async connect() { calls.push('connect'); return client; },
    query: sql => client.query(sql),
    async end() { calls.push('end'); },
  };
}

test('SQLite default uses bound parameters, native rows and rollback on failure', async t => {
  const db = createAsyncAdapter();
  t.after(() => db.close());
  assert.equal(db.engine, 'sqlite');
  assert.equal(await db.healthCheck(), true);
  await db.execute('CREATE TABLE items (id INTEGER PRIMARY KEY)');
  assert.deepEqual(await db.execute('INSERT INTO items VALUES (?)', [1]), { rowCount: 1 });
  assert.equal(await db.queryOne('SELECT id FROM items WHERE id=?', [2]), null);
  await assert.rejects(db.transaction(async tx => {
    await tx.execute('INSERT INTO items VALUES (2)');
    await tx.execute('INSERT INTO items VALUES (1)');
  }));
  assert.deepEqual((await db.queryMany('SELECT id FROM items')).map(row => row.id), [1]);
});

test('SQLite serializes the connection across await and restores the original busy timeout', async t => {
  const db = createAsyncAdapter({ engine: 'sqlite' });
  t.after(() => db.close());
  await db.execute('CREATE TABLE events (id INTEGER PRIMARY KEY)');
  const order = [];
  let lateTx;
  const first = db.transaction(async tx => {
    lateTx = tx;
    assert.equal((await tx.queryOne('PRAGMA busy_timeout')).timeout, 123);
    await db.transaction(inner => {
      assert.equal(inner, tx);
      return inner.execute('INSERT INTO events VALUES (1)');
    }, { tx });
    await assert.rejects(tx.transaction(async inner => {
      await inner.execute('INSERT INTO events VALUES (2)');
      await inner.execute('INSERT INTO events VALUES (1)');
    }, { savepoint: true }));
    await tx.execute('INSERT INTO events VALUES (3)');
    order.push('commit');
  }, { lockTimeoutMs: 123 });
  const read = db.queryMany('SELECT id FROM events ORDER BY id').then(rows => {
    order.push('read');
    return rows.map(row => row.id);
  });
  await first;
  assert.deepEqual(await read, [1, 3]);
  assert.deepEqual(order, ['commit', 'read']);
  assert.equal((await db.queryOne('PRAGMA busy_timeout')).timeout, 5000);
  await assert.rejects(lateTx.healthCheck(), /inactive/);
});

test('factory respects DB_CLIENT and owner closes the pool exactly once', async t => {
  const old = process.env.DB_CLIENT;
  t.after(() => { if (old === undefined) delete process.env.DB_CLIENT; else process.env.DB_CLIENT = old; });
  process.env.DB_CLIENT = 'postgres';
  const pool = fakePool();
  const db = createAsyncAdapter({ pool });
  assert.equal(db.engine, 'postgres');
  assert.equal(await db.healthCheck(), true);
  await db.transaction(async tx => {
    assert.equal(tx.close, undefined);
    assert.equal(await tx.healthCheck(), true);
    await db.transaction(inner => inner.execute('write'), { tx });
  }, { lockTimeoutMs: 250 });
  await Promise.all([db.close(), db.close()]);
  assert.deepEqual(pool.calls, ['SELECT 1 AS ok', 'connect', 'BEGIN', "SET LOCAL lock_timeout = '250ms'",
    'SELECT 1 AS ok', 'write', 'COMMIT', 'release', 'end']);
  await assert.rejects(db.healthCheck(), /closed/);
  assert.throws(() => createAsyncAdapter({ engine: 'invalid' }), /Unsupported/);
});

test('caught PG statement failure rolls back and preserves the first SQLSTATE', async () => {
  const pool = fakePool();
  const db = createAsyncAdapter({ engine: 'postgres', pool });
  await assert.rejects(db.transaction(async tx => {
    await assert.rejects(tx.execute('duplicate'));
    await assert.rejects(tx.queryOne('would hit 25P02'), err => err === pool.failure);
  }), err => err === pool.failure);
  assert.deepEqual(pool.calls, ['connect', 'BEGIN', 'duplicate', 'ROLLBACK', 'release']);
  await db.close();
});

test('failed PG savepoint recovers on the same lease and rejects foreign transaction handles', async () => {
  const pool = fakePool();
  const db = createAsyncAdapter({ engine: 'postgres', pool });
  const other = createAsyncAdapter();
  try {
    await db.transaction(async tx => {
      await assert.rejects(other.transaction(() => {}, { tx }), /inactive/);
      await assert.rejects(tx.transaction(inner => inner.execute('duplicate'), { savepoint: true }), err => err === pool.failure);
      await tx.execute('ok');
    });
    assert.deepEqual(pool.calls, ['connect', 'BEGIN', 'SAVEPOINT rf_sp_1', 'duplicate',
      'ROLLBACK TO SAVEPOINT rf_sp_1', 'RELEASE SAVEPOINT rf_sp_1', 'ok', 'COMMIT', 'release']);
  } finally { await Promise.all([db.close(), other.close()]); }
});

test('failed PG rollback discards the client while preserving the original error', async () => {
  const pool = fakePool();
  const cleanupError = new Error('lost connection');
  const query = pool.client.query;
  pool.client.query = async sql => {
    if (sql === 'ROLLBACK') throw cleanupError;
    return query(sql);
  };
  const db = createAsyncAdapter({ engine: 'postgres', pool });
  try {
    await assert.rejects(db.transaction(tx => tx.execute('duplicate')), err => err === pool.failure);
    assert.equal(pool.calls.at(-1), cleanupError);
  } finally { await db.close(); }
});
