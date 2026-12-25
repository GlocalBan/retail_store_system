'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { createServer } = require('../server');
const { SystemService } = require('../src/server/bll/systemService');
const {
  current,
  tables,
  digest,
  validate,
  validateRows,
  normalize,
  parseExactInt64,
} = require('../src/server/bll/pgBackupFormat');
const { projectValue, restore: pgRestore } = require('../src/server/dal/pgBackup');
const { reconcileBackupLedger, verifyBackupFile } = require('../scripts/verify-backup-ledger.cjs');

const VERIFY_CLI = resolve(__dirname, '..', 'scripts', 'verify-backup-ledger.cjs');

async function startSqliteServer(t) {
  const server = createServer({ dbPath: ':memory:', b2bRuntime: { autoStart: false } });
  t.after(async () => {
    try {
      await new Promise((ok) => server.close(ok));
    } finally {
      server.db.close();
    }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(method, urlPath, { token, body } = {}) {
    const headers = { Accept: 'application/json', Connection: 'close' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  const loginRes = await req('POST', '/api/auth/login', {
    body: { username: 'admin', password: '123456' },
  });
  assert.equal(loginRes.status, 200);
  return { db: server.db, req, adminToken: loginRes.data.token };
}

function dbDigest(db) {
  return {
    products: db.prepare('SELECT id, stock_qty, sale_price, cost_price FROM products ORDER BY id').all(),
    batches: db.prepare('SELECT id, qty_remaining, status FROM product_batches ORDER BY id').all(),
    movements: db.prepare('SELECT id, stock_before, delta, stock_after FROM stock_movements ORDER BY id').all(),
    customers: db.prepare('SELECT id, loyalty_points FROM customers ORDER BY id').all(),
    audits: db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n,
  };
}

function makePgSnapshot(overrides = {}) {
  const data = Object.fromEntries(Array.from(tables.values(), (key) => [key, []]));
  for (const [key, rows] of Object.entries(overrides)) {
    data[key] = rows;
  }
  const counts = Object.fromEntries(Object.keys(data).map((key) => [key, data[key].length]));
  const snapshot = {
    ...current,
    exportedBy: 'admin',
    exportedAt: '2026-05-02T00:00:00.000Z',
    userStubs: [],
    storeConfig: {},
    data,
    counts,
  };
  return { ...snapshot, digest: digest(snapshot) };
}

function sampleMovement(overrides = {}) {
  return {
    id: 'MOV-62-1',
    product_id: 'SP001',
    stock_before: 10,
    delta: -3,
    stock_after: 7,
    doc_type: 'BAN_HANG',
    doc_id: 'HD001',
    batch_code: 'LO001',
    actor_id: 'NV001',
    actor_name: 'Admin',
    note: '',
    created_at: '2026-05-01T10:00:00.000Z',
    branch_id: 'CN01',
    ...overrides,
  };
}

test('Issue #62 SQLite: rejects stock_movements formula mismatch and negative balances before mutating target DB', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const validSnapshot = exp.data;
  assert.ok(validSnapshot.data.stockMovements.length > 0);

  // Mutate a recognizable marker on target DB so we can prove failed restores leave target untouched
  // and a valid restore later actually replaces it.
  db.prepare("UPDATE tham_so SET gia_tri = 'TARGET_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);
  const sentinelBefore = db
    .prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'")
    .get().gia_tri;
  assert.equal(sentinelBefore, 'TARGET_SENTINEL');

  // Verify no DELETE/DROP runs when upfront validation rejects
  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  const cases = [
    {
      name: 'formula mismatch off by 1 (10 + (-3) != 8)',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = 10;
        snap.data.stockMovements[0].delta = -3;
        snap.data.stockMovements[0].stock_after = 8;
      },
    },
    {
      name: 'negative stock_before',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = -1;
        snap.data.stockMovements[0].delta = 2;
        snap.data.stockMovements[0].stock_after = 1;
      },
    },
    {
      name: 'negative stock_after',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = 1;
        snap.data.stockMovements[0].delta = -2;
        snap.data.stockMovements[0].stock_after = -1;
      },
    },
    {
      name: 'non-integer stock_before',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = 10.5;
        snap.data.stockMovements[0].delta = -3.5;
        snap.data.stockMovements[0].stock_after = 7;
      },
    },
    {
      name: 'unsafe JS number beyond 2^53 - 1',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = 9007199254740992;
        snap.data.stockMovements[0].delta = 0;
        snap.data.stockMovements[0].stock_after = 9007199254740992;
      },
    },
    {
      name: 'negative product stock_qty',
      mutate(snap) {
        snap.data.products[0].stock_qty = -5;
      },
    },
    {
      name: 'negative batch qty_remaining',
      mutate(snap) {
        snap.data.productBatches[0].qty_remaining = -2;
      },
    },
    {
      name: 'negative customer loyalty_points',
      mutate(snap) {
        snap.data.customers[0].loyalty_points = -1;
      },
    },
  ];

  for (const tc of cases) {
    const bad = structuredClone(validSnapshot);
    tc.mutate(bad);
    const res = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(res.status, 400, `Expected 400 for ${tc.name}, got ${res.status}`);
    assert.equal(res.data?.error?.code, 'INVALID_BACKUP_INVARIANT', tc.name);
    assert.ok(typeof res.data?.error?.message === 'string' && res.data.error.message.length > 0, tc.name);
    assert.equal(mutatingExecs, 0, `Target DB must not begin mutation on ${tc.name}`);
    assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed after rejected ${tc.name}`);
    assert.equal(
      db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
      'TARGET_SENTINEL',
    );
  }

  // Valid snapshot still restores cleanly and replaces the sentinel
  const okRes = await req('POST', '/api/system/restore', { token: adminToken, body: validSnapshot });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.data));
  assert.notEqual(
    db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
    'TARGET_SENTINEL',
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('Issue #62 PostgreSQL: rejects valid-checksum tampered stock_movements and negative balances before transaction/TRUNCATE', async () => {
  let txCalls = 0;
  const service = new SystemService(
    {
      engine: 'postgres',
      transaction() {
        txCalls++;
        throw new Error('Unexpected transaction');
      },
    },
    {},
  );
  const admin = { role_code: 'ADMIN' };

  // 1. Formula mismatch (10 + (-3) != 8) with VALID SHA-256 digest
  const badFormula = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Chi nhánh chính' }],
    stockMovements: [sampleMovement({ stock_before: 10, delta: -3, stock_after: 8 })],
  });
  assert.throws(() => service.restoreBackupSnapshot(admin, badFormula), (err) => {
    assert.equal(err.statusCode, 400);
    assert.equal(err.code, 'INVALID_BACKUP_INVARIANT');
    assert.match(err.message, /thẻ kho/i);
    return true;
  });

  // 2. Negative stock_before and negative stock_after with valid digest
  for (const row of [
    sampleMovement({ stock_before: -1, delta: 2, stock_after: 1 }),
    sampleMovement({ stock_before: 1, delta: -2, stock_after: -1 }),
  ]) {
    const snap = makePgSnapshot({ stockMovements: [row] });
    assert.throws(() => service.restoreBackupSnapshot(admin, snap), {
      statusCode: 400,
      code: 'INVALID_BACKUP_INVARIANT',
    });
  }

  // 3. 64-bit integer off-by-1 beyond Number.MAX_SAFE_INTEGER (would falsely pass in JS Number!)
  const bad64 = makePgSnapshot({
    stockMovements: [
      sampleMovement({
        stock_before: '9007199254740992',
        delta: 0,
        stock_after: '9007199254740993',
      }),
    ],
  });
  assert.throws(() => service.restoreBackupSnapshot(admin, bad64), {
    statusCode: 400,
    code: 'INVALID_BACKUP_INVARIANT',
  });

  // 4. Out of signed 64-bit integer range (INT64_MAX + 1)
  const overflow64 = makePgSnapshot({
    stockMovements: [
      sampleMovement({
        stock_before: '9223372036854775808',
        delta: 0,
        stock_after: '9223372036854775808',
      }),
    ],
  });
  assert.throws(() => service.restoreBackupSnapshot(admin, overflow64), {
    statusCode: 400,
    code: 'INVALID_BACKUP_INVARIANT',
  });

  // 5. Negative product / branchInventory / batch / customer balances
  for (const overrides of [
    { products: [{ id: 'P1', sku: 'P1', stock_qty: -1 }] },
    { branchInventory: [{ branch_id: 'CN02', product_id: 'P1', stock_qty: -1 }] },
    { productBatches: [{ id: 'B1', batch_code: 'L1', qty_remaining: -1 }] },
    { customers: [{ id: 'C1', name: 'A', loyalty_points: -1 }] },
  ]) {
    const snap = makePgSnapshot(overrides);
    assert.throws(() => service.restoreBackupSnapshot(admin, snap), {
      statusCode: 400,
      code: 'INVALID_BACKUP_INVARIANT',
    });
  }

  assert.equal(txCalls, 0, 'PostgreSQL restore must reject before opening a DB transaction');

  // 6. Direct pgBackup.restore also rejects before TRUNCATE TABLE
  let truncated = false;
  const fakeTx = {
    async queryOne(sql) {
      if (sql.includes('current_database')) {
        return { db: 'retailflow_erp', schema: 'retailflow_erp_app' };
      }
      return null;
    },
    async queryMany() {
      return [];
    },
    async execute(sql) {
      if (sql.startsWith('TRUNCATE TABLE')) truncated = true;
      return { rowCount: 0 };
    },
  };
  await assert.rejects(
    () => pgRestore(fakeTx, badFormula, async () => ({ id: 'ADMIN' })),
    { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' },
  );
  assert.equal(truncated, false, 'pgBackup.restore must reject before TRUNCATE TABLE');
});

test('Issue #62 PostgreSQL 64-bit integer precision: export projection, codec, and BigInt ledger math', () => {
  // Exact SQL projection casts BIGINT to text
  assert.equal(projectValue({ name: 'stock_before', type: 'int8' }), '"stock_before"::text AS "stock_before"');

  // Codec preserves full signed 64-bit range without JS Number precision loss
  assert.equal(normalize('int8', '9007199254740991'), 9007199254740991);
  assert.equal(normalize('int8', '9007199254740992'), '9007199254740992');
  assert.equal(normalize('int8', '9007199254740993'), '9007199254740993');
  assert.equal(normalize('int8', '9223372036854775807'), '9223372036854775807');
  assert.equal(normalize('int8', '-9223372036854775808'), '-9223372036854775808');
  assert.equal(normalize('int8', 9007199254740993n), '9007199254740993');
  assert.equal(normalize('int8', 42n), 42);
  assert.throws(() => normalize('int8', 9007199254740992), RangeError);
  assert.throws(() => normalize('int8', '9223372036854775808'), RangeError);
  assert.throws(() => normalize('int8', '-9223372036854775809'), RangeError);
  assert.equal(parseExactInt64('9223372036854775807'), 9223372036854775807n);

  // Valid 64-bit stock_movements pass both validate() and validateRows()
  const valid64Rows = [
    sampleMovement({
      id: 'MOV-64-1',
      stock_before: '9007199254740992',
      delta: 1,
      stock_after: '9007199254740993',
    }),
    sampleMovement({
      id: 'MOV-64-2',
      stock_before: '9223372036854775807',
      delta: -1,
      stock_after: '9223372036854775806',
    }),
  ];
  const valid64Snap = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Chi nhánh chính' }],
    stockMovements: valid64Rows,
  });
  validate(valid64Snap);

  const movementCols = [
    { name: 'id', type: 'text' },
    { name: 'product_id', type: 'text' },
    { name: 'stock_before', type: 'int8' },
    { name: 'delta', type: 'int8' },
    { name: 'stock_after', type: 'int8' },
    { name: 'doc_type', type: 'text' },
    { name: 'doc_id', type: 'text' },
    { name: 'batch_code', type: 'text' },
    { name: 'actor_id', type: 'text' },
    { name: 'actor_name', type: 'text' },
    { name: 'note', type: 'text' },
    { name: 'created_at', type: 'timestamptz' },
    { name: 'branch_id', type: 'text' },
  ];
  validateRows([{ key: 'stockMovements', columns: movementCols }], {
    stockMovements: valid64Rows,
  });
});

test('Issue #62 Offline ledger reconciliation distinguishes hard errors from missing history and ambiguous ordering', async (t) => {
  // 1. Clean live SQLite backup -> VALID
  const { req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const cleanReport = reconcileBackupLedger(exp.data);
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.status, 'VALID');
  assert.equal(cleanReport.errors.length, 0);
  assert.equal(cleanReport.missingHistory.length, 0);
  assert.equal(cleanReport.ambiguousOrdering.length, 0);

  // 2. Hard arithmetic error (10 + (-3) != 8) -> INVALID (errors populated, no spurious gap for same product)
  const badFormulaSnap = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Chi nhánh chính' }],
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 7 }],
    stockMovements: [
      sampleMovement({ id: 'M1', stock_before: 0, delta: 10, stock_after: 10, created_at: '2026-05-01T09:00:00.000Z' }),
      sampleMovement({ id: 'M2', stock_before: 10, delta: -3, stock_after: 8, created_at: '2026-05-01T10:00:00.000Z' }),
    ],
  });
  const badReport = reconcileBackupLedger(badFormulaSnap);
  assert.equal(badReport.ok, false);
  assert.equal(badReport.status, 'INVALID');
  assert.equal(badReport.errors.length, 1);
  assert.equal(badReport.errors[0].code, 'FORMULA_MISMATCH');
  assert.equal(badReport.missingHistory.length, 0);

  // 3. Missing history (zero movements for stocked product + chain gap) -> INDETERMINATE, NOT hard error
  const missingHistorySnap = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Chi nhánh chính' }],
    products: [
      { id: 'SP_NO_HIST', sku: 'NOHIST', stock_qty: 25 },
      { id: 'SP_GAP', sku: 'GAP', stock_qty: 12 },
    ],
    stockMovements: [
      sampleMovement({
        id: 'G1',
        product_id: 'SP_GAP',
        stock_before: 0,
        delta: 10,
        stock_after: 10,
        created_at: '2026-05-01T08:00:00.000Z',
      }),
      sampleMovement({
        id: 'G2',
        product_id: 'SP_GAP',
        stock_before: 15,
        delta: -3,
        stock_after: 12,
        created_at: '2026-05-01T09:00:00.000Z',
      }),
    ],
  });
  const missingReport = reconcileBackupLedger(missingHistorySnap);
  assert.equal(missingReport.ok, true);
  assert.equal(missingReport.status, 'INDETERMINATE');
  assert.equal(missingReport.errors.length, 0);
  assert.ok(missingReport.missingHistory.some((f) => f.code === 'NO_MOVEMENTS_FOR_STOCK'));
  assert.ok(missingReport.missingHistory.some((f) => f.code === 'HISTORY_CHAIN_GAP'));
  assert.equal(missingReport.ambiguousOrdering.length, 0);

  // 4. Ambiguous ordering (tied created_at timestamps & missing created_at) -> INDETERMINATE, NOT hard error
  const ambiguousSnap = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Chi nhánh chính' }],
    products: [
      { id: 'SP_TIE_INFER', sku: 'TIE1', stock_qty: 7 },
      { id: 'SP_TIE_AMBIG', sku: 'TIE2', stock_qty: 10 },
      { id: 'SP_NO_TS', sku: 'NOTS', stock_qty: 5 },
    ],
    stockMovements: [
      // Tied timestamps that appear reversed in array order but form a unique chain (10->8, 8->7)
      sampleMovement({
        id: 'T1-B',
        product_id: 'SP_TIE_INFER',
        stock_before: 8,
        delta: -1,
        stock_after: 7,
        created_at: '2026-05-01T10:00:00.000Z',
      }),
      sampleMovement({
        id: 'T1-A',
        product_id: 'SP_TIE_INFER',
        stock_before: 10,
        delta: -2,
        stock_after: 8,
        created_at: '2026-05-01T10:00:00.000Z',
      }),
      // Tied timestamps with two indistinguishable permutations (10->10 and 10->10)
      sampleMovement({
        id: 'T2-A',
        product_id: 'SP_TIE_AMBIG',
        stock_before: 10,
        delta: 0,
        stock_after: 10,
        created_at: '2026-05-01T11:00:00.000Z',
      }),
      sampleMovement({
        id: 'T2-B',
        product_id: 'SP_TIE_AMBIG',
        stock_before: 10,
        delta: 0,
        stock_after: 10,
        created_at: '2026-05-01T11:00:00.000Z',
      }),
      // Missing timestamp
      sampleMovement({
        id: 'T3-A',
        product_id: 'SP_NO_TS',
        stock_before: 0,
        delta: 5,
        stock_after: 5,
        created_at: '',
      }),
    ],
  });
  const ambigReport = reconcileBackupLedger(ambiguousSnap);
  assert.equal(ambigReport.ok, true);
  assert.equal(ambigReport.status, 'INDETERMINATE');
  assert.equal(ambigReport.errors.length, 0);
  assert.equal(ambigReport.missingHistory.length, 0);
  assert.ok(ambigReport.ambiguousOrdering.some((f) => f.code === 'TIED_TIMESTAMP_CHAIN_INFERRED'));
  assert.ok(ambigReport.ambiguousOrdering.some((f) => f.code === 'TIED_TIMESTAMP_AMBIGUOUS_ORDER'));
  assert.ok(ambigReport.ambiguousOrdering.some((f) => f.code === 'MISSING_TIMESTAMP'));

  // 5. CLI end-to-end exit codes: 0 (valid / indeterminate), 2 (--strict indeterminate), 1 (invalid)
  const dir = mkdtempSync(join(tmpdir(), 'rf-issue-62-'));
  try {
    const validFile = join(dir, 'valid.json');
    const badFile = join(dir, 'invalid.json');
    const indetFile = join(dir, 'indeterminate.json');
    writeFileSync(validFile, JSON.stringify(exp.data));
    writeFileSync(badFile, JSON.stringify(badFormulaSnap));
    writeFileSync(indetFile, JSON.stringify(missingHistorySnap));

    assert.equal(verifyBackupFile(validFile).status, 'VALID');
    const okOut = JSON.parse(execFileSync(process.execPath, [VERIFY_CLI, validFile], { encoding: 'utf8' }));
    assert.equal(okOut.status, 'VALID');

    const indetOut = JSON.parse(execFileSync(process.execPath, [VERIFY_CLI, indetFile], { encoding: 'utf8' }));
    assert.equal(indetOut.status, 'INDETERMINATE');

    let strictExit = 0;
    try {
      execFileSync(process.execPath, [VERIFY_CLI, indetFile, '--strict'], { encoding: 'utf8' });
    } catch (err) {
      strictExit = err.status;
    }
    assert.equal(strictExit, 2);

    let badExit = 0;
    let badStdout = '';
    try {
      execFileSync(process.execPath, [VERIFY_CLI, badFile], { encoding: 'utf8' });
    } catch (err) {
      badExit = err.status;
      badStdout = err.stdout;
    }
    assert.equal(badExit, 1);
    const parsedBad = JSON.parse(badStdout);
    assert.equal(parsedBad.ok, false);
    assert.equal(parsedBad.status, 'INVALID');
    assert.equal(parsedBad.errors[0].code, 'FORMULA_MISMATCH');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RF22-AUD-02: Offline ledger verifier rejects malformed/unrecognized backups across all 5 Codex fixtures', async (t) => {
  const { req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const validSqlite = exp.data;

  // Helper to run CLI and assert exit 1 in both default and --strict modes
  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function assertCliInvalid(name, payload, expectedCode) {
    const report = reconcileBackupLedger(payload);
    assert.equal(report.ok, false, `${name}: expected ok=false`);
    assert.equal(report.status, 'INVALID', `${name}: expected INVALID, got ${report.status}`);
    assert.ok(report.errors.length >= 1, `${name}: expected at least 1 error`);
    if (expectedCode) {
      assert.equal(report.errors[0].code, expectedCode, `${name}: expected code ${expectedCode}`);
    }

    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    for (const extraArgs of [[], ['--strict']]) {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
          encoding: 'utf8',
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      assert.equal(exitCode, 1, `${name} (${extraArgs.join(' ') || 'default'}): expected exit 1`);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false, `${name}: CLI ok=false`);
      assert.equal(parsed.status, 'INVALID', `${name}: CLI status=INVALID`);
      if (expectedCode) {
        assert.equal(parsed.errors[0].code, expectedCode, `${name}: CLI error code`);
      }
    }
  }

  // Fixture 1: Unrecognized / empty schema {"data":{}}
  assertCliInvalid('unknown-empty-data', { data: {} }, 'INVALID_BACKUP_VERSION');
  assertCliInvalid('unknown-schema-version', { schemaVersion: 'custom-v99', data: {} }, 'INVALID_BACKUP_VERSION');
  assertCliInvalid('non-object-root', [], 'INVALID_BACKUP_SCHEMA');
  assertCliInvalid('non-object-data', { schemaVersion: 'retailflow-sqlite-v2', data: [] }, 'INVALID_BACKUP_SCHEMA');

  // Fixture 2: PostgreSQL missing digest (both current v2.1.0 and legacy retailflow-postgres-v1)
  const pgNoDigest = makePgSnapshot();
  delete pgNoDigest.digest;
  assertCliInvalid('pg-missing-digest', pgNoDigest, 'INVALID_BACKUP_DIGEST');

  const pgNonStringDigest = { ...makePgSnapshot(), digest: 12345 };
  assertCliInvalid('pg-nonstring-digest', pgNonStringDigest, 'INVALID_BACKUP_DIGEST');

  const pgBadDigest = { ...makePgSnapshot(), digest: '0'.repeat(64) };
  assertCliInvalid('pg-mismatched-digest', pgBadDigest, 'INVALID_BACKUP_DIGEST');

  // Fixture 3: PostgreSQL stockMovements: {} with valid recomputed SHA-256 digest
  const pgObjMovements = makePgSnapshot();
  pgObjMovements.data.stockMovements = {};
  pgObjMovements.digest = digest(pgObjMovements);
  assertCliInvalid('pg-stockmovements-object-valid-digest', pgObjMovements, 'INVALID_BACKUP_TABLE');

  // Fixture 4: PostgreSQL mismatched counts with valid recomputed SHA-256 digest
  const pgMismatchedCounts = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
  });
  pgMismatchedCounts.counts.products = 999;
  pgMismatchedCounts.digest = digest(pgMismatchedCounts);
  assertCliInvalid('pg-mismatched-counts-valid-digest', pgMismatchedCounts, 'INVALID_BACKUP_TABLE');

  // Fixture 5: Real SQLite exported backup with products & stockMovements replaced by objects
  const sqliteObjTables = structuredClone(validSqlite);
  sqliteObjTables.data.products = {};
  sqliteObjTables.data.stockMovements = {};
  const restoreRes = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: sqliteObjTables,
  });
  assert.equal(restoreRes.status, 400, 'POST /api/system/restore must reject object tables with HTTP 400');
  assert.equal(restoreRes.data?.error?.code, 'INVALID_BACKUP_SCHEMA');
  assertCliInvalid('sqlite-object-tables', sqliteObjTables, 'INVALID_BACKUP_SCHEMA');

  // Additional SQLite structural cases: malformed non-object row, missing core table, disallowed table, bad counts
  const sqliteBadRow = structuredClone(validSqlite);
  sqliteBadRow.data.products.push(null);
  assertCliInvalid('sqlite-null-row', sqliteBadRow, 'INVALID_BACKUP_ROW');

  const sqliteMissingCore = structuredClone(validSqlite);
  delete sqliteMissingCore.data.products;
  assertCliInvalid('sqlite-missing-products', sqliteMissingCore, 'INVALID_BACKUP_SCHEMA');

  const sqliteDisallowedTable = structuredClone(validSqlite);
  sqliteDisallowedTable.data.users = [];
  assertCliInvalid('sqlite-disallowed-table', sqliteDisallowedTable, 'INVALID_BACKUP_TABLE');

  const sqliteBadCounts = structuredClone(validSqlite);
  sqliteBadCounts.counts.products = 0;
  assertCliInvalid('sqlite-mismatched-counts', sqliteBadCounts, 'INVALID_BACKUP_SCHEMA');
});

test('RF22-AUD-04: SQLite backup export and restore preserve exact signed 64-bit integers end-to-end', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);

  // 1. Export baseline snapshot
  const baselineRes = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(baselineRes.status, 200);
  const baseline = baselineRes.data;
  assert.ok(baseline.data.stockMovements.length > 0);
  assert.ok(baseline.data.products.length > 0);

  // 2. Codex exact fixture: stock_before: "9007199254740993", delta: "-9007199254740839", stock_after: 154
  const codexSnap = structuredClone(baseline);
  const targetMovId = codexSnap.data.stockMovements[0].id;
  codexSnap.data.stockMovements[0].stock_before = '9007199254740993';
  codexSnap.data.stockMovements[0].delta = '-9007199254740839';
  codexSnap.data.stockMovements[0].stock_after = 154;

  const restoreCodexRes = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: codexSnap,
  });
  assert.equal(restoreCodexRes.status, 200, JSON.stringify(restoreCodexRes.data));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Verify SQLite stored exact 64-bit INTEGERs (not REAL/TEXT)
  const checkStmt = db.prepare(
    'SELECT stock_before, delta, stock_after, typeof(stock_before) AS t_before, typeof(delta) AS t_delta FROM stock_movements WHERE id = ?',
  );
  checkStmt.setReadBigInts(true);
  const storedCodex = checkStmt.get(targetMovId);
  assert.equal(storedCodex.t_before, 'integer');
  assert.equal(storedCodex.t_delta, 'integer');
  assert.equal(storedCodex.stock_before, 9007199254740993n);
  assert.equal(storedCodex.delta, -9007199254740839n);
  assert.equal(storedCodex.stock_after, 154n);

  // 3. Re-export via GET /api/system/backup (previously crashed with ERR_OUT_OF_RANGE!)
  const reExportRes = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(reExportRes.status, 200, JSON.stringify(reExportRes.data));
  const exportedMov = reExportRes.data.data.stockMovements.find((m) => m.id === targetMovId);
  assert.ok(exportedMov);
  assert.strictEqual(exportedMov.stock_before, '9007199254740993');
  assert.strictEqual(exportedMov.delta, -9007199254740839);
  assert.strictEqual(exportedMov.stock_after, 154);

  // Normal safe-range integers remain JS numbers; non-bigint types (string/null/float) preserved
  assert.strictEqual(typeof reExportRes.data.data.products[0].stock_qty, 'number');
  assert.strictEqual(typeof reExportRes.data.data.products[0].sale_price, 'number');
  if (reExportRes.data.data.orders.length > 0) {
    assert.strictEqual(typeof reExportRes.data.data.orders[0].tax_rate, 'number');
  }

  // 4. Restore the re-exported backup again (round-trip with 0 FK violations)
  const roundTripRes = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: reExportRes.data,
  });
  assert.equal(roundTripRes.status, 200, JSON.stringify(roundTripRes.data));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const storedAfterRoundTrip = checkStmt.get(targetMovId);
  assert.equal(storedAfterRoundTrip.stock_before, 9007199254740993n);
  assert.equal(storedAfterRoundTrip.delta, -9007199254740839n);
  assert.equal(storedAfterRoundTrip.stock_after, 154n);

  // 5. INT64_MAX and INT64_MIN boundary round-trip
  const boundarySnap = structuredClone(baseline);
  boundarySnap.data.stockMovements[0].stock_before = '9223372036854775807';
  boundarySnap.data.stockMovements[0].delta = '-9223372036854775807';
  boundarySnap.data.stockMovements[0].stock_after = 0;

  assert.ok(boundarySnap.data.registers.length > 0);
  assert.ok(boundarySnap.userStubs.length > 0);
  const shiftIdForMin = 'CA-INT64-MIN-1';
  boundarySnap.data.cashierShifts = [
    ...boundarySnap.data.cashierShifts,
    {
      id: shiftIdForMin,
      cashier_id: boundarySnap.userStubs[0].id,
      opened_at: '2026-05-01T08:00:00.000Z',
      closed_at: '2026-05-01T16:00:00.000Z',
      opening_cash: 0,
      expected_cash: 0,
      actual_cash: 0,
      variance: '-9223372036854775808',
      cash_sales: 0,
      cash_refunds: 0,
      non_cash_sales: 0,
      order_count: 0,
      status: 'DaDong',
      note: 'INT64_MIN boundary test',
      branch_id: 'CN01',
      register_id: boundarySnap.data.registers[0].id,
    },
  ];
  boundarySnap.counts.cashierShifts = boundarySnap.data.cashierShifts.length;

  const restoreBoundaryRes = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: boundarySnap,
  });
  assert.equal(restoreBoundaryRes.status, 200, JSON.stringify(restoreBoundaryRes.data));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  const shiftCheckStmt = db.prepare(
    'SELECT variance, typeof(variance) AS t_var FROM cashier_shifts WHERE id = ?',
  );
  shiftCheckStmt.setReadBigInts(true);
  const storedShift = shiftCheckStmt.get(shiftIdForMin);
  assert.equal(storedShift.t_var, 'integer');
  assert.equal(storedShift.variance, -9223372036854775808n);

  const exportBoundaryRes = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exportBoundaryRes.status, 200, JSON.stringify(exportBoundaryRes.data));
  const exportedBoundaryMov = exportBoundaryRes.data.data.stockMovements.find((m) => m.id === targetMovId);
  assert.strictEqual(exportedBoundaryMov.stock_before, '9223372036854775807');
  assert.strictEqual(exportedBoundaryMov.delta, '-9223372036854775807');
  assert.strictEqual(exportedBoundaryMov.stock_after, 0);
  const exportedShift = exportBoundaryRes.data.data.cashierShifts.find((s) => s.id === shiftIdForMin);
  assert.strictEqual(exportedShift.variance, '-9223372036854775808');

  // Verify exported boundary snapshot also passes offline ledger reconciliation with 0 hard errors
  const boundaryLedgerReport = reconcileBackupLedger(exportBoundaryRes.data);
  assert.equal(boundaryLedgerReport.ok, true);
  assert.equal(boundaryLedgerReport.errors.length, 0);

  const roundTripBoundaryRes = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: exportBoundaryRes.data,
  });
  assert.equal(roundTripBoundaryRes.status, 200, JSON.stringify(roundTripBoundaryRes.data));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(shiftCheckStmt.get(shiftIdForMin).variance, -9223372036854775808n);

  // 6. Out-of-int64-range rejection (both ledger and non-ledger INTEGER columns)
  const outOfRangeCases = [
    {
      name: 'stock_movements stock_before = INT64_MAX + 1',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = '9223372036854775808';
        snap.data.stockMovements[0].delta = '-9223372036854775808';
        snap.data.stockMovements[0].stock_after = 0;
      },
    },
    {
      name: 'stock_movements delta = INT64_MIN - 1',
      mutate(snap) {
        snap.data.stockMovements[0].stock_before = '9223372036854775807';
        snap.data.stockMovements[0].delta = '-9223372036854775809';
        snap.data.stockMovements[0].stock_after = 0;
      },
    },
    {
      name: 'non-ledger INTEGER column min_stock = INT64_MAX + 1',
      mutate(snap) {
        snap.data.products[0].min_stock = '9223372036854775808';
      },
    },
    {
      name: 'non-ledger INTEGER column min_stock = INT64_MIN - 1',
      mutate(snap) {
        snap.data.products[0].min_stock = '-9223372036854775809';
      },
    },
  ];

  for (const tc of outOfRangeCases) {
    const bad = structuredClone(baseline);
    tc.mutate(bad);
    const res = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(res.status, 400, `Expected HTTP 400 for ${tc.name}, got ${res.status}`);
    assert.equal(res.data?.error?.code, 'INVALID_BACKUP_INVARIANT', tc.name);
  }
});

test('RF22-AUD-02-R2: Offline ledger verifier rejects all 6 malformed stock ledger fixtures (INVALID, exit 1)', async (t) => {
  const { req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const validSqlite = exp.data;

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function assertCliInvalid(name, payload, expectedCode) {
    const report = reconcileBackupLedger(payload);
    assert.equal(report.ok, false, `${name}: expected ok=false`);
    assert.equal(report.status, 'INVALID', `${name}: expected INVALID, got ${report.status}`);
    assert.ok(report.errors.length >= 1, `${name}: expected at least 1 error`);
    if (expectedCode) {
      assert.ok(
        report.errors.some((e) => e.code === expectedCode),
        `${name}: expected error code ${expectedCode}, got ${JSON.stringify(report.errors.map((e) => e.code))}`,
      );
    }

    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    for (const extraArgs of [[], ['--strict']]) {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
          encoding: 'utf8',
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      assert.equal(exitCode, 1, `${name} (${extraArgs.join(' ') || 'default'}): expected exit 1`);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false, `${name}: CLI ok=false`);
      assert.equal(parsed.status, 'INVALID', `${name}: CLI status=INVALID`);
    }
  }

  // Fixture 1: Missing / null / non-string / empty-trimmed product_id on stockMovements
  const movMissingPid = structuredClone(validSqlite);
  delete movMissingPid.data.stockMovements[0].product_id;
  assertCliInvalid('mov-missing-product-id', movMissingPid, 'MISSING_PRODUCT_ID');

  const movNullPid = structuredClone(validSqlite);
  movNullPid.data.stockMovements[0].product_id = null;
  assertCliInvalid('mov-null-product-id', movNullPid, 'MISSING_PRODUCT_ID');

  const movEmptyPid = structuredClone(validSqlite);
  movEmptyPid.data.stockMovements[0].product_id = '   ';
  assertCliInvalid('mov-empty-product-id', movEmptyPid, 'MISSING_PRODUCT_ID');

  const movNonStringPid = structuredClone(validSqlite);
  movNonStringPid.data.stockMovements[0].product_id = 12345;
  assertCliInvalid('mov-nonstring-product-id', movNonStringPid, 'MISSING_PRODUCT_ID');

  // Fixture 2: Missing (undefined) or null products.stock_qty, and invalid products.id
  const prodMissingQty = structuredClone(validSqlite);
  delete prodMissingQty.data.products[0].stock_qty;
  assertCliInvalid('prod-missing-stock-qty', prodMissingQty, 'MISSING_REQUIRED_FIELD');

  const prodNullQty = structuredClone(validSqlite);
  prodNullQty.data.products[0].stock_qty = null;
  assertCliInvalid('prod-null-stock-qty', prodNullQty, 'MISSING_REQUIRED_FIELD');

  const prodMissingId = structuredClone(validSqlite);
  prodMissingId.data.products[0].id = '  ';
  assertCliInvalid('prod-empty-id', prodMissingId, 'MISSING_REQUIRED_FIELD');

  // Fixture 3: Orphan references to non-existent product across stockMovements, branchInventory, productBatches
  const r2Branches = [
    { id: 'CN01', name: 'Chi nhánh chính' },
    { id: 'CN02', name: 'Chi nhánh 2' },
  ];
  const orphanMovement = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 7 }],
    stockMovements: [
      sampleMovement({ id: 'M-OK', product_id: 'SP001', stock_before: 0, delta: 7, stock_after: 7 }),
      sampleMovement({ id: 'M-ORPHAN', product_id: 'SP_UNKNOWN', stock_before: 0, delta: 5, stock_after: 5 }),
    ],
  });
  assertCliInvalid('orphan-stock-movement', orphanMovement, 'ORPHAN_PRODUCT_REFERENCE');

  const orphanBranchInv = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    branchInventory: [{ branch_id: 'CN02', product_id: 'SP_UNKNOWN', stock_qty: 5 }],
  });
  assertCliInvalid('orphan-branch-inventory', orphanBranchInv, 'ORPHAN_PRODUCT_REFERENCE');

  const orphanBatch = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    productBatches: [{ id: 'B-ORPHAN', branch_id: 'CN01', product_id: 'SP_UNKNOWN', initial_qty: 5, qty_remaining: 5 }],
  });
  assertCliInvalid('orphan-product-batch', orphanBatch, 'ORPHAN_PRODUCT_REFERENCE');

  // Non-CN01 stockMovements without matching branchInventory balance row must not be silently skipped
  const missingBranchBalance = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    stockMovements: [
      sampleMovement({ id: 'M-CN02', branch_id: 'CN02', product_id: 'SP001', stock_before: 0, delta: 5, stock_after: 5 }),
    ],
  });
  assertCliInvalid('missing-branch-balance', missingBranchBalance, 'MISSING_BRANCH_INVENTORY');

  // Fixture 4: CN01 branchInventory must NOT mask invalid or disagreeing products.stock_qty
  const cn01MaskWrongQty = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 999 }],
    branchInventory: [{ branch_id: 'CN01', product_id: 'SP001', stock_qty: 7 }],
    stockMovements: [
      sampleMovement({ id: 'M-CN01', branch_id: 'CN01', product_id: 'SP001', stock_before: 0, delta: 7, stock_after: 7 }),
    ],
  });
  assertCliInvalid('cn01-branch-inv-masks-wrong-product-qty', cn01MaskWrongQty, 'CN01_BALANCE_MISMATCH');

  const cn01MaskNullQty = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: null }],
    branchInventory: [{ branch_id: 'CN01', product_id: 'SP001', stock_qty: 7 }],
    stockMovements: [
      sampleMovement({ id: 'M-CN01-N', branch_id: 'CN01', product_id: 'SP001', stock_before: 0, delta: 7, stock_after: 7 }),
    ],
  });
  assertCliInvalid('cn01-branch-inv-masks-null-product-qty', cn01MaskNullQty, 'MISSING_REQUIRED_FIELD');

  // branchInventory also requires non-empty branch_id and non-null non-negative int64 stock_qty
  const branchInvMissingQty = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    branchInventory: [{ branch_id: 'CN02', product_id: 'SP001', stock_qty: null }],
  });
  assertCliInvalid('branch-inv-null-stock-qty', branchInvMissingQty, 'MISSING_REQUIRED_FIELD');

  const branchInvEmptyBranch = makePgSnapshot({
    branches: r2Branches,
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    branchInventory: [{ branch_id: '   ', product_id: 'SP001', stock_qty: 5 }],
  });
  assertCliInvalid('branch-inv-empty-branch-id', branchInvEmptyBranch, 'MISSING_REQUIRED_FIELD');

  // Fixture 5: Missing counts.stockMovements when snapshot.counts is present
  const missingCountsEntry = structuredClone(validSqlite);
  delete missingCountsEntry.counts.stockMovements;
  assertCliInvalid('missing-counts-stock-movements', missingCountsEntry, 'INVALID_BACKUP_SCHEMA');

  // Backward compatibility: legacy SQLite backup with no counts property at all still passes as VALID
  const legacyNoCounts = structuredClone(validSqlite);
  delete legacyNoCounts.counts;
  const legacyReport = reconcileBackupLedger(legacyNoCounts);
  assert.equal(legacyReport.ok, true);
  assert.equal(legacyReport.status, 'VALID');
  assert.equal(legacyReport.errors.length, 0);
});

test('RF22-AUD-04-R2: SQLite restore rejects overflow and non-canonical numeric strings on INTEGER columns without mutating DB', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);

  const baselineRes = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(baselineRes.status, 200);
  const baseline = baselineRes.data;
  assert.ok(baseline.data.products.length > 0);
  const targetProdId = baseline.data.products[0].id;

  // Set sentinel on target DB to prove rejected restores leave DB completely untouched
  db.prepare("UPDATE tham_so SET gia_tri = 'R2_INT_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);

  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  const rejectedCases = [
    {
      name: 'Codex #1: whitespace + int64 overflow on min_stock',
      mutate(snap) {
        snap.data.products[0].min_stock = ' 9223372036854775808 ';
      },
    },
    {
      name: 'Codex #2: scientific notation overflow on min_stock',
      mutate(snap) {
        snap.data.products[0].min_stock = '1e20';
      },
    },
    {
      name: 'Codex #3: decimal .0 overflow on cost_price',
      mutate(snap) {
        snap.data.products[0].cost_price = '9223372036854775808.0';
      },
    },
    {
      name: 'Codex #4: decimal .0 > 2^53 on cost_price (must NOT silently round to 9007199254740992)',
      mutate(snap) {
        snap.data.products[0].cost_price = '9007199254740993.0';
      },
    },
    {
      name: 'non-integer JS float on INTEGER column min_stock',
      mutate(snap) {
        snap.data.products[0].min_stock = 12.5;
      },
    },
    {
      name: 'non-numeric text on INTEGER column min_stock',
      mutate(snap) {
        snap.data.products[0].min_stock = 'abc';
      },
    },
  ];

  for (const tc of rejectedCases) {
    const bad = structuredClone(baseline);
    tc.mutate(bad);
    const res = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(res.status, 400, `Expected HTTP 400 for ${tc.name}, got ${res.status}`);
    assert.equal(res.data?.error?.code, 'INVALID_BACKUP_INVARIANT', tc.name);
    assert.equal(mutatingExecs, 0, `Target DB must not begin mutation on ${tc.name}`);
    assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed after rejected ${tc.name}`);
    assert.equal(
      db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
      'R2_INT_SENTINEL',
    );
  }

  // Valid canonical int64 string "9007199254740993" on cost_price round-trips 200 -> 200 -> 200 without precision loss
  const validBigIntSnap = structuredClone(baseline);
  validBigIntSnap.data.products[0].cost_price = '9007199254740993';
  const r1 = await req('POST', '/api/system/restore', { token: adminToken, body: validBigIntSnap });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));

  const prodStmt = db.prepare('SELECT cost_price, typeof(cost_price) AS ty FROM products WHERE id = ?');
  prodStmt.setReadBigInts(true);
  const stored1 = prodStmt.get(targetProdId);
  assert.equal(stored1.ty, 'integer');
  assert.equal(stored1.cost_price, 9007199254740993n);

  const exp2 = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp2.status, 200, JSON.stringify(exp2.data));
  const exportedProd = exp2.data.data.products.find((p) => p.id === targetProdId);
  assert.strictEqual(exportedProd.cost_price, '9007199254740993');

  const r2 = await req('POST', '/api/system/restore', { token: adminToken, body: exp2.data });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(prodStmt.get(targetProdId).cost_price, 9007199254740993n);
});

test('RF22-AUD-02-R3: Offline CLI and HTTP restore reject duplicate CN01/branchInventory keys, missing/null lot quantities, and null/invalid movement branches', async (t) => {
  const { req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const validSqlite = exp.data;
  const prod0 = validSqlite.data.products[0];
  assert.ok(prod0);
  assert.ok(validSqlite.data.productBatches.length > 0);
  assert.ok(validSqlite.data.stockMovements.length > 0);

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function assertCliInvalid(name, payload, expectedCode) {
    const report = reconcileBackupLedger(payload);
    assert.equal(report.ok, false, `${name}: expected ok=false, got ${JSON.stringify(report)}`);
    assert.equal(report.status, 'INVALID', `${name}: expected INVALID, got ${report.status}`);
    if (expectedCode) {
      assert.ok(
        report.errors.some((e) => e.code === expectedCode),
        `${name}: expected error code ${expectedCode}, got ${JSON.stringify(report.errors.map((e) => e.code))}`,
      );
    }

    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    for (const extraArgs of [[], ['--strict']]) {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
          encoding: 'utf8',
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      assert.equal(exitCode, 1, `${name} (${extraArgs.join(' ') || 'default'}): expected exit 1, got ${exitCode}`);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false, `${name}: CLI ok=false`);
      assert.equal(parsed.status, 'INVALID', `${name}: CLI status=INVALID`);
    }
  }

  // 1a. Duplicate CN01 branchInventory rows (both matching products.stock_qty)
  const dupCn01Matching = structuredClone(validSqlite);
  dupCn01Matching.data.branchInventory = [
    { branch_id: 'CN01', product_id: prod0.id, stock_qty: prod0.stock_qty, cost_price: prod0.cost_price, damaged_stock_qty: 0 },
    { branch_id: 'CN01', product_id: prod0.id, stock_qty: prod0.stock_qty, cost_price: prod0.cost_price, damaged_stock_qty: 0 },
  ];
  dupCn01Matching.counts.branchInventory = 2;
  assertCliInvalid('dup-cn01-matching', dupCn01Matching, 'DUPLICATE_BRANCH_INVENTORY');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: dupCn01Matching })).status,
    400,
    'HTTP restore must reject duplicate CN01 branch_inventory',
  );

  // 1b. Duplicate CN01 branchInventory rows (one matching, one conflicting)
  const dupCn01Conflicting = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 10 }],
    branchInventory: [
      { branch_id: 'CN01', product_id: 'SP001', stock_qty: 10 },
      { branch_id: 'CN01', product_id: 'SP001', stock_qty: 99 },
    ],
  });
  assertCliInvalid('dup-cn01-conflicting', dupCn01Conflicting, 'DUPLICATE_BRANCH_INVENTORY');

  // 1c. Duplicate non-CN01 branchInventory rows (both normal and when first row has null qty)
  const dupCn02 = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    branchInventory: [
      { branch_id: 'CN02', product_id: 'SP001', stock_qty: 5 },
      { branch_id: 'CN02', product_id: 'SP001', stock_qty: 5 },
    ],
  });
  assertCliInvalid('dup-cn02', dupCn02, 'DUPLICATE_BRANCH_INVENTORY');

  const dupCn02FirstNull = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
    branchInventory: [
      { branch_id: 'CN02', product_id: 'SP001', stock_qty: null },
      { branch_id: 'CN02', product_id: 'SP001', stock_qty: 5 },
    ],
  });
  assertCliInvalid('dup-cn02-first-null', dupCn02FirstNull, 'DUPLICATE_BRANCH_INVENTORY');

  // 1d. Duplicate productBatches.id and duplicate branches.id
  const dupBatchId = structuredClone(validSqlite);
  dupBatchId.data.productBatches.push(structuredClone(dupBatchId.data.productBatches[0]));
  dupBatchId.counts.productBatches = dupBatchId.data.productBatches.length;
  assertCliInvalid('dup-batch-id', dupBatchId, 'DUPLICATE_BATCH_ID');

  const dupBranchId = structuredClone(validSqlite);
  dupBranchId.data.branches.push(structuredClone(dupBranchId.data.branches[0]));
  dupBranchId.counts.branches = dupBranchId.data.branches.length;
  assertCliInvalid('dup-branch-id', dupBranchId, 'DUPLICATE_BRANCH_ID');

  // 2. Missing / null lot quantities and invalid branch_id on productBatches
  const batchMissingRem = structuredClone(validSqlite);
  delete batchMissingRem.data.productBatches[0].qty_remaining;
  assertCliInvalid('batch-missing-qty-remaining', batchMissingRem, 'MISSING_REQUIRED_FIELD');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: batchMissingRem })).status,
    400,
  );

  const batchNullRem = structuredClone(validSqlite);
  batchNullRem.data.productBatches[0].qty_remaining = null;
  assertCliInvalid('batch-null-qty-remaining', batchNullRem, 'MISSING_REQUIRED_FIELD');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: batchNullRem })).status,
    400,
  );

  const batchMissingInit = structuredClone(validSqlite);
  delete batchMissingInit.data.productBatches[0].initial_qty;
  assertCliInvalid('batch-missing-initial-qty', batchMissingInit, 'MISSING_REQUIRED_FIELD');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: batchMissingInit })).status,
    400,
  );

  const batchNullInit = structuredClone(validSqlite);
  batchNullInit.data.productBatches[0].initial_qty = null;
  assertCliInvalid('batch-null-initial-qty', batchNullInit, 'MISSING_REQUIRED_FIELD');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: batchNullInit })).status,
    400,
  );

  const batchNullBranch = structuredClone(validSqlite);
  batchNullBranch.data.productBatches[0].branch_id = null;
  assertCliInvalid('batch-null-branch-id', batchNullBranch, 'INVALID_BRANCH_ID');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: batchNullBranch })).status,
    400,
  );

  const batchOrphanBranch = structuredClone(validSqlite);
  batchOrphanBranch.data.productBatches[0].branch_id = 'CN99';
  assertCliInvalid('batch-orphan-branch-id', batchOrphanBranch, 'ORPHAN_BRANCH_REFERENCE');

  // 3. Explicit null movement branch_id on stockMovements (both SQLite and PG) + absent on v2/PG + orphan branch
  const movNullBranchSqlite = structuredClone(validSqlite);
  movNullBranchSqlite.data.stockMovements[0].branch_id = null;
  assertCliInvalid('mov-null-branch-sqlite', movNullBranchSqlite, 'INVALID_BRANCH_ID');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: movNullBranchSqlite })).status,
    400,
  );

  const movNullBranchPg = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 7 }],
    stockMovements: [
      sampleMovement({ id: 'M-NULL-BR', product_id: 'SP001', stock_before: 0, delta: 7, stock_after: 7, branch_id: null }),
    ],
  });
  assertCliInvalid('mov-null-branch-pg', movNullBranchPg, 'INVALID_BRANCH_ID');

  const movAbsentBranchV2 = structuredClone(validSqlite);
  delete movAbsentBranchV2.data.stockMovements[0].branch_id;
  assertCliInvalid('mov-absent-branch-sqlite-v2', movAbsentBranchV2, 'INVALID_BRANCH_ID');

  const movAbsentBranchPg = makePgSnapshot({
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 7 }],
    stockMovements: [
      (() => {
        const m = sampleMovement({ id: 'M-NO-BR', product_id: 'SP001', stock_before: 0, delta: 7, stock_after: 7 });
        delete m.branch_id;
        return m;
      })(),
    ],
  });
  assertCliInvalid('mov-absent-branch-pg', movAbsentBranchPg, 'INVALID_BRANCH_ID');

  const movOrphanBranch = structuredClone(validSqlite);
  movOrphanBranch.data.stockMovements[0].branch_id = 'CN99';
  assertCliInvalid('mov-orphan-branch', movOrphanBranch, 'ORPHAN_BRANCH_REFERENCE');

  // Legacy v1 SQLite backup omitting branch_id remains VALID
  const legacyV1 = structuredClone(validSqlite);
  legacyV1.schemaVersion = 'retailflow-sqlite-v1';
  for (const m of legacyV1.data.stockMovements) delete m.branch_id;
  for (const b of legacyV1.data.productBatches) delete b.branch_id;
  const legacyV1Report = reconcileBackupLedger(legacyV1);
  assert.equal(legacyV1Report.ok, true, JSON.stringify(legacyV1Report));
  assert.equal(legacyV1Report.status, 'VALID');
});

test('RF22-AUD-04-R3: Offline CLI and HTTP SQLite restore achieve 100% parity on INTEGER columns and non-negative costs/prices', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const baseline = exp.data;
  const prod0 = baseline.data.products[0];

  db.prepare("UPDATE tham_so SET gia_tri = 'R3_PARITY_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);

  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-04-r3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const invalidIntegerValues = [
    { tag: 'ws-overflow', val: ' 9223372036854775808 ' },
    { tag: 'sci-overflow', val: '1e20' },
    { tag: 'dec-overflow', val: '9223372036854775808.0' },
    { tag: 'dec-unsafe-int64', val: '9007199254740993.0' },
    { tag: 'js-float', val: 12.5 },
    { tag: 'negative', val: -1 },
    { tag: 'alpha', val: 'abc' },
    { tag: 'unsafe-js-number', val: 9007199254740992 },
    { tag: 'explicit-null', val: null },
  ];

  const targets = [
    {
      label: 'products.cost_price',
      apply(snap, val) {
        snap.data.products[0].cost_price = val;
      },
    },
    {
      label: 'products.sale_price',
      apply(snap, val) {
        snap.data.products[0].sale_price = val;
      },
    },
    {
      label: 'products.min_stock',
      apply(snap, val) {
        snap.data.products[0].min_stock = val;
      },
    },
    {
      label: 'branchInventory.cost_price',
      apply(snap, val) {
        snap.data.branchInventory = [
          {
            branch_id: 'CN01',
            product_id: prod0.id,
            stock_qty: prod0.stock_qty,
            cost_price: val,
            damaged_stock_qty: 0,
          },
        ];
        snap.counts.branchInventory = 1;
      },
    },
    {
      label: 'productBatches.unit_cost',
      apply(snap, val) {
        snap.data.productBatches[0].unit_cost = val;
      },
    },
  ];

  for (const target of targets) {
    for (const iv of invalidIntegerValues) {
      const name = `${target.label}-${iv.tag}`.replace(/[^a-zA-Z0-9_-]/g, '_');
      const bad = structuredClone(baseline);
      target.apply(bad, iv.val);

      // 1. Live HTTP SQLite restore must reject with HTTP 400 and 0 DB mutation
      const httpRes = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
      assert.equal(httpRes.status, 400, `HTTP restore expected 400 for ${name}, got ${httpRes.status}`);
      assert.equal(mutatingExecs, 0, `Target DB mutated on ${name}`);
      assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed on ${name}`);

      // 2. Offline reconcileBackupLedger must report INVALID
      const report = reconcileBackupLedger(bad);
      assert.equal(report.ok, false, `reconcileBackupLedger expected ok=false for ${name}`);
      assert.equal(report.status, 'INVALID', `reconcileBackupLedger expected INVALID for ${name}, got ${report.status}`);

      // 3. Offline CLI must exit 1 in both default and --strict (spot-check all targets for key values, and products.cost_price for all values)
      if (target.label === 'products.cost_price' || ['dec-overflow', 'sci-overflow', 'negative', 'explicit-null'].includes(iv.tag)) {
        const filePath = join(dir, `${name}.json`);
        writeFileSync(filePath, JSON.stringify(bad));
        for (const extraArgs of [[], ['--strict']]) {
          let exitCode = 0;
          let stdout = '';
          try {
            stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
              encoding: 'utf8',
            });
          } catch (err) {
            exitCode = err.status;
            stdout = err.stdout;
          }
          assert.equal(exitCode, 1, `CLI (${extraArgs.join(' ') || 'default'}) expected exit 1 for ${name}, got ${exitCode}`);
          const parsed = JSON.parse(stdout);
          assert.equal(parsed.status, 'INVALID');
        }
      }
    }
  }

  // Non-ledger INTEGER column on another SQLite table (e.g. orderItems.unit_cost_snapshot)
  if (baseline.data.orderItems && baseline.data.orderItems.length > 0) {
    const badOrderItem = structuredClone(baseline);
    badOrderItem.data.orderItems[0].unit_cost_snapshot = '9223372036854775808.0';
    const httpRes = await req('POST', '/api/system/restore', { token: adminToken, body: badOrderItem });
    assert.equal(httpRes.status, 400);
    const report = reconcileBackupLedger(badOrderItem);
    assert.equal(report.ok, false);
    assert.equal(report.status, 'INVALID');
  }

  // Valid exact int64 string on SQLite products.cost_price passes BOTH HTTP restore and CLI as VALID (exit 0 / 0)
  const validInt64Cost = structuredClone(baseline);
  validInt64Cost.data.products[0].cost_price = '9007199254740993';
  const validReport = reconcileBackupLedger(validInt64Cost);
  assert.equal(validReport.ok, true, JSON.stringify(validReport));
  assert.equal(validReport.status, 'VALID');

  const validFile = join(dir, 'valid-int64-cost.json');
  writeFileSync(validFile, JSON.stringify(validInt64Cost));
  for (const extraArgs of [[], ['--strict']]) {
    const out = JSON.parse(execFileSync(process.execPath, [VERIFY_CLI, validFile, ...extraArgs], { encoding: 'utf8' }));
    assert.equal(out.ok, true);
    assert.equal(out.status, 'VALID');
  }

  // Valid PG backup with NUMERIC(18,4) decimal cost_price & unit_cost remains VALID
  const validPgDecimal = makePgSnapshot({
    branches: [{ id: 'CN01', name: 'Main' }],
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 10, cost_price: '12345.6700', sale_price: 20000, min_stock: 5 }],
    productBatches: [{ id: 'LOT-1', product_id: 'SP001', branch_id: 'CN01', initial_qty: 10, qty_remaining: 10, unit_cost: '12345.6700' }],
    stockMovements: [
      sampleMovement({ id: 'M-PG-1', product_id: 'SP001', branch_id: 'CN01', stock_before: 0, delta: 10, stock_after: 10 }),
    ],
  });
  const pgDecimalReport = reconcileBackupLedger(validPgDecimal);
  assert.equal(pgDecimalReport.ok, true, JSON.stringify(pgDecimalReport));
  assert.equal(pgDecimalReport.status, 'VALID');
});

test('RF22-AUD-02-R4A: SQLite v2 restore and CLI reject omitted or orphan branch_id before mutating DB while preserving legacy v1', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);
  const managerLogin = await req('POST', '/api/auth/login', {
    body: { username: 'quanly', password: '123456' },
  });
  assert.equal(managerLogin.status, 200);
  const managerToken = managerLogin.data.token;

  // Create branch CN02 and transfer stock into CN02 so backup contains real CN02 movements, batches, and branch_inventory
  const createBranchRes = await req('POST', '/api/branches', {
    token: adminToken,
    body: { code: 'CN02', name: 'Chi nhanh 02', address: '456 Le Loi' },
  });
  assert.equal(createBranchRes.status, 201, JSON.stringify(createBranchRes.data));

  const transferDraft = await req('POST', '/api/stock-transfers', {
    token: managerToken,
    body: { destinationBranchId: 'CN02', items: [{ productId: 'SP001', quantity: 5 }] },
  });
  assert.equal(transferDraft.status, 201, JSON.stringify(transferDraft.data));
  const transferId = transferDraft.data.item.id;
  assert.equal(
    (await req('POST', `/api/stock-transfers/${transferId}/dispatch`, { token: managerToken })).status,
    200,
  );
  // Receive into CN02 as warehouse user (different actor from dispatcher)
  const assignWhRes = await req('PATCH', '/api/staff/NV004/branch', {
    token: adminToken,
    body: { branchId: 'CN02' },
  });
  assert.equal(assignWhRes.status, 200, JSON.stringify(assignWhRes.data));
  const whCn02Login = await req('POST', '/api/auth/login', {
    body: { username: 'kho', password: '123456' },
  });
  assert.equal(whCn02Login.status, 200);
  const receiveRes = await req('POST', `/api/stock-transfers/${transferId}/receive`, {
    token: whCn02Login.data.token,
    body: { items: [{ productId: 'SP001', quantity: 5 }] },
  });
  assert.equal(receiveRes.status, 200, JSON.stringify(receiveRes.data));

  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const v2Backup = exp.data;
  const cn02MovIdx = v2Backup.data.stockMovements.findIndex((m) => m.branch_id === 'CN02');
  const cn02BatchIdx = v2Backup.data.productBatches.findIndex((b) => b.branch_id === 'CN02');
  const cn02InvIdx = v2Backup.data.branchInventory.findIndex((bi) => bi.branch_id === 'CN02');
  assert.ok(cn02MovIdx >= 0, 'Expected a real CN02 stock_movements row');
  assert.ok(cn02BatchIdx >= 0, 'Expected a real CN02 product_batches row');
  assert.ok(cn02InvIdx >= 0, 'Expected a real CN02 branch_inventory row');

  // Set target DB sentinel & spy on mutating SQL to prove zero target DB mutation on rejection
  db.prepare("UPDATE tham_so SET gia_tri = 'R4A_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);
  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r4a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const rejectCases = [
    {
      name: 'v2-cn02-movement-omitted-branch-id',
      mutate(snap) {
        delete snap.data.stockMovements[cn02MovIdx].branch_id;
      },
    },
    {
      name: 'v2-cn02-batch-omitted-branch-id',
      mutate(snap) {
        delete snap.data.productBatches[cn02BatchIdx].branch_id;
      },
    },
    {
      name: 'v2-cn02-branch-inventory-omitted-branch-id',
      mutate(snap) {
        delete snap.data.branchInventory[cn02InvIdx].branch_id;
      },
    },
    {
      name: 'v2-order-omitted-branch-id',
      mutate(snap) {
        delete snap.data.orders[0].branch_id;
      },
    },
    {
      name: 'v2-movement-orphan-branch-cn99',
      mutate(snap) {
        snap.data.stockMovements[cn02MovIdx].branch_id = 'CN99';
      },
    },
    {
      name: 'v2-batch-orphan-branch-cn99',
      mutate(snap) {
        snap.data.productBatches[cn02BatchIdx].branch_id = 'CN99';
      },
    },
    {
      name: 'v2-branch-inventory-orphan-branch-cn99',
      mutate(snap) {
        snap.data.branchInventory[cn02InvIdx].branch_id = 'CN99';
      },
    },
  ];

  for (const tc of rejectCases) {
    const bad = structuredClone(v2Backup);
    tc.mutate(bad);

    const httpRes = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(httpRes.status, 400, `HTTP restore expected 400 for ${tc.name}, got ${httpRes.status}`);
    assert.equal(httpRes.data?.error?.code, 'INVALID_BACKUP_INVARIANT', tc.name);
    assert.equal(mutatingExecs, 0, `Target DB must not mutate on ${tc.name}`);
    assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed on ${tc.name}`);
    assert.equal(
      db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
      'R4A_SENTINEL',
    );

    const report = reconcileBackupLedger(bad);
    assert.equal(report.ok, false, `CLI report expected ok=false for ${tc.name}`);
    assert.equal(report.status, 'INVALID', `CLI report expected INVALID for ${tc.name}, got ${report.status}`);

    const filePath = join(dir, `${tc.name}.json`);
    writeFileSync(filePath, JSON.stringify(bad));
    for (const extraArgs of [[], ['--strict']]) {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
          encoding: 'utf8',
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      assert.equal(exitCode, 1, `CLI (${extraArgs.join(' ') || 'default'}) expected exit 1 for ${tc.name}`);
      assert.equal(JSON.parse(stdout).status, 'INVALID', tc.name);
    }
  }

  // Genuine legacy single-store v1 backup omitting branch_id still restores 200 and passes CLI VALID (0/0),
  // while explicit branch_id: null on v1 is still rejected by both HTTP 400 and CLI INVALID (1/1).
  const singleStoreSrv = await startSqliteServer(t);
  const singleExp = await singleStoreSrv.req('GET', '/api/system/backup', {
    token: singleStoreSrv.adminToken,
  });
  assert.equal(singleExp.status, 200);
  const legacyV1 = structuredClone(singleExp.data);
  legacyV1.schemaVersion = 'retailflow-sqlite-v1';
  for (const key of ['stockMovements', 'productBatches', 'orders', 'returns']) {
    for (const row of legacyV1.data[key] || []) delete row.branch_id;
  }

  const legacyV1Report = reconcileBackupLedger(legacyV1);
  assert.equal(legacyV1Report.ok, true, JSON.stringify(legacyV1Report));
  assert.equal(legacyV1Report.status, 'VALID');
  const legacyV1Restore = await singleStoreSrv.req('POST', '/api/system/restore', {
    token: singleStoreSrv.adminToken,
    body: legacyV1,
  });
  assert.equal(legacyV1Restore.status, 200, JSON.stringify(legacyV1Restore.data));

  const legacyV1NullBranch = structuredClone(legacyV1);
  legacyV1NullBranch.data.stockMovements[0].branch_id = null;
  assert.equal(
    (
      await singleStoreSrv.req('POST', '/api/system/restore', {
        token: singleStoreSrv.adminToken,
        body: legacyV1NullBranch,
      })
    ).status,
    400,
  );
  assert.equal(reconcileBackupLedger(legacyV1NullBranch).status, 'INVALID');
});

test('RF22-AUD-02-R4B: Legacy CN001 branch catalog normalization matches SQLite restore 100% across HTTP and offline CLI', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const baseline = exp.data;

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r4b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function runCli(name, payload) {
    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    const results = {};
    for (const mode of ['default', 'strict']) {
      const args = mode === 'strict' ? [VERIFY_CLI, filePath, '--strict'] : [VERIFY_CLI, filePath];
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, args, { encoding: 'utf8' });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      results[mode] = { exitCode, report: JSON.parse(stdout) };
    }
    return results;
  }

  // 1. Genuine legacy retailflow-sqlite-v1 backup using branches.id = 'CN001' & branchSuppliers.branch_id = 'CN001'
  // (and omitting branch_id on stockMovements / productBatches / orders / returns, matching real v1 schema)
  const legacyCn001V1 = structuredClone(baseline);
  legacyCn001V1.schemaVersion = 'retailflow-sqlite-v1';
  legacyCn001V1.data.branches = legacyCn001V1.data.branches.map((b) =>
    b.id === 'CN01' ? { ...b, id: 'CN001', code: null } : b,
  );
  legacyCn001V1.data.branchSuppliers = legacyCn001V1.data.branchSuppliers.map((bs) =>
    bs.branch_id === 'CN01' ? { ...bs, branch_id: 'CN001' } : bs,
  );
  // Legacy v1 did not have registers table (normalizeBranchCatalog recreates POS-01 for CN01)
  legacyCn001V1.data.registers = [];
  legacyCn001V1.counts.registers = 0;
  for (const key of ['stockMovements', 'productBatches', 'orders', 'returns']) {
    for (const row of legacyCn001V1.data[key] || []) delete row.branch_id;
  }

  const httpV1 = await req('POST', '/api/system/restore', { token: adminToken, body: legacyCn001V1 });
  assert.equal(httpV1.status, 200, JSON.stringify(httpV1.data));
  assert.deepEqual(
    db.prepare('SELECT id FROM branches ORDER BY id').all().map((r) => r.id),
    ['CN01'],
  );

  const cliV1 = runCli('legacy-cn001-v1', legacyCn001V1);
  assert.equal(cliV1.default.exitCode, 0, JSON.stringify(cliV1.default.report));
  assert.equal(cliV1.strict.exitCode, 0, JSON.stringify(cliV1.strict.report));
  assert.equal(cliV1.default.report.status, 'VALID');

  // 2. SQLite v2 backup with branches containing 'CN001' (or both 'CN001' and 'CN01') + 'CN01' rows
  const v2Cn001Catalog = structuredClone(baseline);
  v2Cn001Catalog.data.branches = [
    ...v2Cn001Catalog.data.branches.map((b) => (b.id === 'CN01' ? { ...b, id: 'CN001', code: 'CN001' } : b)),
  ];
  v2Cn001Catalog.data.branchSuppliers = v2Cn001Catalog.data.branchSuppliers.map((bs) =>
    bs.branch_id === 'CN01' ? { ...bs, branch_id: 'CN001' } : bs,
  );
  const httpV2Catalog = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: v2Cn001Catalog,
  });
  assert.equal(httpV2Catalog.status, 200, JSON.stringify(httpV2Catalog.data));
  const cliV2Catalog = runCli('v2-cn001-catalog', v2Cn001Catalog);
  assert.equal(cliV2Catalog.default.exitCode, 0, JSON.stringify(cliV2Catalog.default.report));
  assert.equal(cliV2Catalog.strict.exitCode, 0, JSON.stringify(cliV2Catalog.strict.report));
  assert.equal(cliV2Catalog.default.report.status, 'VALID');

  // 3. SQLite backup with branches containing BOTH 'CN001' and 'CN01' (distinct raw PKs, merged by normalizeBranchCatalog)
  const bothCn001AndCn01 = structuredClone(baseline);
  bothCn001AndCn01.data.branches.push({
    ...structuredClone(bothCn001AndCn01.data.branches[0]),
    id: 'CN001',
    code: 'CN001',
  });
  bothCn001AndCn01.counts.branches = bothCn001AndCn01.data.branches.length;
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: bothCn001AndCn01 })).status,
    200,
  );
  const cliBoth = runCli('sqlite-cn001-and-cn01-branches', bothCn001AndCn01);
  assert.equal(cliBoth.default.exitCode, 0, JSON.stringify(cliBoth.default.report));
  assert.equal(cliBoth.strict.exitCode, 0, JSON.stringify(cliBoth.strict.report));
  assert.equal(cliBoth.default.report.status, 'VALID');

  // 4. SQLite backup where operational tables explicitly reference 'CN001' (stockMovements / productBatches / branchInventory):
  // normalizeBranchCatalog deletes 'CN001' from branches without rewriting operational rows, so BOTH HTTP 400 and CLI INVALID reject!
  const prod0 = baseline.data.products[0];
  const badCn001Cases = [
    {
      name: 'cn001-in-stock-movements',
      mutate(snap) {
        snap.data.stockMovements[0].branch_id = 'CN001';
      },
    },
    {
      name: 'cn001-in-product-batches',
      mutate(snap) {
        snap.data.productBatches[0].branch_id = 'CN001';
      },
    },
    {
      name: 'cn001-in-branch-inventory',
      mutate(snap) {
        snap.data.branchInventory = [
          {
            branch_id: 'CN001',
            product_id: prod0.id,
            stock_qty: prod0.stock_qty,
            cost_price: prod0.cost_price,
            damaged_stock_qty: 0,
          },
        ];
        snap.counts.branchInventory = 1;
      },
    },
    {
      name: 'cn001-and-cn01-in-branch-inventory',
      mutate(snap) {
        snap.data.branchInventory = [
          {
            branch_id: 'CN001',
            product_id: prod0.id,
            stock_qty: prod0.stock_qty,
            cost_price: prod0.cost_price,
            damaged_stock_qty: 0,
          },
          {
            branch_id: 'CN01',
            product_id: prod0.id,
            stock_qty: prod0.stock_qty,
            cost_price: prod0.cost_price,
            damaged_stock_qty: 0,
          },
        ];
        snap.counts.branchInventory = 2;
      },
    },
    {
      name: 'duplicate-literal-cn001-branches',
      mutate(snap) {
        const cn001Branch = { ...structuredClone(snap.data.branches[0]), id: 'CN001', code: 'CN001' };
        snap.data.branches = [cn001Branch, { ...cn001Branch, code: 'CN001B' }];
        snap.counts.branches = 2;
      },
    },
  ];

  for (const tc of badCn001Cases) {
    const bad = structuredClone(v2Cn001Catalog);
    tc.mutate(bad);
    const httpBad = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(httpBad.status, 400, `HTTP restore expected 400 for ${tc.name}, got ${httpBad.status}`);
    const cliBad = runCli(tc.name, bad);
    assert.equal(cliBad.default.exitCode, 1, `CLI default expected exit 1 for ${tc.name}`);
    assert.equal(cliBad.strict.exitCode, 1, `CLI strict expected exit 1 for ${tc.name}`);
    assert.equal(cliBad.default.report.status, 'INVALID', tc.name);
  }

  // 5. PostgreSQL backup with branches: [{ id: 'CN001' }] and CN01 movement does NOT normalize CN001 -> CLI rejects as INVALID
  const pgCn001 = makePgSnapshot({
    branches: [{ id: 'CN001', name: 'Legacy' }],
    products: [{ id: 'SP001', sku: 'SP001', stock_qty: 5 }],
    stockMovements: [
      sampleMovement({ id: 'M-PG-CN01', branch_id: 'CN01', product_id: 'SP001', stock_before: 0, delta: 5, stock_after: 5 }),
    ],
  });
  const pgReport = reconcileBackupLedger(pgCn001);
  assert.equal(pgReport.ok, false);
  assert.equal(pgReport.status, 'INVALID');
  assert.ok(pgReport.errors.some((e) => e.code === 'ORPHAN_BRANCH_REFERENCE'));
});

test('RF22-AUD-04-R4: Offline CLI and HTTP SQLite restore reject ALL negative/violating CHECK-constrained integers across backup tables with 0 DB mutation', async (t) => {
  const { db, req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const baseline = exp.data;
  const prod0 = baseline.data.products[0];
  const sup0 = baseline.data.suppliers[0];
  const user0 = baseline.userStubs[0];
  const reg0 = baseline.data.registers[0];

  assert.ok(baseline.data.orders.length > 0);
  assert.ok(baseline.data.orderItems.length > 0);
  assert.ok(baseline.data.orderPayments.length > 0);
  assert.ok(baseline.data.returns.length > 0);
  assert.ok(baseline.data.returnItems.length > 0);
  assert.ok(baseline.data.vouchers.length > 0);
  assert.ok(baseline.data.promotions.length > 0);

  db.prepare("UPDATE tham_so SET gia_tri = 'R4_CHECK_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);
  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-04-r4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const checkCases = [
    {
      name: 'orders-total-amount-neg',
      mutate(snap) {
        snap.data.orders[0].total_amount = -1;
      },
    },
    {
      name: 'orders-subtotal-neg',
      mutate(snap) {
        snap.data.orders[0].subtotal = -100;
      },
    },
    {
      name: 'order-items-qty-neg',
      mutate(snap) {
        snap.data.orderItems[0].qty = -1;
      },
    },
    {
      name: 'order-items-unit-price-neg',
      mutate(snap) {
        snap.data.orderItems[0].unit_price_snapshot = -1;
      },
    },
    {
      name: 'order-payments-amount-neg',
      mutate(snap) {
        snap.data.orderPayments[0].amount = -1;
      },
    },
    {
      name: 'returns-refund-amount-neg',
      mutate(snap) {
        snap.data.returns[0].refund_amount = -1;
      },
    },
    {
      name: 'return-items-qty-neg',
      mutate(snap) {
        snap.data.returnItems[0].qty = -1;
      },
    },
    {
      name: 'vouchers-discount-value-neg',
      mutate(snap) {
        snap.data.vouchers[0].discount_value = -1;
      },
    },
    {
      name: 'promotions-discount-value-neg',
      mutate(snap) {
        snap.data.promotions[0].discount_value = -1;
      },
    },
    {
      name: 'products-min-stock-neg',
      mutate(snap) {
        snap.data.products[0].min_stock = -1;
      },
    },
    {
      name: 'products-units-per-case-zero',
      mutate(snap) {
        snap.data.products[0].units_per_case = 0;
      },
    },
    {
      name: 'products-expiry-warn-days-neg',
      mutate(snap) {
        snap.data.products[0].expiry_warn_days = -1;
      },
    },
    {
      name: 'suppliers-payment-terms-days-neg',
      mutate(snap) {
        snap.data.suppliers[0].payment_terms_days = -1;
      },
    },
    {
      name: 'cashier-shifts-opening-cash-neg',
      mutate(snap) {
        snap.data.cashierShifts = [
          {
            id: 'CA-NEG-1',
            cashier_id: user0.id,
            opened_at: '2026-05-01T08:00:00.000Z',
            closed_at: null,
            opening_cash: -1,
            expected_cash: 0,
            actual_cash: null,
            variance: null,
            cash_sales: 0,
            cash_refunds: 0,
            non_cash_sales: 0,
            order_count: 0,
            status: 'DangMo',
            note: '',
            branch_id: 'CN01',
            register_id: reg0.id,
          },
        ];
        snap.counts.cashierShifts = 1;
      },
    },
    {
      name: 'purchase-items-qty-neg',
      mutate(snap) {
        snap.data.purchases = [
          {
            id: 'PO-NEG-1',
            supplier_id: sup0.id,
            created_by: user0.id,
            approved_by: null,
            total_amount: 1000,
            expected_delivery_date: '',
            note: '',
            status: 'Draft',
            created_at: '2026-05-01T08:00:00.000Z',
            confirmed_at: null,
            branch_id: 'CN01',
          },
        ];
        snap.counts.purchases = 1;
        snap.data.purchaseItems = [
          {
            id: 1,
            purchase_id: 'PO-NEG-1',
            product_id: prod0.id,
            qty: -1,
            unit_cost: 1000,
            batch_code: '',
            mfg_date: '',
            expiry_date: '',
          },
        ];
        snap.counts.purchaseItems = 1;
      },
    },
    {
      name: 'supplier-payables-total-amount-neg',
      mutate(snap) {
        snap.data.purchases = [
          {
            id: 'PO-PAY-1',
            supplier_id: sup0.id,
            created_by: user0.id,
            approved_by: user0.id,
            total_amount: 1000,
            expected_delivery_date: '',
            note: '',
            status: 'Confirmed',
            created_at: '2026-05-01T08:00:00.000Z',
            confirmed_at: '2026-05-01T09:00:00.000Z',
            branch_id: 'CN01',
          },
        ];
        snap.counts.purchases = 1;
        snap.data.supplierPayables = [
          {
            id: 'CNCC-NEG-1',
            supplier_id: sup0.id,
            purchase_id: 'PO-PAY-1',
            receipt_id: null,
            total_amount: -1,
            paid_amount: 0,
            balance_amount: 0,
            credit_amount: 0,
            due_date: '2026-06-01',
            status: 'ChuaThanhToan',
            note: '',
            created_at: '2026-05-01T09:00:00.000Z',
            updated_at: '2026-05-01T09:00:00.000Z',
            branch_id: 'CN01',
            b2b_match_status: null,
          },
        ];
        snap.counts.supplierPayables = 1;
      },
    },
    {
      name: 'stock-transfer-items-quantity-neg',
      mutate(snap) {
        snap.data.branches.push({
          id: 'CN02',
          code: 'CN02',
          name: 'CN02',
          address: 'Test',
          area: 'TP. HCM',
          status: 'HoatDong',
          created_at: '2026-05-01T08:00:00.000Z',
        });
        snap.counts.branches = snap.data.branches.length;
        snap.data.stockTransfers = [
          {
            id: 'STO-NEG-1',
            source_branch_id: 'CN01',
            destination_branch_id: 'CN02',
            status: 'Draft',
            created_by: user0.id,
            dispatched_by: null,
            received_by: null,
            note: '',
            variance_reason: '',
            created_at: '2026-05-01T08:00:00.000Z',
            dispatched_at: null,
            received_at: null,
          },
        ];
        snap.counts.stockTransfers = 1;
        snap.data.stockTransferItems = [
          {
            id: 1,
            transfer_id: 'STO-NEG-1',
            product_id: prod0.id,
            quantity: -1,
            unit_cost: 1000,
            carrying_unit_cost: 1000,
            received_quantity: null,
            variance_quantity: null,
          },
        ];
        snap.counts.stockTransferItems = 1;
      },
    },
    {
      name: 'batch-writeoff-items-qty-neg',
      mutate(snap) {
        snap.data.batchWriteoffs = [
          {
            id: 'HUY-NEG-1',
            created_by: user0.id,
            approved_by: null,
            reason: 'Test',
            total_qty: 1,
            total_value: 1000,
            status: 'ChoDuyet',
            created_at: '2026-05-01T08:00:00.000Z',
            approved_at: null,
            branch_id: 'CN01',
          },
        ];
        snap.counts.batchWriteoffs = 1;
        snap.data.batchWriteoffItems = [
          {
            id: 1,
            writeoff_id: 'HUY-NEG-1',
            batch_id: snap.data.productBatches[0].id,
            product_id: prod0.id,
            batch_code: snap.data.productBatches[0].batch_code,
            expiry_date: '',
            qty: -1,
            unit_cost: 1000,
            line_value: 0,
            reason: 'Test',
          },
        ];
        snap.counts.batchWriteoffItems = 1;
      },
    },
  ];

  for (const tc of checkCases) {
    const bad = structuredClone(baseline);
    tc.mutate(bad);

    // 1. Live HTTP SQLite restore MUST reject with HTTP 400 and ZERO target DB mutation
    const httpRes = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(httpRes.status, 400, `HTTP restore expected 400 for ${tc.name}, got ${httpRes.status}`);
    assert.equal(httpRes.data?.error?.code, 'INVALID_BACKUP_INVARIANT', tc.name);
    assert.equal(mutatingExecs, 0, `Target DB must not mutate on ${tc.name}`);
    assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed on ${tc.name}`);
    assert.equal(
      db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
      'R4_CHECK_SENTINEL',
    );

    // 2. Offline reconcileBackupLedger MUST report INVALID
    const report = reconcileBackupLedger(bad);
    assert.equal(report.ok, false, `reconcileBackupLedger expected ok=false for ${tc.name}`);
    assert.equal(report.status, 'INVALID', `reconcileBackupLedger expected INVALID for ${tc.name}, got ${report.status}`);

    // 3. Offline CLI MUST exit 1 in both default and --strict modes
    const filePath = join(dir, `${tc.name}.json`);
    writeFileSync(filePath, JSON.stringify(bad));
    for (const extraArgs of [[], ['--strict']]) {
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, ...extraArgs], {
          encoding: 'utf8',
        });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      assert.equal(exitCode, 1, `CLI (${extraArgs.join(' ') || 'default'}) expected exit 1 for ${tc.name}`);
      assert.equal(JSON.parse(stdout).status, 'INVALID', tc.name);
    }
  }
});

test('RF22-AUD-02-R5: All branches(id) FK tables (branch_suppliers, registers, stock_transfers, B2B, PG audit_logs/users) rejected upfront with 0 DB mutation on orphan CN99', async (t) => {
  const { getSqliteBackupSchemaMetadata } = require('../src/server/bll/systemService');
  const schemaMeta = getSqliteBackupSchemaMetadata();
  const discoveredBranchFks = [];
  for (const [key, tableMeta] of schemaMeta.entries()) {
    for (const fk of tableMeta.branchFkColumns || []) {
      discoveredBranchFks.push(`${tableMeta.table}.${fk.column}`);
    }
  }
  discoveredBranchFks.sort();
  assert.deepEqual(discoveredBranchFks, [
    'b2b_purchase_terms.branch_id',
    'branch_inventory.branch_id',
    'branch_suppliers.branch_id',
    'debit_notes.branch_id',
    'purchase_asns.branch_id',
    'registers.branch_id',
    'stock_transfers.destination_branch_id',
    'stock_transfers.source_branch_id',
    'supplier_invoices.branch_id',
    'three_way_matches.branch_id',
  ]);

  const { db, req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const baseline = exp.data;
  assert.ok(baseline.data.branchSuppliers.length > 0);
  assert.ok(baseline.data.registers.length > 0);
  const expectedSupplierIds = baseline.data.branchSuppliers
    .filter((r) => r.branch_id === 'CN01')
    .map((r) => r.supplier_id)
    .sort();
  assert.ok(expectedSupplierIds.length > 0);
  const user0 = baseline.userStubs[0];
  const sup0 = baseline.data.suppliers[0];

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function runCli(name, payload) {
    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    const results = {};
    for (const mode of ['default', 'strict']) {
      const args = mode === 'strict' ? [VERIFY_CLI, filePath, '--strict'] : [VERIFY_CLI, filePath];
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, args, { encoding: 'utf8' });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      results[mode] = { exitCode, report: JSON.parse(stdout) };
    }
    return results;
  }

  // 1. Valid branchSuppliers with CN01 -> CLI VALID (0/0), HTTP 200, supplier links preserved
  const cliValidCn01 = runCli('valid-branch-suppliers-cn01', baseline);
  assert.equal(cliValidCn01.default.exitCode, 0, JSON.stringify(cliValidCn01.default.report));
  assert.equal(cliValidCn01.strict.exitCode, 0, JSON.stringify(cliValidCn01.strict.report));
  assert.equal(cliValidCn01.default.report.status, 'VALID');
  const httpValidCn01 = await req('POST', '/api/system/restore', { token: adminToken, body: baseline });
  assert.equal(httpValidCn01.status, 200, JSON.stringify(httpValidCn01.data));
  assert.deepEqual(
    db
      .prepare("SELECT supplier_id FROM branch_suppliers WHERE branch_id = 'CN01' ORDER BY supplier_id")
      .all()
      .map((r) => r.supplier_id),
    expectedSupplierIds,
  );

  // 2. Legacy branchSuppliers with CN001 on BOTH v1 and v2 -> CLI VALID (0/0), HTTP 200, normalized to CN01 & preserved
  for (const versionLabel of ['v1', 'v2']) {
    const legacySnap = structuredClone(baseline);
    legacySnap.data.branchSuppliers = legacySnap.data.branchSuppliers.map((bs) =>
      bs.branch_id === 'CN01' ? { ...bs, branch_id: 'CN001' } : bs,
    );
    if (versionLabel === 'v1') {
      legacySnap.schemaVersion = 'retailflow-sqlite-v1';
      legacySnap.data.branches = legacySnap.data.branches.map((b) =>
        b.id === 'CN01' ? { ...b, id: 'CN001', code: null } : b,
      );
      legacySnap.data.registers = [];
      legacySnap.counts.registers = 0;
      for (const key of ['stockMovements', 'productBatches', 'orders', 'returns']) {
        for (const row of legacySnap.data[key] || []) delete row.branch_id;
      }
    }
    const cliLegacy = runCli(`valid-branch-suppliers-cn001-${versionLabel}`, legacySnap);
    assert.equal(cliLegacy.default.exitCode, 0, JSON.stringify(cliLegacy.default.report));
    assert.equal(cliLegacy.strict.exitCode, 0, JSON.stringify(cliLegacy.strict.report));
    assert.equal(cliLegacy.default.report.status, 'VALID');
    const httpLegacy = await req('POST', '/api/system/restore', { token: adminToken, body: legacySnap });
    assert.equal(httpLegacy.status, 200, `${versionLabel}: ${JSON.stringify(httpLegacy.data)}`);
    assert.deepEqual(
      db
        .prepare("SELECT supplier_id FROM branch_suppliers WHERE branch_id = 'CN01' ORDER BY supplier_id")
        .all()
        .map((r) => r.supplier_id),
      expectedSupplierIds,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM branch_suppliers WHERE branch_id = 'CN001'").get().n,
      0,
    );
  }

  // Set sentinel + exec spy to guarantee 0 target DB mutation before withBulkRestore() on ALL rejected cases
  db.prepare("UPDATE tham_so SET gia_tri = 'R5_BRANCH_FK_SENTINEL' WHERE ma_tham_so = 'TenCuaHang'").run();
  const targetBefore = dbDigest(db);
  let mutatingExecs = 0;
  const origExec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql) => {
    if (/DROP TRIGGER|DELETE FROM/i.test(sql)) mutatingExecs++;
    return origExec(sql);
  });

  // 3. Orphan CN99 (and invalid null/empty/omitted) on branchSuppliers for BOTH v1 & v2,
  //    plus orphan CN99 on sibling SQLite branch-FK tables (registers, stockTransfers, b2bPurchaseTerms)
  const sqliteRejectCases = [
    {
      name: 'v2-branch-suppliers-orphan-cn99',
      mutate(snap) {
        snap.data.branchSuppliers[0].branch_id = 'CN99';
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
    {
      name: 'v1-branch-suppliers-orphan-cn99',
      mutate(snap) {
        snap.schemaVersion = 'retailflow-sqlite-v1';
        snap.data.branchSuppliers[0].branch_id = 'CN99';
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
    {
      name: 'v2-branch-suppliers-null-branch',
      mutate(snap) {
        snap.data.branchSuppliers[0].branch_id = null;
      },
      expectedCliCode: null,
    },
    {
      name: 'v1-branch-suppliers-missing-branch',
      mutate(snap) {
        snap.schemaVersion = 'retailflow-sqlite-v1';
        delete snap.data.branchSuppliers[0].branch_id;
      },
      expectedCliCode: null,
    },
    {
      name: 'v2-registers-orphan-cn99',
      mutate(snap) {
        snap.data.registers[0].branch_id = 'CN99';
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
    {
      name: 'v2-stock-transfers-source-orphan-cn99',
      mutate(snap) {
        snap.data.stockTransfers = [
          {
            id: 'STO-R5-1',
            source_branch_id: 'CN99',
            destination_branch_id: 'CN01',
            status: 'Draft',
            created_by: user0.id,
            dispatched_by: null,
            received_by: null,
            note: '',
            variance_reason: '',
            created_at: '2026-05-01T08:00:00.000Z',
            dispatched_at: null,
            received_at: null,
          },
        ];
        snap.counts.stockTransfers = 1;
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
    {
      name: 'v2-stock-transfers-dest-orphan-cn99',
      mutate(snap) {
        snap.data.stockTransfers = [
          {
            id: 'STO-R5-2',
            source_branch_id: 'CN01',
            destination_branch_id: 'CN99',
            status: 'Draft',
            created_by: user0.id,
            dispatched_by: null,
            received_by: null,
            note: '',
            variance_reason: '',
            created_at: '2026-05-01T08:00:00.000Z',
            dispatched_at: null,
            received_at: null,
          },
        ];
        snap.counts.stockTransfers = 1;
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
    {
      name: 'v2-b2b-purchase-terms-orphan-cn99',
      mutate(snap) {
        snap.data.purchases = [
          {
            id: 'PO-R5-1',
            supplier_id: sup0.id,
            created_by: user0.id,
            approved_by: null,
            total_amount: 1000,
            expected_delivery_date: '',
            note: '',
            status: 'Draft',
            created_at: '2026-05-01T08:00:00.000Z',
            confirmed_at: null,
            branch_id: 'CN01',
          },
        ];
        snap.counts.purchases = 1;
        snap.data.b2bPurchaseTerms = [
          {
            purchase_id: 'PO-R5-1',
            branch_id: 'CN99',
            partner_id: 'PARTNER-1',
            correlation_id: 'CORR-R5-1',
            revision: 1,
            verified_revision: null,
            payment_days: 30,
            min_shelf_life_pct: 70,
            price_tolerance_pct: 0,
            qty_tolerance_pct: 0,
          },
        ];
        snap.counts.b2bPurchaseTerms = 1;
      },
      expectedCliCode: 'ORPHAN_BRANCH_REFERENCE',
    },
  ];

  for (const tc of sqliteRejectCases) {
    const bad = structuredClone(baseline);
    tc.mutate(bad);

    const httpRes = await req('POST', '/api/system/restore', { token: adminToken, body: bad });
    assert.equal(httpRes.status, 400, `HTTP restore expected 400 for ${tc.name}, got ${httpRes.status}`);
    assert.equal(
      httpRes.data?.error?.code,
      'INVALID_BACKUP_INVARIANT',
      `${tc.name}: expected INVALID_BACKUP_INVARIANT before withBulkRestore, got ${httpRes.data?.error?.code}`,
    );
    assert.equal(mutatingExecs, 0, `Target DB must not begin mutation on ${tc.name}`);
    assert.deepEqual(dbDigest(db), targetBefore, `Target DB changed on ${tc.name}`);
    assert.equal(
      db.prepare("SELECT gia_tri FROM tham_so WHERE ma_tham_so = 'TenCuaHang'").get().gia_tri,
      'R5_BRANCH_FK_SENTINEL',
    );

    const cliRes = runCli(tc.name, bad);
    assert.equal(cliRes.default.exitCode, 1, `CLI default expected exit 1 for ${tc.name}`);
    assert.equal(cliRes.strict.exitCode, 1, `CLI strict expected exit 1 for ${tc.name}`);
    assert.equal(cliRes.default.report.status, 'INVALID', tc.name);
    if (tc.expectedCliCode) {
      assert.ok(
        cliRes.default.report.errors.some((e) => e.code === tc.expectedCliCode),
        `${tc.name}: expected CLI error code ${tc.expectedCliCode}, got ${JSON.stringify(cliRes.default.report.errors)}`,
      );
    }
  }

  // 4. PostgreSQL backup path (both offline CLI AND SystemService.restoreBackupSnapshot before DB transaction):
  //    Reject orphan CN99 on branchSuppliers, registers, stockTransfers, auditLogs, users, supervisorOverrides,
  //    while allowing nullable auditLogs.branch_id = null or omitted.
  let pgTxCalls = 0;
  const pgService = new SystemService(
    {
      engine: 'postgres',
      transaction() {
        pgTxCalls++;
        throw new Error('Unexpected PG transaction');
      },
    },
    {},
  );
  const pgAdmin = { role_code: 'ADMIN' };
  const pgBranches = [{ id: 'CN01', name: 'Chi nhánh chính' }];
  const pgProducts = [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }];

  const pgRejectCases = [
    {
      name: 'pg-branch-suppliers-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        branchSuppliers: [{ branch_id: 'CN99', supplier_id: 'NCC001' }],
      },
    },
    {
      name: 'pg-registers-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        registers: [{ id: 'POS-99', branch_id: 'CN99', code: 'POS-99', name: 'Orphan', active: 1 }],
      },
    },
    {
      name: 'pg-stock-transfers-source-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        stockTransfers: [
          { id: 'STO-PG-1', source_branch_id: 'CN99', destination_branch_id: 'CN01', status: 'Draft' },
        ],
      },
    },
    {
      name: 'pg-audit-logs-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        auditLogs: [{ id: 'AUD-PG-1', branch_id: 'CN99', action: 'LOGIN' }],
      },
    },
    {
      name: 'pg-users-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        users: [{ id: 'NV99', username: 'u99', branch_id: 'CN99' }],
      },
    },
    {
      name: 'pg-supervisor-overrides-orphan-cn99',
      overrides: {
        branches: pgBranches,
        products: pgProducts,
        supervisorOverrides: [{ token_hash: 'disabled:' + 'a'.repeat(64), branch_id: 'CN99' }],
      },
    },
  ];

  for (const tc of pgRejectCases) {
    const snap = makePgSnapshot(tc.overrides);
    assert.throws(
      () => pgService.restoreBackupSnapshot(pgAdmin, snap),
      { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' },
      `PG restore must reject ${tc.name} before opening a transaction`,
    );
    const cliRes = runCli(tc.name, snap);
    assert.equal(cliRes.default.exitCode, 1, `PG CLI default expected exit 1 for ${tc.name}`);
    assert.equal(cliRes.strict.exitCode, 1, `PG CLI strict expected exit 1 for ${tc.name}`);
    assert.equal(cliRes.default.report.status, 'INVALID', tc.name);
    assert.ok(
      cliRes.default.report.errors.some((e) => e.code === 'ORPHAN_BRANCH_REFERENCE'),
      `${tc.name}: expected ORPHAN_BRANCH_REFERENCE`,
    );
  }
  assert.equal(pgTxCalls, 0, 'PG restore must not open any transaction on orphan branch references');

  // Nullable auditLogs.branch_id = null and omitted auditLogs.branch_id remain VALID on PG CLI
  const pgNullableAudit = makePgSnapshot({
    branches: pgBranches,
    products: pgProducts,
    auditLogs: [
      { id: 'AUD-NULL', branch_id: null, action: 'SYSTEM_INIT' },
      { id: 'AUD-OMIT', action: 'SYSTEM_INIT' },
      { id: 'AUD-CN01', branch_id: 'CN01', action: 'LOGIN' },
    ],
  });
  const cliPgAuditOk = runCli('pg-audit-logs-nullable-ok', pgNullableAudit);
  assert.equal(cliPgAuditOk.default.exitCode, 0, JSON.stringify(cliPgAuditOk.default.report));
  assert.equal(cliPgAuditOk.strict.exitCode, 0, JSON.stringify(cliPgAuditOk.strict.report));
  assert.equal(cliPgAuditOk.default.report.status, 'VALID');

  // 5. Regression under DB_CLIENT=postgres in fresh subprocesses (uncached SQLite schema metadata / constraint probe):
  //    Both PG restoreBackupSnapshot() / validatePostgresBackupBranches() AND offline CLI must succeed without throwing
  //    "DB_CLIENT postgres is not supported. Use sqlite." and must preserve process.env.DB_CLIENT === 'postgres'.
  const pgValidFile = join(dir, 'pg-valid-under-db-client-pg.json');
  const pgOrphanFile = join(dir, 'pg-orphan-under-db-client-pg.json');
  const sqliteValidFile = join(dir, 'sqlite-valid-under-db-client-pg.json');
  const sqliteOrphanFile = join(dir, 'sqlite-orphan-under-db-client-pg.json');
  const sqliteOrphan = structuredClone(baseline);
  sqliteOrphan.data.branchSuppliers[0].branch_id = 'CN99';
  writeFileSync(pgValidFile, JSON.stringify(pgNullableAudit));
  writeFileSync(
    pgOrphanFile,
    JSON.stringify(
      makePgSnapshot({
        branches: pgBranches,
        products: pgProducts,
        branchSuppliers: [{ branch_id: 'CN99', supplier_id: 'NCC001' }],
      }),
    ),
  );
  writeFileSync(sqliteValidFile, JSON.stringify(baseline));
  writeFileSync(sqliteOrphanFile, JSON.stringify(sqliteOrphan));

  const pgEnv = { ...process.env, DB_CLIENT: 'postgres' };
  const probeScript = `
    const { readFileSync } = require('node:fs');
    const { SystemService, validatePostgresBackupBranches } = require('./src/server/bll/systemService');
    const validSnap = JSON.parse(readFileSync(process.argv[1], 'utf8'));
    const orphanSnap = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    validatePostgresBackupBranches(validSnap);
    let txCalls = 0;
    const svc = new SystemService({
      engine: 'postgres',
      transaction() { txCalls++; return Promise.resolve({ ok: true }); },
    }, {});
    let orphanCode = null;
    try {
      svc.restoreBackupSnapshot({ role_code: 'ADMIN' }, orphanSnap);
    } catch (err) {
      orphanCode = err.code || err.message;
    }
    const txBeforeValid = txCalls;
    svc.restoreBackupSnapshot({ role_code: 'ADMIN' }, validSnap);
    console.log(JSON.stringify({
      envAfter: process.env.DB_CLIENT,
      orphanCode,
      txBeforeValid,
      txAfterValid: txCalls,
    }));
  `;
  const probeOut = JSON.parse(
    execFileSync(process.execPath, ['-e', probeScript, pgValidFile, pgOrphanFile], {
      cwd: resolve(__dirname, '..'),
      env: pgEnv,
      encoding: 'utf8',
    }),
  );
  assert.equal(probeOut.envAfter, 'postgres');
  assert.equal(probeOut.orphanCode, 'INVALID_BACKUP_INVARIANT');
  assert.equal(probeOut.txBeforeValid, 0);
  assert.equal(probeOut.txAfterValid, 1);

  for (const [label, filePath, expectedExit, expectedStatus] of [
    ['pg-valid-cli-under-pg-env', pgValidFile, 0, 'VALID'],
    ['pg-orphan-cli-under-pg-env', pgOrphanFile, 1, 'INVALID'],
    ['sqlite-valid-cli-under-pg-env', sqliteValidFile, 0, 'VALID'],
    ['sqlite-orphan-cli-under-pg-env', sqliteOrphanFile, 1, 'INVALID'],
  ]) {
    let exitCode = 0;
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, [VERIFY_CLI, filePath, '--strict'], {
        env: pgEnv,
        encoding: 'utf8',
      });
    } catch (err) {
      exitCode = err.status;
      stdout = err.stdout;
    }
    assert.equal(exitCode, expectedExit, `${label}: expected exit ${expectedExit}, got ${exitCode}`);
    assert.equal(JSON.parse(stdout).status, expectedStatus, label);
  }
});

test('RF22-AUD-02-R6: PostgreSQL backup with empty branches: [] rejects orphan branch references across all 28/28 PG branch columns before any PG transaction/LOCK/TRUNCATE', async (t) => {
  const { readdirSync, readFileSync } = require('node:fs');
  const pgMigDir = resolve(__dirname, '..', 'migrations', 'pg', 'erp');
  const sqlFiles = readdirSync(pgMigDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const discoveredPgBranchCols = [];
  for (const file of sqlFiles) {
    const lines = readFileSync(join(pgMigDir, file), 'utf8').split(/\r?\n/);
    let curTable = null;
    for (const line of lines) {
      const mCreate = line.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i);
      if (mCreate) {
        curTable = mCreate[1];
        continue;
      }
      if (curTable && /^\s*\);/.test(line)) {
        curTable = null;
        continue;
      }
      if (
        curTable &&
        /branch/i.test(line) &&
        !/^\s*(PRIMARY KEY|UNIQUE|CHECK|CONSTRAINT|FOREIGN KEY)/i.test(line)
      ) {
        const colName = line.trim().split(/\s+/)[0];
        discoveredPgBranchCols.push(`${curTable}.${colName}`);
      }
      const mAlter = line.match(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i);
      if (mAlter && /branch/i.test(mAlter[2])) {
        discoveredPgBranchCols.push(`${mAlter[1]}.${mAlter[2]}`);
      }
    }
  }
  discoveredPgBranchCols.sort();
  assert.equal(discoveredPgBranchCols.length, 28, `Expected 28 PG branch columns, got ${discoveredPgBranchCols.length}`);

  const all28Specs = [
    { key: 'auditLogs', table: 'audit_logs', column: 'branch_id', row: (b) => ({ id: 'AUD-R6', branch_id: b, action: 'LOGIN' }) },
    { key: 'b2bInboxEvents', table: 'b2b_inbox_events', column: 'branch_id', row: (b) => ({ event_id: 'IN-R6', branch_id: b }) },
    { key: 'b2bOutboxEvents', table: 'b2b_outbox_events', column: 'branch_id', row: (b) => ({ event_id: 'OUT-R6', branch_id: b }) },
    { key: 'b2bPurchaseTerms', table: 'b2b_purchase_terms', column: 'branch_id', row: (b) => ({ purchase_id: 'PO-R6', branch_id: b }) },
    { key: 'batchWriteoffs', table: 'batch_writeoffs', column: 'branch_id', row: (b) => ({ id: 'HUY-R6', branch_id: b }) },
    { key: 'branchInventory', table: 'branch_inventory', column: 'branch_id', row: (b) => ({ branch_id: b, product_id: 'SP001', stock_qty: 0 }) },
    { key: 'branchSuppliers', table: 'branch_suppliers', column: 'branch_id', row: (b) => ({ branch_id: b, supplier_id: 'NCC001' }) },
    { key: 'cashierShifts', table: 'cashier_shifts', column: 'branch_id', row: (b) => ({ id: 'CA-R6', branch_id: b }) },
    { key: 'debitNotes', table: 'debit_notes', column: 'branch_id', row: (b) => ({ id: 'DN-R6', branch_id: b }) },
    { key: 'orders', table: 'orders', column: 'branch_id', row: (b) => ({ id: 'HD-R6', branch_id: b }) },
    { key: 'posExceptionLogs', table: 'pos_exception_logs', column: 'branch_id', row: (b) => ({ id: 'EX-R6', branch_id: b }) },
    { key: 'productBatches', table: 'product_batches', column: 'branch_id', row: (b) => ({ id: 'LOT-R6', product_id: 'SP001', branch_id: b, initial_qty: 1, qty_remaining: 1 }) },
    { key: 'purchaseAsns', table: 'purchase_asns', column: 'branch_id', row: (b) => ({ id: 'ASN-R6', branch_id: b }) },
    { key: 'purchaseReceipts', table: 'purchase_receipts', column: 'branch_id', row: (b) => ({ id: 'GRN-R6', branch_id: b }) },
    { key: 'purchases', table: 'purchases', column: 'branch_id', row: (b) => ({ id: 'PO-R6', branch_id: b }) },
    { key: 'registers', table: 'registers', column: 'branch_id', row: (b) => ({ id: 'POS-R6', branch_id: b }) },
    { key: 'returns', table: 'returns', column: 'branch_id', row: (b) => ({ id: 'TH-R6', branch_id: b }) },
    { key: 'stockAudits', table: 'stock_audits', column: 'branch_id', row: (b) => ({ id: 'KK-R6', branch_id: b }) },
    { key: 'stockMovements', table: 'stock_movements', column: 'branch_id', row: (b) => sampleMovement({ id: 'MOV-R6', product_id: 'SP001', branch_id: b, stock_before: 0, delta: 0, stock_after: 0 }) },
    { key: 'stockTransfers', table: 'stock_transfers', column: 'destination_branch_id', row: (b) => ({ id: 'STO-R6-D', source_branch_id: 'CN01', destination_branch_id: b }) },
    { key: 'stockTransfers', table: 'stock_transfers', column: 'source_branch_id', row: (b) => ({ id: 'STO-R6-S', source_branch_id: b, destination_branch_id: 'CN01' }) },
    { key: 'supplierCredits', table: 'supplier_credits', column: 'branch_id', row: (b) => ({ id: 'CR-R6', branch_id: b }) },
    { key: 'supplierInvoices', table: 'supplier_invoices', column: 'branch_id', row: (b) => ({ id: 'INV-R6', branch_id: b }) },
    { key: 'supplierPayables', table: 'supplier_payables', column: 'branch_id', row: (b) => ({ id: 'CNCC-R6', branch_id: b }) },
    { key: 'supplierReturns', table: 'supplier_returns', column: 'branch_id', row: (b) => ({ id: 'THNCC-R6', branch_id: b }) },
    { key: 'supervisorOverrides', table: 'supervisor_overrides', column: 'branch_id', row: (b) => ({ token_hash: 'disabled:' + 'a'.repeat(64), branch_id: b }) },
    { key: 'threeWayMatches', table: 'three_way_matches', column: 'branch_id', row: (b) => ({ id: 'M3W-R6', branch_id: b }) },
    { key: 'users', table: 'users', column: 'branch_id', row: (b) => ({ id: 'NV-R6', username: 'u_r6', branch_id: b }) },
  ];
  assert.deepEqual(
    all28Specs.map((s) => `${s.table}.${s.column}`).sort(),
    discoveredPgBranchCols,
    'Sweep fixture must cover all 28/28 PG branch columns from migrations/pg/erp/*.sql',
  );

  const dir = mkdtempSync(join(tmpdir(), 'rf-aud-02-r6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function runCli(name, payload) {
    const filePath = join(dir, `${name}.json`);
    writeFileSync(filePath, JSON.stringify(payload));
    const results = {};
    for (const mode of ['default', 'strict']) {
      const args = mode === 'strict' ? [VERIFY_CLI, filePath, '--strict'] : [VERIFY_CLI, filePath];
      let exitCode = 0;
      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, args, { encoding: 'utf8' });
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout;
      }
      results[mode] = { exitCode, report: JSON.parse(stdout) };
    }
    return results;
  }

  let pgTxCalls = 0;
  const pgService = new SystemService(
    {
      engine: 'postgres',
      transaction() {
        pgTxCalls++;
        throw new Error('Unexpected PG transaction');
      },
    },
    {},
  );
  const pgAdmin = { role_code: 'ADMIN' };

  let lockCalls = 0;
  let createCalls = 0;
  let truncateCalls = 0;
  const trackingTx = {
    async queryOne(sql) {
      if (sql.includes('current_database')) {
        return { db: 'retailflow_erp', schema: 'retailflow_erp_app' };
      }
      return null;
    },
    async queryMany() {
      return [];
    },
    async execute(sql) {
      if (/^\s*LOCK\s+TABLE\b/i.test(sql)) lockCalls++;
      if (/^\s*CREATE\s+TABLE\b/i.test(sql)) createCalls++;
      if (/^\s*TRUNCATE\s+TABLE\b/i.test(sql)) truncateCalls++;
      return { rowCount: 0 };
    },
  };

  // 1. Codex exact repro: PG snapshot with branches: [], valid counts & digest, valid supplier + branchSuppliers referencing 'CN99'
  const codexRepro = makePgSnapshot({
    branches: [],
    suppliers: [{ id: 'NCC001', code: 'NCC001', name: 'Test Supplier' }],
    branchSuppliers: [{ branch_id: 'CN99', supplier_id: 'NCC001' }],
  });
  const cliCodex = runCli('pg-empty-branches-codex-repro', codexRepro);
  assert.equal(cliCodex.default.exitCode, 1, `CLI default must exit 1, got ${JSON.stringify(cliCodex.default)}`);
  assert.equal(cliCodex.strict.exitCode, 1, `CLI --strict must exit 1, got ${JSON.stringify(cliCodex.strict)}`);
  assert.equal(cliCodex.default.report.status, 'INVALID');
  assert.ok(
    cliCodex.default.report.errors.some(
      (e) => e.code === 'ORPHAN_BRANCH_REFERENCE' && e.table === 'branch_suppliers' && e.branchId === 'CN99',
    ),
    `Expected ORPHAN_BRANCH_REFERENCE on branch_suppliers, got ${JSON.stringify(cliCodex.default.report.errors)}`,
  );
  assert.throws(() => validate(codexRepro), { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' });
  assert.throws(() => pgService.restoreBackupSnapshot(pgAdmin, codexRepro), {
    statusCode: 400,
    code: 'INVALID_BACKUP_INVARIANT',
  });
  await assert.rejects(() => pgRestore(trackingTx, codexRepro, async () => ({ id: 'ADMIN' })), {
    statusCode: 400,
    code: 'INVALID_BACKUP_INVARIANT',
  });
  assert.equal(pgTxCalls, 0, 'SystemService.restoreBackupSnapshot must reject before opening PG transaction');
  assert.equal(lockCalls, 0, 'pgBackup.restore must not LOCK TABLE on orphan branch');
  assert.equal(createCalls, 0, 'pgBackup.restore must not CREATE TABLE on orphan branch');
  assert.equal(truncateCalls, 0, 'pgBackup.restore must not TRUNCATE TABLE on orphan branch');

  // 2. Sweep ALL 28/28 PG branch columns with branches: [] referencing 'CN99' (and 'CN01' which is NOT auto-created on PG)
  for (const spec of all28Specs) {
    for (const badBranch of ['CN99', 'CN01']) {
      const snap = makePgSnapshot({
        branches: [],
        products: [{ id: 'SP001', sku: 'SP001', stock_qty: 0 }],
        suppliers: [{ id: 'NCC001', code: 'NCC001', name: 'Test Supplier' }],
        [spec.key]: [spec.row(badBranch)],
      });
      const label = `${spec.table}.${spec.column}=${badBranch}`;

      const report = reconcileBackupLedger(snap);
      assert.equal(report.ok, false, `${label}: reconcileBackupLedger must fail`);
      assert.equal(report.status, 'INVALID', `${label}: expected INVALID, got ${report.status}`);
      assert.ok(
        report.errors.some(
          (e) => e.code === 'ORPHAN_BRANCH_REFERENCE' && e.table === spec.table && e.branchId === badBranch,
        ),
        `${label}: expected ORPHAN_BRANCH_REFERENCE on ${spec.table}, got ${JSON.stringify(report.errors)}`,
      );

      assert.throws(() => validate(snap), { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' }, `${label}: validate()`);
      assert.throws(
        () => pgService.restoreBackupSnapshot(pgAdmin, snap),
        { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' },
        `${label}: SystemService.restoreBackupSnapshot()`,
      );
      await assert.rejects(
        () => pgRestore(trackingTx, snap, async () => ({ id: 'ADMIN' })),
        { statusCode: 400, code: 'INVALID_BACKUP_INVARIANT' },
        `${label}: direct pgBackup.restore()`,
      );
    }
  }
  assert.equal(pgTxCalls, 0, 'Zero PG transactions opened across all 28x2 sweep cases');
  assert.equal(lockCalls, 0, 'Zero LOCK TABLE across all 28x2 sweep cases');
  assert.equal(createCalls, 0, 'Zero CREATE TABLE across all 28x2 sweep cases');
  assert.equal(truncateCalls, 0, 'Zero TRUNCATE TABLE across all 28x2 sweep cases');

  // 3. Omitted NOT NULL branch column on PG when branches: [] must also reject
  const omittedOrderBranch = makePgSnapshot({
    branches: [],
    orders: [{ id: 'HD-NO-BR' }],
  });
  assert.equal(reconcileBackupLedger(omittedOrderBranch).status, 'INVALID');
  assert.throws(() => pgService.restoreBackupSnapshot(pgAdmin, omittedOrderBranch), {
    statusCode: 400,
    code: 'INVALID_BACKUP_INVARIANT',
  });
  assert.equal(pgTxCalls, 0);

  // 4. Positive case: PG snapshot with branches: [] and ALL 28 branch-referencing tables empty
  //    (or only nullable audit_logs.branch_id = null / omitted) remains VALID (CLI 0/0, validate passes)
  for (const [name, overrides] of [
    ['pg-empty-branches-all-empty', { branches: [], suppliers: [{ id: 'NCC001', code: 'NCC001', name: 'S' }] }],
    [
      'pg-empty-branches-null-audit',
      {
        branches: [],
        auditLogs: [
          { id: 'AUD-NULL-R6', branch_id: null, action: 'SYSTEM_INIT' },
          { id: 'AUD-OMIT-R6', action: 'SYSTEM_INIT' },
        ],
      },
    ],
  ]) {
    const okSnap = makePgSnapshot(overrides);
    validate(okSnap);
    const cliOk = runCli(name, okSnap);
    assert.equal(cliOk.default.exitCode, 0, `${name}: expected exit 0, got ${JSON.stringify(cliOk.default)}`);
    assert.equal(cliOk.strict.exitCode, 0, `${name}: expected --strict exit 0, got ${JSON.stringify(cliOk.strict)}`);
    assert.equal(cliOk.default.report.status, 'VALID', name);
  }

  // 5. SQLite legacy empty branches: [] still auto-ensures 'CN01' (HTTP 200 & CLI VALID 0/0), while rejecting 'CN99'
  const { req, adminToken } = await startSqliteServer(t);
  const exp = await req('GET', '/api/system/backup', { token: adminToken });
  assert.equal(exp.status, 200);
  const sqliteEmptyBranches = structuredClone(exp.data);
  sqliteEmptyBranches.data.branches = [];
  sqliteEmptyBranches.counts.branches = 0;

  const cliSqliteEmpty = runCli('sqlite-empty-branches-cn01-valid', sqliteEmptyBranches);
  assert.equal(cliSqliteEmpty.default.exitCode, 0, JSON.stringify(cliSqliteEmpty.default.report));
  assert.equal(cliSqliteEmpty.strict.exitCode, 0, JSON.stringify(cliSqliteEmpty.strict.report));
  assert.equal(cliSqliteEmpty.default.report.status, 'VALID');
  const httpSqliteEmpty = await req('POST', '/api/system/restore', {
    token: adminToken,
    body: sqliteEmptyBranches,
  });
  assert.equal(httpSqliteEmpty.status, 200, JSON.stringify(httpSqliteEmpty.data));

  const sqliteEmptyBranchesOrphan = structuredClone(sqliteEmptyBranches);
  sqliteEmptyBranchesOrphan.data.branchSuppliers[0].branch_id = 'CN99';
  const cliSqliteOrphan = runCli('sqlite-empty-branches-cn99-invalid', sqliteEmptyBranchesOrphan);
  assert.equal(cliSqliteOrphan.default.exitCode, 1);
  assert.equal(cliSqliteOrphan.strict.exitCode, 1);
  assert.equal(cliSqliteOrphan.default.report.status, 'INVALID');
  assert.equal(
    (await req('POST', '/api/system/restore', { token: adminToken, body: sqliteEmptyBranchesOrphan })).status,
    400,
  );
});
