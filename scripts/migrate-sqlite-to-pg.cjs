'use strict';

const { parseArgs } = require('node:util');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { migrateSqlite, MigrationError } = require('../src/server/dal/pgSqliteMigrator');

function parseOptions(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      tokens: true,
      options: {
        'erp-sqlite': { type: 'string' },
        'gateway-sqlite': { type: 'string' },
        'truncate-target': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'verify-only': { type: 'boolean' },
      },
    });
  } catch {
    throw new MigrationError('INVALID_OPTIONS');
  }
  const { values: v, tokens } = parsed;
  const files = { erp: v['erp-sqlite'], gateway: v['gateway-sqlite'] };
  if (
    !files.erp?.trim() ||
    !files.gateway?.trim() ||
    files.erp === files.gateway ||
    tokens.length !== Object.keys(v).length ||
    (v['verify-only'] && (v['dry-run'] || v['truncate-target']))
  )
    throw new MigrationError('INVALID_OPTIONS');
  return {
    files,
    truncateTarget: !!v['truncate-target'],
    dryRun: !!v['dry-run'],
    verifyOnly: !!v['verify-only'],
  };
}

async function main(args) {
  const options = parseOptions(args);
  const adapters = {};
  try {
    for (const [track, connectionString] of [
      ['erp', process.env.DATABASE_URL],
      ['gateway', process.env.GATEWAY_DATABASE_URL],
    ]) {
      if (!connectionString) throw new MigrationError('MISSING_DATABASE_URL');
      const { Pool } = require('pg');
      const pool = new Pool({
        connectionString,
        max: 1,
        connectionTimeoutMillis: 10000,
        statement_timeout: 120000,
        lock_timeout: 5000,
      });
      adapters[track] = createAsyncAdapter({ engine: 'postgres', pool });
    }
    return await migrateSqlite(adapters, options);
  } finally {
    await Promise.all(Object.values(adapters).map((adapter) => adapter.close()));
  }
}

// Only fixed error codes reach stdout. Driver messages can contain source values.
function failure(error) {
  return {
    ok: false,
    error: error instanceof MigrationError ? error.message : 'MIGRATION_FAILED',
    sqlstate: /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined,
  };
}
if (require.main === module)
  main(process.argv.slice(2))
    .catch(failure)
    .then((report) => {
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
    });
module.exports = { parseOptions, failure };
