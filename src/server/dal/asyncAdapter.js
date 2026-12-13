'use strict';

const { PgBusyError } = require('./pgRetry');
const { openStorage } = require('./dbAdapter');

// SQL and bind markers are native to the selected engine. Only the root owns storage.
function createAsyncAdapter(options = {}) {
  const engine = options.engine ?? process.env.DB_CLIENT ?? 'sqlite';
  let acquire;
  let closeStorage;
  let poolStats = () => null;
  let rootQuery;
  if (engine === 'sqlite') {
    const db = openStorage(options.path ?? ':memory:', 'sqlite');
    // An awaited callback must retain exclusive access to this synchronous connection.
    let tail = Promise.resolve();
    acquire = async () => {
      const previous = tail;
      let release;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      return {
        query: async (kind, sql, params) => {
          const stmt = db.prepare(sql);
          if (kind === 'one') return stmt.get(...params) ?? null;
          if (kind === 'many') return stmt.all(...params);
          return { rowCount: stmt.run(...params).changes };
        },
        release,
      };
    };
    rootQuery = async (...args) => {
      const lease = await acquire();
      try { return await lease.query(...args); } finally { lease.release(); }
    };
    closeStorage = async () => { await tail; db.close(); };
  } else if (engine === 'postgres') {
    const { Pool } = require('pg');
    const connectionTimeoutMillis = Number(options.connectionTimeoutMillis ?? process.env.PG_ACQUIRE_TIMEOUT_MS ?? 5000);
    if (!Number.isSafeInteger(connectionTimeoutMillis) || connectionTimeoutMillis < 1 || connectionTimeoutMillis > 60000)
      throw new RangeError('Invalid PG_ACQUIRE_TIMEOUT_MS');
    const pool = options.pool ?? new Pool({
      connectionString: options.connectionString ?? process.env.DATABASE_URL,
      connectionTimeoutMillis,
    });
    function poolFailure(error) {
      if (['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout',
        'timeout expired'].includes(error.message) || error.code === 'ETIMEDOUT')
        throw new PgBusyError('PostgreSQL pool timeout', { cause: error });
      throw error;
    }
    const query = async (client, kind, sql, params) => {
      const result = await client.query(sql, params);
      if (kind === 'one') return result.rows[0] ?? null;
      if (kind === 'many') return result.rows;
      return { rowCount: result.rowCount ?? 0 };
    };
    acquire = async () => {
      const client = await pool.connect().catch(poolFailure);
      return { query: (...args) => query(client, ...args), release: err => client.release(err) };
    };
    rootQuery = (...args) => query(pool, ...args).catch(poolFailure);
    poolStats = () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount });
    closeStorage = () => pool.end();
  } else {
    throw new Error('Unsupported DB_CLIENT: ' + engine);
  }

  const active = new WeakMap();
  let savepointId = 0;
  let closing;

  function queries(query) {
    return {
      engine,
      queryOne: (sql, params = []) => query('one', sql, params),
      queryMany: (sql, params = []) => query('many', sql, params),
      execute: (sql, params = []) => query('execute', sql, params),
      healthCheck: async () => (await query('one', 'SELECT 1 AS ok', [])).ok === 1,
    };
  }

  // Remember the first statement error even when the callback catches it. PostgreSQL
  // otherwise permits COMMIT on an aborted transaction to silently return ROLLBACK.
  function scope(lease) {
    const state = { lease, busy: false, failure: null };
    const handle = queries(async (...args) => {
      if (!active.has(handle) || state.busy) throw new Error('Transaction handle is inactive or suspended');
      if (state.failure) throw state.failure;
      try { return await lease.query(...args); }
      catch (err) { state.failure ??= err; throw state.failure; }
    });
    handle.transaction = (fn, opts = {}) => transaction(fn, { ...opts, tx: handle });
    active.set(handle, state);
    return handle;
  }

  async function invoke(fn, handle) {
    const state = active.get(handle);
    try {
      const result = await fn(handle);
      if (state.failure) throw state.failure;
      return result;
    } catch (err) {
      throw state.failure ?? err;
    }
  }

  async function transaction(fn, { tx, savepoint = false, lockTimeoutMs } = {}) {
    if (lockTimeoutMs !== undefined && (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0 || lockTimeoutMs > 2147483647)) {
      throw new RangeError('Invalid lockTimeoutMs');
    }
    if (tx !== undefined) {
      const parent = active.get(tx);
      if (!parent || parent.busy) throw new Error('Transaction handle is inactive or suspended');
      if (lockTimeoutMs !== undefined) throw new Error('Set lockTimeoutMs on the outer transaction');
      if (parent.failure) throw parent.failure;
      if (!savepoint) return invoke(fn, tx);
      const name = 'rf_sp_' + (++savepointId);
      parent.busy = true;
      const control = sql => parent.lease.query('execute', sql, []);
      try { await control('SAVEPOINT ' + name); }
      catch (err) { parent.busy = false; parent.failure = err; throw err; }
      const child = scope(parent.lease);
      try {
        const result = await invoke(fn, child);
        await control('RELEASE SAVEPOINT ' + name);
        return result;
      } catch (err) {
        try {
          await control('ROLLBACK TO SAVEPOINT ' + name);
          await control('RELEASE SAVEPOINT ' + name);
        } catch (cleanupError) { parent.failure = cleanupError; }
        throw err;
      } finally {
        active.delete(child);
        parent.busy = false;
      }
    }
    if (closing) throw new Error('Adapter is closed');
    const lease = await acquire();
    const handle = scope(lease);
    const control = sql => lease.query('execute', sql, []);
    let previousTimeout;
    let discard;
    try {
      if (engine === 'sqlite' && lockTimeoutMs !== undefined) {
        previousTimeout = (await lease.query('one', 'PRAGMA busy_timeout', [])).timeout;
        await control('PRAGMA busy_timeout = ' + lockTimeoutMs);
      }
      await control(engine === 'sqlite' ? 'BEGIN IMMEDIATE' : 'BEGIN');
      if (engine === 'postgres' && lockTimeoutMs !== undefined) await control("SET LOCAL lock_timeout = '" + lockTimeoutMs + "ms'");
      const result = await invoke(fn, handle);
      await control('COMMIT');
      return result;
    } catch (err) {
      try { await control('ROLLBACK'); } catch (rollbackError) { discard = rollbackError; }
      throw err;
    } finally {
      active.delete(handle);
      try {
        if (previousTimeout !== undefined) await control('PRAGMA busy_timeout = ' + previousTimeout);
      } finally { lease.release(discard); }
    }
  }

  return {
    ...queries(async (...args) => {
      if (closing) throw new Error('Adapter is closed');
      return rootQuery(...args);
    }),
    transaction,
    poolStats,
    close: () => (closing ??= closeStorage()),
  };
}

module.exports = { createAsyncAdapter };
