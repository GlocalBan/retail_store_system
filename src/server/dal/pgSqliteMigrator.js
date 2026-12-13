'use strict';

const { createHash } = require('node:crypto');
const {
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  closeSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { normalize } = require('../bll/pgBackupFormat');
const { formatVnDate } = require('./pgCodecs');
const { migratePostgres } = require('./pgMigrator');
const {
  catalog,
  quote,
  projectValue,
  insertTable,
  resetSequences,
  documents,
} = require('./pgBackup');

const tracks = ['erp', 'gateway'];
const suffixes = ['', '-wal', '-shm'];
class MigrationError extends Error {}
function check(value, code) {
  if (!value) throw new MigrationError(code);
}

function fingerprint(file) {
  const hash = createHash('sha256'),
    block = Buffer.alloc(1024 * 1024);
  const fd = openSync(file, 'r');
  try {
    let n;
    while ((n = readSync(fd, block)) > 0) hash.update(block.subarray(0, n));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function seal(file) {
  check(!existsSync(file + '-journal'), 'SOURCE_JOURNAL');
  return suffixes
    .map((ext) => (ext && !existsSync(file + ext) ? null : fingerprint(file + ext)))
    .join(':');
}

// A copy is safe only during a write freeze. Check both databases as a pair
// before opening either copy, again before committing, and at cleanup.
async function withCopies(files, fn) {
  const before = tracks.map((track) => seal(files[track]));
  const root = mkdtempSync(join(tmpdir(), 'retailflow-migration-'));
  function unchanged() {
    for (const [i, track] of tracks.entries())
      check(seal(files[track]) === before[i], 'SOURCE_CHANGED');
  }
  try {
    const copies = {};
    for (const [i, track] of tracks.entries()) {
      const source = files[track],
        file = join(root, track + '.db');
      for (const ext of suffixes)
        if (!ext || existsSync(source + ext)) copyFileSync(source + ext, file + ext);
      check(seal(file) === before[i], 'SOURCE_CHANGED');
      copies[track] = file;
    }
    unchanged();
    return await fn(copies, unchanged);
  } finally {
    try {
      unchanged();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function convert({ tab, name, type }, raw) {
  if (raw === null) return null;
  let v = typeof raw === 'bigint' ? String(raw) : raw;
  if (type === 'numeric') {
    const decimal = normalize(type, typeof v === 'number' ? String(v) : v);
    const [whole, fraction = ''] = decimal.split('.');
    check(
      fraction.length <= 4 && !whole.startsWith('-') && BigInt(whole) < 100000000000000n,
      'INVALID_DECIMAL',
    );
    return BigInt(whole).toString() + '.' + fraction.padEnd(4, '0');
  }
  if (type === 'timestamptz') {
    if (v === '') return null;
    if (/^\d+$/.test(v)) {
      const scale = tab === 'revoked_tokens' && name === 'expires_at' ? 1000 : 1;
      v = new Date(Number(v) * scale).toISOString();
    }
    // SQLite datetime('now') is UTC. ISO values from clients carry an offset.
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v)) v = v.replace(' ', 'T') + 'Z';
    const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(v)?.[1];
    if (fraction) {
      check(fraction.length <= 6, 'INVALID_TIMESTAMP');
      v = new Date(v).toISOString().slice(0, 19) + '.' + fraction.padEnd(6, '0') + 'Z';
    }
  }
  return normalize(type, v);
}

function normalized(def, row) {
  return Object.fromEntries(
    def.columns.map((c) => {
      const value = convert(c, row[c.name]);
      check(!c.required || value !== null, 'MISSING_REQUIRED_VALUE');
      return [c.name, value];
    }),
  );
}

function readSource(file, schema) {
  using db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  check(
    db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get(),
    'INVALID_SOURCE',
  );
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name),
  );
  const legacy = !tables.has('b2b_connections');
  check(tables.size === schema.length - Number(legacy), 'SOURCE_SCHEMA');
  const data = {};
  for (const def of schema) {
    const { table, columns } = def;
    if (legacy && table === 'b2b_connections') {
      data[table] = [];
      continue;
    }
    check(tables.has(table), 'SOURCE_SCHEMA');
    const fields = new Set(
      db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map((r) => r.name),
    );
    const projection = columns.map(({ name }) => {
      if (fields.delete(name)) return quote(name);
      if (table === 'audit_logs' && name === 'branch_id') return 'NULL AS branch_id';
      check(
        table === 'b2b_outbox_events' && ['lease_owner', 'lease_expires_at', ...(legacy ? require('../bll/pgBackupFormat').outboxFields : [])].includes(name),
        'SOURCE_SCHEMA',
      );
      return 'NULL AS ' + quote(name);
    });
    check(!fields.size, 'SOURCE_SCHEMA');
    const query = db.prepare('SELECT ' + projection.join(',') + ' FROM ' + quote(table));
    query.setReadBigInts(true);
    data[table] = Array.from(query.iterate(), (row) => normalized(def, row));
  }
  return data;
}

async function readTarget(tx, schema) {
  const data = {};
  for (const def of schema) {
    const rows = await tx.queryMany(
      'SELECT ' + def.columns.map(projectValue).join(',') + ' FROM ' + quote(def.table),
    );
    data[def.table] = rows.map((row) => normalized(def, row));
  }
  return data;
}

function signature({ columns }, rows) {
  const keys = columns.filter((c) => c.pk);
  check(keys.length, 'MISSING_PRIMARY_KEY');
  const sorted = rows.map((row) => [JSON.stringify(keys.map((c) => row[c.name])), row]);
  sorted.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash('sha256');
  for (const [, row] of sorted)
    hash.update(JSON.stringify(columns.map((c) => [c.name, row[c.name]])) + '\n');
  return { count: rows.length, sha256: hash.digest('hex') };
}

function controls(data, day) {
  const totals = { outbox: data.b2b_outbox_events.length, inbox: data.b2b_inbox_events.length };
  if (!data.products) return totals;
  const sum = (rows, key) => rows.reduce((n, row) => n + BigInt(row[key] ?? 0), 0n).toString();
  const stock = new Map(),
    lots = new Map();
  const pair = (branch, product) => JSON.stringify([branch, product]);
  for (const row of data.products) stock.set(pair('CN01', row.id), BigInt(row.stock_qty));
  for (const row of data.branch_inventory) {
    const key = pair(row.branch_id, row.product_id);
    check(!stock.has(key), 'DUPLICATE_STOCK');
    stock.set(key, BigInt(row.stock_qty));
  }
  for (const row of data.product_batches) {
    if (!['ConHan', 'CanDate'].includes(row.status) || (row.expiry_date && row.expiry_date <= day))
      continue;
    const key = pair(row.branch_id, row.product_id);
    lots.set(key, (lots.get(key) ?? 0n) + BigInt(row.qty_remaining));
  }
  const total = (m) => [...m.values()].reduce((a, b) => a + b, 0n).toString();
  const drift = [...new Set([...stock.keys(), ...lots.keys()])].filter(
    (k) => (stock.get(k) ?? 0n) !== (lots.get(k) ?? 0n),
  ).length;
  return {
    ...totals,
    stock: total(stock),
    eligibleBatches: total(lots),
    stockMismatches: drift,
    orders: sum(data.orders, 'total_amount'),
    payables: sum(data.supplier_payables, 'balance_amount'),
    shifts: Object.fromEntries(
      [
        'opening_cash',
        'cash_sales',
        'cash_refunds',
        'expected_cash',
        'actual_cash',
        'variance',
      ].map((k) => [k, sum(data.cashier_shifts, k)]),
    ),
  };
}

function summarize(schema, data, day) {
  return {
    tables: Object.fromEntries(schema.map((def) => [def.table, signature(def, data[def.table])])),
    controls: controls(data, day),
  };
}

function tieOut(source, target) {
  const tables = {};
  for (const [name, left] of Object.entries(source.tables)) {
    const right = target.tables[name];
    tables[name] = {
      source: left,
      target: right,
      match: left.count === right.count && left.sha256 === right.sha256,
    };
  }
  const match =
    Object.values(tables).every((t) => t.match) &&
    !source.controls.stockMismatches &&
    JSON.stringify(source.controls) === JSON.stringify(target.controls);
  return { match, tables, controls: { source: source.controls, target: target.controls } };
}
function plan(schema, nonempty, options) {
  check(options.verifyOnly || options.truncateTarget || !nonempty, 'TARGET_NOT_EMPTY');
  return {
    order: schema.map((d) => d.table),
    mode: options.verifyOnly
      ? 'verify-only'
      : options.dryRun
        ? 'dry-run'
        : options.truncateTarget
          ? 'replace'
          : 'insert',
    write: !options.verifyOnly && !options.dryRun,
  };
}

async function inspect(tx, track, verifyOnly) {
  if (verifyOnly) await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  const info = await tx.queryOne(`SELECT current_database() AS db,current_schema() AS schema,
    current_user AS actor,rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname=current_user`);
  const name = 'retailflow_' + track;
  check(
    info.db === name &&
      info.schema === name + '_app' &&
      info.actor === info.schema &&
      !info.privileged,
    'WRONG_TARGET',
  );
  if (!verifyOnly) await migratePostgres(tx, track);
  await tx.queryOne("SELECT set_config('app.scope_mode','global',true)");
  const schema = await catalog(tx, track);
  const list = schema.map((d) => quote(d.table)).join(',');
  if (!verifyOnly) await tx.execute('LOCK TABLE ' + list + ' IN ACCESS EXCLUSIVE MODE NOWAIT');
  return schema;
}

async function prepare(tx, track, file, options, day) {
  const schema = await inspect(tx, track, options.verifyOnly);
  const nonempty =
    !options.verifyOnly &&
    Boolean(
      await tx.queryOne(
        'SELECT 1 WHERE ' +
          schema.map((d) => 'EXISTS(SELECT 1 FROM ' + quote(d.table) + ')').join(' OR '),
      ),
    );
  const action = plan(schema, nonempty, options);
  const data = readSource(file, schema);
  const source = summarize(schema, data, day);
  check(!source.controls.stockMismatches, 'SOURCE_STOCK_DRIFT');
  return { schema, data, source, action };
}

async function load(tx, prepared, track, options, day) {
  const { schema, data, source, action } = prepared;
  const report = { ...action };
  if (options.dryRun) return { ...report, source };
  if (action.write) {
    if (options.truncateTarget)
      await tx.execute(
        'TRUNCATE TABLE ' +
          [...schema]
            .reverse()
            .map((d) => quote(d.table))
            .join(',') +
          ' CONTINUE IDENTITY RESTRICT',
      );
    for (const def of schema) await insertTable(tx, def, data[def.table]);
    await tx.execute('SET CONSTRAINTS ALL IMMEDIATE');
    report.sequences = await resetSequences(tx, schema, track === 'erp' ? documents : []);
  }
  const target = summarize(schema, await readTarget(tx, schema), day);
  const proof = tieOut(source, target);
  if (action.write) check(proof.match, 'PRECOMMIT_MISMATCH');
  return { ...report, ...proof };
}

// Hold both target locks until both plans, inserts and pre-commit checks pass.
// Commits are per database. Re-read both targets after commit on fresh snapshots.
async function migrateSqlite(adapters, options) {
  const day = formatVnDate(new Date());
  const preview = new Error('Discard migration preview');
  return withCopies(options.files, async (files, unchanged) => {
    const result = { day };
    const prepared = {};
    try {
      await adapters.erp.transaction((erp) =>
        adapters.gateway.transaction(async (gateway) => {
          const connections = { erp, gateway };
          for (const track of tracks)
            prepared[track] = await prepare(connections[track], track, files[track], options, day);
          for (const track of tracks)
            result[track] = await load(connections[track], prepared[track], track, options, day);
          unchanged();
          if (options.dryRun) throw preview;
        }),
      );
    } catch (error) {
      if (error !== preview) throw error;
    }
    if (!options.dryRun && !options.verifyOnly) {
      for (const track of tracks) {
        const proof = await adapters[track].transaction(async (tx) => {
          const schema = await inspect(tx, track, true);
          const source = summarize(schema, readSource(files[track], schema), day);
          const target = summarize(schema, await readTarget(tx, schema), day);
          return tieOut(source, target);
        });
        Object.assign(result[track], proof);
      }
    }
    return {
      ...result,
      ok: Boolean(options.dryRun || tracks.every((t) => result[t].match)),
      sourceUnchanged: true,
    };
  });
}

module.exports = {
  migrateSqlite,
  MigrationError,
  convert,
  plan,
  signature,
  tieOut,
  controls,
  withCopies,
};
