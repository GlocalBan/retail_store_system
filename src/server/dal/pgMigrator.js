'use strict';

const { readFile, readdir } = require('node:fs/promises');
const path = require('node:path');

async function migrationFiles(dir) {
  return (await readdir(dir)).filter((name) => /^\d{3}_\w+\.sql$/.test(name)).sort();
}

async function versionsMatch(adapter, track) {
  const files = await migrationFiles(path.resolve(__dirname, '../../../migrations/pg', track));
  const rows = await adapter.queryMany('SELECT version FROM schema_migrations');
  const actual = new Set(rows.map(row => row.version));
  return files.length > 0 && files.length === actual.size && files.every(name => actual.has(name));
}

async function migratePostgres(adapter, track) {
  if (adapter.engine !== 'postgres' || !['erp', 'gateway'].includes(track))
    throw new Error('Unsupported migration track');
  const dir = path.resolve(__dirname, '../../../migrations/pg', track);
  const files = await migrationFiles(dir);
  return adapter.transaction(async (tx) => {
    const { database } = await tx.queryOne('SELECT current_database() AS database');
    if (database !== 'retailflow_' + track) throw new Error('Wrong database for ' + track);
    await tx.queryOne('SELECT pg_advisory_xact_lock(721903, $1)', [track === 'erp' ? 1 : 2]);
    await tx.execute(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await tx.queryMany('SELECT version FROM schema_migrations')).map((row) => row.version),
    );
    const applied = [];
    for (const file of files) {
      if (done.has(file)) continue;
      await tx.execute(await readFile(path.join(dir, file), 'utf8'));
      await tx.execute('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      applied.push(file);
    }
    return applied;
  });
}

module.exports = { migratePostgres, versionsMatch };
