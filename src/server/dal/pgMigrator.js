'use strict';

const { readFile, readdir } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const path = require('node:path');

async function manifest(track) {
  if (!['erp', 'gateway'].includes(track)) throw new Error('Unsupported migration track');
  const dir = path.resolve(__dirname, '../../../migrations/pg', track);
  const files = (await readdir(dir)).filter(name => /^\d{3}_\w+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('Empty migration history');
  const entries = new Map();
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), 'utf8');
    entries.set(file, { sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return entries;
}

const history = 'SELECT version,checksum FROM schema_migrations';
async function versionsMatch(adapter, track) {
  const files = await manifest(track);
  const rows = await adapter.queryMany(history);
  return files.size === rows.length && rows.every(r => files.get(r.version)?.checksum === r.checksum);
}

async function migratePostgres(adapter, track) {
  if (adapter.engine !== 'postgres') throw new Error('Unsupported migration track');
  const files = await manifest(track);
  return adapter.transaction(async (tx) => {
    const { database } = await tx.queryOne('SELECT current_database() AS database');
    if (database !== 'retailflow_' + track) throw new Error('Wrong database for ' + track);
    await tx.queryOne('SELECT pg_advisory_xact_lock(721903, $1)', [track === 'erp' ? 1 : 2]);
    await tx.execute(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    await tx.execute('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text');
    const done = new Set();
    for (const { version, checksum } of await tx.queryMany(history)) {
      const entry = files.get(version);
      if (!entry) throw new Error('Missing recorded migration in ' + track);
      if (checksum === null)
        await tx.execute('UPDATE schema_migrations SET checksum=$1 WHERE version=$2 AND checksum IS NULL', [entry.checksum, version]);
      else if (checksum !== entry.checksum)
        throw new Error('Migration checksum mismatch: ' + track + '/' + version);
      done.add(version);
    }
    const applied = [];
    for (const [file, entry] of files) {
      if (done.has(file)) continue;
      await tx.execute(entry.sql);
      await tx.execute('INSERT INTO schema_migrations (version,checksum) VALUES ($1,$2)', [file, entry.checksum]);
      applied.push(file);
    }
    return applied;
  });
}

module.exports = { migratePostgres, versionsMatch };
