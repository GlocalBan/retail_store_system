'use strict';

const { DatabaseSync } = require('node:sqlite');

function isSqliteLockError(error) {
  if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED') return true;
  if (error?.code !== 'ERR_SQLITE_ERROR' || !Number.isInteger(error.errcode)) return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === 5 || primaryCode === 6; // SQLITE_BUSY or SQLITE_LOCKED, including extended codes.
}

function openStorage(path, client = process.env.DB_CLIENT || 'sqlite') {
  if (client !== 'sqlite') throw new Error(`DB_CLIENT ${client} is not supported. Use sqlite.`);
  const db = new DatabaseSync(path);
  db.function('rf_lower', { deterministic: true }, value => value == null ? null : String(value).toLowerCase());
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  return db;
}

function withTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    if (result && typeof result.then === 'function') throw new TypeError('SQLite transaction must be synchronous');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original error if SQLite already rolled back the transaction.
    }
    throw error;
  }
}

function tableColumns(db, table) {
  return db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table).map(({ name }) => name);
}

function vnSqlDate(expression) {
  return `(CASE WHEN length(${expression}) <= 10 THEN substr(${expression}, 1, 10) ELSE date(${expression}, '+7 hours') END)`;
}

function foreignKeyViolations(db) {
  return db.prepare('PRAGMA foreign_key_check').all();
}

function withBulkRestore(db, restore) {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    return withTransaction(db, () => restore(() => foreignKeyViolations(db)));
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

module.exports = { openStorage, withTransaction, tableColumns, vnSqlDate, withBulkRestore, isSqliteLockError };
