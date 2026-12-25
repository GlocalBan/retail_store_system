'use strict';
const {
  backfillOrderPayments,
  backfillProductTaxRates,
  backfillProductUnits,
  normalizeBranchCatalog,
  openDatabase,
  withTransaction,
} = require('../dal/database.js');
const { BRANCH_TABLES, REGISTER_TABLES, withBranchScope } = require('../dal/branchScope.js');
const { withBulkRestore } = require('../dal/dbAdapter.js');
const { B2B_BACKUP_TABLES, hasInvalidB2bOwnership } = require('../b2b/erpSchema.js');
const { NghiepVuException, NotFoundException, assertRule } = require('./errors.js');

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function vietnamDay(timestamp) {
  return new Date(timestamp + 7 * 3600000).toISOString().slice(0, 10);
}

function isValidCalendarYmd(str) {
  if (!DATE_REGEX.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function auditPaginationInteger(value, field, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  assertRule(/^[+-]?\d+$/.test(raw) && Number.isSafeInteger(parsed),
    `Tham số ${field} phải là số nguyên trong phạm vi hỗ trợ.`, 400, 'INVALID_AUDIT_PAGINATION');
  return parsed || fallback;
}

const SUPPORTED_BACKUP_VERSIONS = new Set(['retailflow-sqlite-v1', 'retailflow-sqlite-v2']);
const REQUIRED_BACKUP_KEYS = ['thamSo', 'categories', 'units', 'products'];

function isLegacySqliteV1Backup(snapshot) {
  return Boolean(
    snapshot &&
      typeof snapshot === 'object' &&
      !Array.isArray(snapshot) &&
      String(snapshot.schemaVersion || '') === 'retailflow-sqlite-v1' &&
      snapshot.formatVersion === undefined,
  );
}

// Mirrors normalizeBranchCatalog() in src/server/dal/database.js:
// SQLite restore migrates legacy 'CN001' -> 'CN01' in branches and branch_suppliers,
// deletes 'CN001' from branches, and always ensures default branch 'CN01' exists.
// Operational tables (branch_inventory, product_batches, stock_movements, etc.) are
// not rewritten from 'CN001' during restore and must reference the normalized catalog.
function normalizeLegacyBackupBranchId(branchId, { table = 'branches' } = {}) {
  if (branchId === 'CN001' && (table === 'branches' || table === 'branch_suppliers')) {
    return 'CN01';
  }
  return branchId;
}

function getSqliteNormalizedBranchIds(data) {
  const normalized = new Set(['CN01']);
  if (Array.isArray(data?.branches)) {
    for (const row of data.branches) {
      if (row && typeof row === 'object' && typeof row.id === 'string' && row.id.trim().length > 0) {
        normalized.add(normalizeLegacyBackupBranchId(row.id, { table: 'branches' }));
      }
    }
  }
  return normalized;
}

// Complete allowlist of operational tables (excludes auth/RBAC & append-only audit_logs).
// Ordered in parent-first dependency order; deletions run in reverse order.
const BACKUP_TABLES = [
  { key: 'thamSo', table: 'tham_so', orderBy: 'ma_tham_so' },
  { key: 'categories', table: 'categories', orderBy: 'code' },
  { key: 'units', table: 'units', orderBy: 'code' },
  { key: 'branches', table: 'branches', orderBy: 'id' },
  { key: 'registers', table: 'registers', orderBy: 'id' },
  { key: 'suppliers', table: 'suppliers', orderBy: 'id' },
  { key: 'branchSuppliers', table: 'branch_suppliers', orderBy: 'branch_id, supplier_id' },
  { key: 'customers', table: 'customers', orderBy: 'id' },
  { key: 'products', table: 'products', orderBy: 'id' },
  { key: 'branchInventory', table: 'branch_inventory', orderBy: 'branch_id, product_id' },
  { key: 'productUnits', table: 'product_units', orderBy: 'id' },
  { key: 'productBatches', table: 'product_batches', orderBy: 'id' },
  { key: 'stockTransfers', table: 'stock_transfers', orderBy: 'id' },
  { key: 'stockTransferItems', table: 'stock_transfer_items', orderBy: 'id' },
  { key: 'stockTransferBatches', table: 'stock_transfer_batches', orderBy: 'id' },
  { key: 'batchWriteoffs', table: 'batch_writeoffs', orderBy: 'id' },
  { key: 'batchWriteoffItems', table: 'batch_writeoff_items', orderBy: 'id' },
  { key: 'promotions', table: 'promotions', orderBy: 'id' },
  { key: 'promotionProducts', table: 'promotion_products', orderBy: 'promotion_id, product_id' },
  { key: 'vouchers', table: 'vouchers', orderBy: 'id' },
  { key: 'cashierShifts', table: 'cashier_shifts', orderBy: 'id' },
  { key: 'shiftCashMovements', table: 'shift_cash_movements', orderBy: 'id' },
  { key: 'purchases', table: 'purchases', orderBy: 'created_at DESC' },
  { key: 'purchaseItems', table: 'purchase_items', orderBy: 'id' },
  { key: 'purchaseNegotiations', table: 'purchase_negotiations', orderBy: 'id' },
  { key: 'purchaseReceipts', table: 'purchase_receipts', orderBy: 'id' },
  { key: 'purchaseReceiptItems', table: 'purchase_receipt_items', orderBy: 'id' },
  { key: 'supplierPayables', table: 'supplier_payables', orderBy: 'id' },
  { key: 'supplierCredits', table: 'supplier_credits', orderBy: 'id' },
  { key: 'supplierPayments', table: 'supplier_payments', orderBy: 'id' },
  { key: 'supplierReturns', table: 'supplier_returns', orderBy: 'id' },
  { key: 'supplierReturnItems', table: 'supplier_return_items', orderBy: 'id' },
  ...B2B_BACKUP_TABLES,
  { key: 'orders', table: 'orders', orderBy: 'created_at DESC' },
  { key: 'orderPayments', table: 'order_payments', orderBy: 'id' },
  { key: 'shiftOfflineAdjustments', table: 'shift_offline_adjustments', orderBy: 'order_id' },
  { key: 'orderItems', table: 'order_items', orderBy: 'id' },
  { key: 'orderItemBatches', table: 'order_item_batches', orderBy: 'id' },
  { key: 'voucherRedemptions', table: 'voucher_redemptions', orderBy: 'id' },
  { key: 'returns', table: 'returns', orderBy: 'created_at DESC' },
  { key: 'returnItems', table: 'return_items', orderBy: 'id' },
  { key: 'posExceptionLogs', table: 'pos_exception_logs', orderBy: 'id' },
  { key: 'customerPointTransactions', table: 'customer_point_transactions', orderBy: 'created_at DESC, id DESC' },
  { key: 'stockAudits', table: 'stock_audits', orderBy: 'created_at DESC' },
  { key: 'stockAuditItems', table: 'stock_audit_items', orderBy: 'id' },
  { key: 'stockAuditRounds', table: 'stock_audit_rounds', orderBy: 'id' },
  { key: 'stockMovements', table: 'stock_movements', orderBy: 'created_at DESC' },
];

const BACKUP_KEY_SET = new Set(BACKUP_TABLES.map((t) => t.key));

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function normalizeSqliteExportValue(v) {
  if (typeof v === 'bigint') {
    if (v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT) return Number(v);
    return v.toString();
  }
  return v;
}

function normalizeSqliteExportRow(row) {
  const out = {};
  for (const key of Object.keys(row)) {
    out[key] = normalizeSqliteExportValue(row[key]);
  }
  return out;
}

function normalizeSqliteRestoreIntValue(val, table, col, rowIndex) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'bigint') {
    assertRule(
      val >= INT64_MIN && val <= INT64_MAX,
      `Giá trị cột "${col}" dòng #${rowIndex + 1} bảng "${table}" vượt phạm vi số nguyên 64-bit có dấu.`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
    return val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT ? Number(val) : val;
  }
  if (typeof val === 'number') {
    assertRule(
      Number.isSafeInteger(val),
      `Giá trị cột "${col}" dòng #${rowIndex + 1} bảng "${table}" phải là số nguyên trong phạm vi an toàn của JSON.`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
    return val;
  }
  if (typeof val === 'string') {
    assertRule(
      /^[+-]?\d+$/.test(val),
      `Giá trị cột "${col}" dòng #${rowIndex + 1} bảng "${table}" phải là chuỗi số nguyên 64-bit chuẩn.`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
    const big = BigInt(val);
    assertRule(
      big >= INT64_MIN && big <= INT64_MAX,
      `Giá trị cột "${col}" dòng #${rowIndex + 1} bảng "${table}" vượt phạm vi số nguyên 64-bit có dấu.`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
    return big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT ? Number(big) : big;
  }
  throw new NghiepVuException(
    `Giá trị cột "${col}" dòng #${rowIndex + 1} bảng "${table}" không phải số nguyên 64-bit hợp lệ.`,
    400,
    'INVALID_BACKUP_INVARIANT',
  );
}

const PG_EXTRA_BRANCH_TABLES = [
  { key: 'users', table: 'users', columns: [{ column: 'branch_id', notnull: true, dflt_value: "'CN01'" }] },
  { key: 'auditLogs', table: 'audit_logs', columns: [{ column: 'branch_id', notnull: false, dflt_value: null }] },
  {
    key: 'supervisorOverrides',
    table: 'supervisor_overrides',
    columns: [{ column: 'branch_id', notnull: true, dflt_value: "'CN01'" }],
  },
];

let cachedSqliteBackupSchemaMeta = null;

function buildSqliteBackupSchemaMetadata(db) {
  const meta = new Map();
  for (const def of BACKUP_TABLES) {
    const colInfo = db
      .prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid')
      .all(def.table);
    const fkInfo = db
      .prepare('SELECT "table", "from", "to" FROM pragma_foreign_key_list(?)')
      .all(def.table);
    const colByName = new Map();
    const colSet = new Set();
    const intColSet = new Set();
    const notNullColSet = new Set();
    const requiredColSet = new Set();
    for (const c of colInfo) {
      colByName.set(c.name, c);
      colSet.add(c.name);
      if (/INT/i.test(String(c.type || ''))) {
        intColSet.add(c.name);
      }
      if (Number(c.notnull) === 1) {
        notNullColSet.add(c.name);
        const isAutoRowidPk = Number(c.pk) === 1 && /^INTEGER$/i.test(String(c.type || '').trim());
        if (c.dflt_value === null && !isAutoRowidPk) {
          requiredColSet.add(c.name);
        }
      }
    }
    const branchFkColumns = [];
    const seenBranchCols = new Set();
    for (const fk of fkInfo) {
      if (fk.table === 'branches' && fk.to === 'id' && !seenBranchCols.has(fk.from)) {
        seenBranchCols.add(fk.from);
        const colMeta = colByName.get(fk.from);
        branchFkColumns.push({
          column: fk.from,
          notnull: Number(colMeta?.notnull) === 1,
          dflt_value: colMeta?.dflt_value ?? null,
        });
      }
    }
    const branchRefColumns = [...branchFkColumns];
    if (colByName.has('branch_id') && !seenBranchCols.has('branch_id')) {
      const branchCol = colByName.get('branch_id');
      branchRefColumns.push({
        column: 'branch_id',
        notnull: Number(branchCol.notnull) === 1,
        dflt_value: branchCol.dflt_value ?? null,
      });
    }
    meta.set(def.key, {
      table: def.table,
      colSet,
      intColSet,
      notNullColSet,
      requiredColSet,
      branchFkColumns,
      branchRefColumns,
    });
  }
  return meta;
}

function openInMemorySqliteSchemaDb() {
  const hadDbClient = Object.hasOwn(process.env, 'DB_CLIENT');
  const prevDbClient = process.env.DB_CLIENT;
  process.env.DB_CLIENT = 'sqlite';
  try {
    return openDatabase(':memory:');
  } finally {
    if (hadDbClient) {
      process.env.DB_CLIENT = prevDbClient;
    } else {
      delete process.env.DB_CLIENT;
    }
  }
}

function getSqliteBackupSchemaMetadata(db) {
  if (db) return buildSqliteBackupSchemaMetadata(db);
  if (!cachedSqliteBackupSchemaMeta) {
    const memDb = openInMemorySqliteSchemaDb();
    try {
      cachedSqliteBackupSchemaMeta = buildSqliteBackupSchemaMetadata(memDb);
    } finally {
      memDb.close();
    }
  }
  return cachedSqliteBackupSchemaMeta;
}

function validateSqliteBackupColumns(data, { db = null, onError = null } = {}) {
  const schemaMeta = getSqliteBackupSchemaMetadata(db);
  const reportOrThrow = (errInfo) => {
    if (typeof onError === 'function') {
      onError(errInfo);
      return;
    }
    throw new NghiepVuException(errInfo.message, 400, errInfo.code);
  };

  for (const def of BACKUP_TABLES) {
    const tableMeta = schemaMeta.get(def.key);
    const rows = data[def.key];
    if (!rows || !tableMeta) continue;
    const { colSet, intColSet, notNullColSet, requiredColSet } = tableMeta;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowKeys = Object.keys(row);
      for (const col of rowKeys) {
        if (!colSet.has(col)) {
          reportOrThrow({
            code: 'INVALID_BACKUP_COLUMN',
            table: def.table,
            key: def.key,
            rowIndex: i + 1,
            column: col,
            message: `Cột "${col}" không tồn tại trong bảng "${def.table}".`,
          });
          continue;
        }
        const val = row[col];
        if ((val === null || val === undefined) && notNullColSet.has(col)) {
          reportOrThrow({
            code: 'INVALID_BACKUP_INVARIANT',
            table: def.table,
            key: def.key,
            rowIndex: i + 1,
            column: col,
            message: `Cột "${col}" dòng #${i + 1} bảng "${def.table}" không được để trống (NULL).`,
          });
          continue;
        }
        if (intColSet.has(col)) {
          try {
            normalizeSqliteRestoreIntValue(val, def.table, col, i);
          } catch (err) {
            reportOrThrow({
              code: err?.code || 'INVALID_BACKUP_INVARIANT',
              table: def.table,
              key: def.key,
              rowIndex: i + 1,
              column: col,
              message: err?.message || `Giá trị cột "${col}" dòng #${i + 1} bảng "${def.table}" không hợp lệ.`,
            });
          }
        }
      }
      for (const reqCol of requiredColSet) {
        if (!Object.hasOwn(row, reqCol)) {
          reportOrThrow({
            code: 'INVALID_BACKUP_INVARIANT',
            table: def.table,
            key: def.key,
            rowIndex: i + 1,
            column: reqCol,
            message: `Thiếu cột bắt buộc "${reqCol}" dòng #${i + 1} bảng "${def.table}".`,
          });
        }
      }
    }
  }

  return schemaMeta;
}

function validateSqliteBackupBranches(snapshot, { db = null, schemaMeta = null, onError = null } = {}) {
  const data = snapshot?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const resolvedMeta = schemaMeta || getSqliteBackupSchemaMetadata(db);
  const isLegacyV1 = isLegacySqliteV1Backup(snapshot);
  const knownBranchIds = getSqliteNormalizedBranchIds(data);
  const reportOrThrow = (errInfo) => {
    if (typeof onError === 'function') {
      onError(errInfo);
      return;
    }
    throw new NghiepVuException(errInfo.message, 400, 'INVALID_BACKUP_INVARIANT');
  };

  for (const def of BACKUP_TABLES) {
    const tableMeta = resolvedMeta.get(def.key);
    const branchCols = tableMeta?.branchRefColumns;
    if (!branchCols || branchCols.length === 0) continue;
    const rows = data[def.key];
    if (!Array.isArray(rows) || rows.length === 0) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

      for (const colSpec of branchCols) {
        const { column, notnull, dflt_value: defaultValue } = colSpec;
        const hasProp = Object.hasOwn(row, column);
        if (hasProp) {
          const rawBranchId = row[column];
          if (rawBranchId === null || rawBranchId === undefined) {
            if (!notnull) continue;
            reportOrThrow({
              code: 'INVALID_BRANCH_ID',
              table: def.table,
              key: def.key,
              rowIndex: i + 1,
              column,
              message: `Bảng "${def.table}" dòng #${i + 1} có mã chi nhánh (${column}) không hợp lệ.`,
            });
            continue;
          }
          if (typeof rawBranchId !== 'string' || !rawBranchId.trim()) {
            reportOrThrow({
              code: 'INVALID_BRANCH_ID',
              table: def.table,
              key: def.key,
              rowIndex: i + 1,
              column,
              message: `Bảng "${def.table}" dòng #${i + 1} có mã chi nhánh (${column}) không hợp lệ.`,
            });
            continue;
          }
          const normalizedBranchId = normalizeLegacyBackupBranchId(rawBranchId, { table: def.table });
          if (!knownBranchIds.has(normalizedBranchId)) {
            reportOrThrow({
              code: 'ORPHAN_BRANCH_REFERENCE',
              table: def.table,
              key: def.key,
              rowIndex: i + 1,
              column,
              branchId: rawBranchId,
              message: `Bảng "${def.table}" dòng #${i + 1} tham chiếu mã chi nhánh (${column}) "${rawBranchId}" không tồn tại trong bảng "branches".`,
            });
          }
        } else {
          if (!notnull) continue;
          const canOmitInLegacyV1 = isLegacyV1 && defaultValue !== null;
          if (!canOmitInLegacyV1) {
            reportOrThrow({
              code: 'INVALID_BRANCH_ID',
              table: def.table,
              key: def.key,
              rowIndex: i + 1,
              column,
              message: `Bảng "${def.table}" dòng #${i + 1} thiếu mã chi nhánh (${column}).`,
            });
          }
        }
      }
    }
  }
}

function validatePostgresBackupBranches(snapshot, { schemaMeta = null, onError = null } = {}) {
  const data = snapshot?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const resolvedMeta = schemaMeta || getSqliteBackupSchemaMetadata();
  const knownBranchIds = new Set();
  if (Array.isArray(data.branches)) {
    for (const row of data.branches) {
      if (row && typeof row === 'object' && typeof row.id === 'string' && row.id.trim().length > 0) {
        knownBranchIds.add(row.id);
      }
    }
  }
  const reportOrThrow = (errInfo) => {
    if (typeof onError === 'function') {
      onError(errInfo);
      return;
    }
    throw new NghiepVuException(errInfo.message, 400, 'INVALID_BACKUP_INVARIANT');
  };

  const tableSpecs = [];
  for (const def of BACKUP_TABLES) {
    const tableMeta = resolvedMeta.get(def.key);
    if (tableMeta?.branchRefColumns?.length) {
      tableSpecs.push({ key: def.key, table: def.table, columns: tableMeta.branchRefColumns });
    }
  }
  for (const extra of PG_EXTRA_BRANCH_TABLES) {
    tableSpecs.push(extra);
  }

  for (const spec of tableSpecs) {
    const rows = data[spec.key];
    if (!Array.isArray(rows) || rows.length === 0) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

      for (const colSpec of spec.columns) {
        const { column, notnull } = colSpec;
        const hasProp = Object.hasOwn(row, column);
        if (hasProp) {
          const rawBranchId = row[column];
          if (rawBranchId === null || rawBranchId === undefined) {
            if (!notnull) continue;
            reportOrThrow({
              code: 'INVALID_BRANCH_ID',
              table: spec.table,
              key: spec.key,
              rowIndex: i + 1,
              column,
              message: `Bảng "${spec.table}" dòng #${i + 1} có mã chi nhánh (${column}) không hợp lệ.`,
            });
            continue;
          }
          if (typeof rawBranchId !== 'string' || !rawBranchId.trim()) {
            reportOrThrow({
              code: 'INVALID_BRANCH_ID',
              table: spec.table,
              key: spec.key,
              rowIndex: i + 1,
              column,
              message: `Bảng "${spec.table}" dòng #${i + 1} có mã chi nhánh (${column}) không hợp lệ.`,
            });
            continue;
          }
          if (!knownBranchIds.has(rawBranchId)) {
            reportOrThrow({
              code: 'ORPHAN_BRANCH_REFERENCE',
              table: spec.table,
              key: spec.key,
              rowIndex: i + 1,
              column,
              branchId: rawBranchId,
              message: `Bảng "${spec.table}" dòng #${i + 1} tham chiếu mã chi nhánh (${column}) "${rawBranchId}" không tồn tại trong bảng "branches".`,
            });
          }
        } else {
          if (!notnull) continue;
          reportOrThrow({
            code: 'INVALID_BRANCH_ID',
            table: spec.table,
            key: spec.key,
            rowIndex: i + 1,
            column,
            message: `Bảng "${spec.table}" dòng #${i + 1} thiếu mã chi nhánh (${column}).`,
          });
        }
      }
    }
  }
}

let cachedSqliteConstraintProbeDb = null;

function getSqliteConstraintProbeDb() {
  if (!cachedSqliteConstraintProbeDb) {
    const memDb = openInMemorySqliteSchemaDb();
    memDb.exec('PRAGMA foreign_keys = OFF');
    memDb.exec('DROP TRIGGER IF EXISTS trg_stock_movements_no_update');
    memDb.exec('DROP TRIGGER IF EXISTS trg_stock_movements_no_delete');
    memDb.exec('DROP TRIGGER IF EXISTS trg_customer_point_transactions_no_update');
    memDb.exec('DROP TRIGGER IF EXISTS trg_customer_point_transactions_no_delete');
    for (let i = BACKUP_TABLES.length - 1; i >= 0; i--) {
      memDb.prepare(`DELETE FROM "${BACKUP_TABLES[i].table}"`).run();
    }
    cachedSqliteConstraintProbeDb = memDb;
  }
  return cachedSqliteConstraintProbeDb;
}

function validateSqliteBackupConstraints(data, { schemaMeta = null, onError = null } = {}) {
  const resolvedMeta = schemaMeta || getSqliteBackupSchemaMetadata();
  const probeDb = getSqliteConstraintProbeDb();
  const reportOrThrow = (errInfo) => {
    if (typeof onError === 'function') {
      onError(errInfo);
      return;
    }
    throw new NghiepVuException(errInfo.message, 400, 'INVALID_BACKUP_INVARIANT');
  };

  probeDb.exec('PRAGMA foreign_keys = OFF');
  probeDb.exec('BEGIN');
  try {
    for (const def of BACKUP_TABLES) {
      const rows = data[def.key];
      const tableMeta = resolvedMeta.get(def.key);
      if (!Array.isArray(rows) || rows.length === 0 || !tableMeta) continue;

      const { colSet, intColSet, notNullColSet, requiredColSet } = tableMeta;
      const stmtCache = new Map();

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const cols = Object.keys(row);
        if (cols.length === 0) continue;

        let rowStructurallyInsertable = true;
        for (const reqCol of requiredColSet) {
          if (!Object.hasOwn(row, reqCol)) {
            rowStructurallyInsertable = false;
            break;
          }
        }
        if (!rowStructurallyInsertable) continue;

        const vals = [];
        for (const c of cols) {
          if (!colSet.has(c)) {
            rowStructurallyInsertable = false;
            break;
          }
          const v = row[c];
          if ((v === undefined || v === null) && notNullColSet.has(c)) {
            rowStructurallyInsertable = false;
            break;
          }
          if (v === undefined || v === null) {
            vals.push(null);
          } else if (intColSet.has(c)) {
            try {
              vals.push(normalizeSqliteRestoreIntValue(v, def.table, c, i));
            } catch {
              rowStructurallyInsertable = false;
              break;
            }
          } else {
            vals.push(v);
          }
        }
        if (!rowStructurallyInsertable) continue;

        const sig = cols.join(',');
        let stmt = stmtCache.get(sig);
        if (!stmt) {
          const colSql = cols.map((c) => `"${c}"`).join(', ');
          const phSql = cols.map(() => '?').join(', ');
          stmt = probeDb.prepare(`INSERT INTO "${def.table}" (${colSql}) VALUES (${phSql})`);
          stmtCache.set(sig, stmt);
        }
        try {
          stmt.run(...vals);
        } catch (err) {
          const rawMsg = String(err?.message || 'vi phạm ràng buộc CSDL');
          const isCheck = /CHECK constraint failed/i.test(rawMsg);
          const isUnique = /UNIQUE constraint failed|PRIMARY KEY/i.test(rawMsg);
          const code = isCheck
            ? 'CHECK_CONSTRAINT_FAILED'
            : isUnique
              ? 'UNIQUE_CONSTRAINT_FAILED'
              : 'INVALID_BACKUP_INVARIANT';
          reportOrThrow({
            code,
            table: def.table,
            key: def.key,
            rowIndex: i + 1,
            sqliteMessage: rawMsg,
            message: `Bảng "${def.table}" dòng #${i + 1} vi phạm ràng buộc SQLite (${rawMsg}).`,
          });
        }
      }
    }
  } finally {
    try {
      probeDb.exec('ROLLBACK');
    } catch {
      // Ignore if already rolled back.
    }
  }
}

function validateSqliteBackupStructure(snapshot) {
  assertRule(
    Boolean(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)),
    'Tệp sao lưu không đúng định dạng JSON đối tượng.',
    400,
    'INVALID_BACKUP_SCHEMA',
  );
  assertRule(
    SUPPORTED_BACKUP_VERSIONS.has(String(snapshot.schemaVersion || '')),
    `Phiên bản sao lưu "${snapshot.schemaVersion || ''}" không được hỗ trợ.`,
    400,
    'INVALID_BACKUP_VERSION',
  );
  const data = snapshot.data;
  assertRule(
    Boolean(data && typeof data === 'object' && !Array.isArray(data)),
    'Thiếu mục dữ liệu (data) trong tệp sao lưu.',
    400,
    'INVALID_BACKUP_SCHEMA',
  );

  for (const key of Object.keys(data)) {
    assertRule(
      BACKUP_KEY_SET.has(key),
      `Bản sao lưu chứa bảng không hợp lệ hoặc không được phép phục hồi: "${key}".`,
      400,
      'INVALID_BACKUP_TABLE',
    );
    assertRule(
      Array.isArray(data[key]),
      `Dữ liệu bảng "${key}" trong bản sao lưu phải là một danh sách (Array).`,
      400,
      'INVALID_BACKUP_SCHEMA',
    );
  }

  for (const reqKey of REQUIRED_BACKUP_KEYS) {
    assertRule(
      Array.isArray(data[reqKey]) && data[reqKey].length > 0,
      `Bản sao lưu thiếu dữ liệu cốt lõi bắt buộc ("${reqKey}").`,
      400,
      'INVALID_BACKUP_SCHEMA',
    );
  }

  for (const key of Object.keys(data)) {
    const rows = data[key];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      assertRule(
        Boolean(row && typeof row === 'object' && !Array.isArray(row)),
        `Dòng #${i + 1} của bảng "${key}" không hợp lệ.`,
        400,
        'INVALID_BACKUP_ROW',
      );
      assertRule(
        Object.keys(row).length > 0,
        `Dòng #${i + 1} của bảng "${key}" bị rỗng.`,
        400,
        'INVALID_BACKUP_ROW',
      );
    }
  }
}

const RECREATE_STOCK_MOVEMENT_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_stock_movements_no_update
BEFORE UPDATE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'stock_movements (LichSuTonKho) là bảng bất biến (append-only), cấm UPDATE.');
END;

CREATE TRIGGER IF NOT EXISTS trg_stock_movements_no_delete
BEFORE DELETE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'stock_movements (LichSuTonKho) là bảng bất biến (append-only), cấm DELETE.');
END;

CREATE TRIGGER IF NOT EXISTS trg_customer_point_transactions_no_update
BEFORE UPDATE ON customer_point_transactions
BEGIN
  SELECT RAISE(ABORT, 'customer_point_transactions là sổ cái bất biến (append-only), cấm UPDATE.');
END;

CREATE TRIGGER IF NOT EXISTS trg_customer_point_transactions_no_delete
BEFORE DELETE ON customer_point_transactions
BEGIN
  SELECT RAISE(ABORT, 'customer_point_transactions là sổ cái bất biến (append-only), cấm DELETE.');
END;
`;

function castThamSoValue(row) {
  if (row.kieu_du_lieu === 'NUMBER') {
    const n = Number(row.gia_tri);
    return Number.isFinite(n) ? n : 0;
  }
  if (row.kieu_du_lieu === 'BOOLEAN') {
    return row.gia_tri === 'true' || row.gia_tri === '1';
  }
  return row.gia_tri;
}

class SystemService {
  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
  }

  listThamSo() {
    return this.repos.thamSo.findAll().map((row) => ({
      maThamSo: row.ma_tham_so,
      tenThamSo: row.ten_tham_so,
      kieuDuLieu: row.kieu_du_lieu,
      giaTri: row.gia_tri,
      giaTriParsed: castThamSoValue(row),
      nhomThamSo: row.nhom_tham_so,
      moTa: row.mo_ta,
      tinhTrang: row.tinh_trang,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    }));
  }

  getPublicStoreConfig() {
    const rows = this.repos.thamSo.findAll();
    const map = {};
    for (const r of rows) {
      map[r.ma_tham_so] = castThamSoValue(r);
    }
    const isProduction = String(process.env.NODE_ENV || 'development').trim().toLowerCase() === 'production';
    return {
      name: map.TenCuaHang || 'RetailFlow',
      address: map.DiaChiCuaHang || '',
      phone: map.HotlineCuaHang || '',
      taxRate: Number(map.TyLeVAT ?? 8),
      defaultMinStock: Number(map.TonToiThieuMacDinh ?? 15),
      returnWindowDays: Number(map.SoNgayChoPhepTraHang ?? 7),
      maxCashierLineDiscountPct: Number(map.TyLeGiamGiaDongToiDa ?? 10),
      bank: map.NganHangVietQR || '',
      bankAccount: map.SoTaiKhoanVietQR || '',
      bankOwner: map.ChuTaiKhoanVietQR || '',
      receiptNote: map.LoiNhanHoaDon || '',
      loyaltyEnabled: map.TichDiemKichHoat !== false,
      loyaltyEarnAmountPerPoint: Number(map.TienTichMotDiem ?? 20000),
      loyaltyPointValue: Number(map.GiaTriMotDiem ?? 1000),
      loyaltyMinRedeemPoints: Number(map.DiemDoiToiThieu ?? 10),
      loyaltyMaxRedeemPct: Number(map.TyLeDoiDiemToiDaPct ?? 50),
      demoMode: !isProduction,
    };
  }

  updateThamSo(actor, updates) {
    assertRule(Array.isArray(updates) && updates.length > 0, 'Danh sách tham số cập nhật không được rỗng.', 400);

    const validated = updates.map((item) => {
      const ma = String(item.maThamSo || item.ma_tham_so || '').trim();
      const existing = this.repos.thamSo.findByCode(ma);
      if (!existing) {
        throw new NotFoundException(`Tham số hệ thống "${ma}" không tồn tại.`);
      }
      const rawVal = item.giaTri !== undefined ? item.giaTri : item.gia_tri;
      const strVal = String(rawVal ?? '').trim();

      if (existing.kieu_du_lieu === 'NUMBER') {
        const num = Number(strVal);
        assertRule(strVal !== '' && Number.isFinite(num), `Tham số "${existing.ten_tham_so}" phải là giá trị số hợp lệ.`, 400);
        if (ma === 'TyLeVAT') {
          assertRule(num >= 0 && num <= 100, 'Tỷ lệ thuế VAT phải nằm trong khoảng từ 0% đến 100%.', 400);
        } else if (ma === 'TyLeGiamGiaDongToiDa') {
          assertRule(num >= 0 && num <= 100, 'Tỷ lệ giảm giá dòng hàng tối đa của Thu ngân phải từ 0% đến 100%.', 400);
        } else if (ma === 'SoNgayChoPhepTraHang') {
          assertRule(Number.isInteger(num) && num >= 1 && num <= 365, 'Số ngày cho phép trả hàng phải là số nguyên từ 1 đến 365 ngày.', 400);
        } else if (ma === 'TonToiThieuMacDinh') {
          assertRule(Number.isInteger(num) && num >= 0 && num <= 100000, 'Ngưỡng tồn tối thiểu mặc định phải là số nguyên không âm (0–100.000).', 400);
        } else if (ma === 'SoNgayCanhBaoCanDate') {
          assertRule(Number.isInteger(num) && num >= 1 && num <= 365, 'Số ngày cảnh báo hàng cận date phải là số nguyên từ 1 đến 365 ngày.', 400);
        } else if (ma === 'NguongLechKiemKeSoLuong') {
          assertRule(Number.isInteger(num) && num >= 1 && num <= 100000, 'Ngưỡng lệch số lượng kiểm kê phải là số nguyên từ 1 đến 100.000.', 400);
        } else if (ma === 'NguongLechKiemKeGiaTri') {
          assertRule(Number.isInteger(num) && num >= 0 && num <= 1000000000, 'Ngưỡng lệch giá trị kiểm kê phải là số nguyên từ 0 đến 1.000.000.000 ₫.', 400);
        } else if (ma === 'NguongDuyetKiemKeAdmin') {
          assertRule(Number.isInteger(num) && num >= 0 && num <= 10000000000, 'Ngưỡng duyệt kiểm kê giá trị lớn phải là số nguyên không âm.', 400);
        } else if (ma === 'CanhBaoLechGiaNhapPct') {
          assertRule(num >= 0 && num <= 100, 'Ngưỡng cảnh báo lệch đơn giá nhập (%) phải từ 0% đến 100%.', 400);
        } else if (ma === 'TienTichMotDiem') {
          assertRule(Number.isInteger(num) && num >= 1000 && num <= 100000000, 'Số tiền tích 1 điểm phải là số nguyên từ 1.000 đến 100.000.000 ₫.', 400);
        } else if (ma === 'GiaTriMotDiem') {
          assertRule(Number.isInteger(num) && num >= 1 && num <= 1000000, 'Giá trị quy đổi 1 điểm phải là số nguyên từ 1 đến 1.000.000 ₫.', 400);
        } else if (ma === 'DiemDoiToiThieu') {
          assertRule(Number.isInteger(num) && num >= 1 && num <= 1000000, 'Số điểm đổi tối thiểu phải là số nguyên từ 1 đến 1.000.000 điểm.', 400);
        } else if (ma === 'TyLeDoiDiemToiDaPct') {
          assertRule(num >= 0 && num <= 100, 'Tỷ lệ giảm giá tối đa bằng điểm (%) phải từ 0% đến 100%.', 400);
        } else {
          assertRule(num >= 0, `Tham số "${existing.ten_tham_so}" không được là số âm.`, 400);
        }
      } else if (existing.kieu_du_lieu === 'BOOLEAN') {
        assertRule(['true', 'false', '1', '0'].includes(strVal.toLowerCase()), `Tham số "${existing.ten_tham_so}" phải là giá trị đúng/sai.`, 400);
      } else {
        if (['TenCuaHang', 'DiaChiCuaHang', 'HotlineCuaHang'].includes(ma)) {
          assertRule(strVal.length > 0, `Tham số "${existing.ten_tham_so}" không được để trống.`, 400);
        }
        assertRule(strVal.length <= 300, `Tham số "${existing.ten_tham_so}" không được vượt quá 300 ký tự.`, 400);
      }

      return { existing, nextVal: strVal };
    });

    withTransaction(this.db, () => {
      const changedSummary = [];
      const beforeObj = {};
      const afterObj = {};
      for (const { existing, nextVal } of validated) {
        if (existing.gia_tri !== nextVal) {
          this.repos.thamSo.updateValue(existing.ma_tham_so, nextVal, actor.full_name || actor.username);
          beforeObj[existing.ma_tham_so] = existing.gia_tri;
          afterObj[existing.ma_tham_so] = nextVal;
          changedSummary.push(`${existing.ma_tham_so}: "${existing.gia_tri}" → "${nextVal}"`);
        }
      }
      if (changedSummary.length > 0) {
        this.repos.auditLogs.append({
          actor,
          action: 'THAM_SO_UPDATE',
          entityType: 'THAM_SO',
          entityId: Object.keys(afterObj).join(','),
          detail: `Cập nhật tham số hệ thống: ${changedSummary.join('; ')}.`,
          before: beforeObj,
          after: afterObj,
        });
      }
    });

    return {
      items: this.listThamSo(),
      storeConfig: this.getPublicStoreConfig(),
    };
  }

  queryAuditLogs(query = {}) {
    const fromDate = String(query.fromDate || '').trim();
    const toDate = String(query.toDate || '').trim();
    if (fromDate) {
      assertRule(isValidCalendarYmd(fromDate), 'Định dạng "Từ ngày" không hợp lệ (YYYY-MM-DD, ngày thực tế).', 400);
    }
    if (toDate) {
      assertRule(isValidCalendarYmd(toDate), 'Định dạng "Đến ngày" không hợp lệ (YYYY-MM-DD, ngày thực tế).', 400);
    }
    if (fromDate && toDate) {
      assertRule(fromDate <= toDate, 'Khoảng thời gian không hợp lệ: "Từ ngày" phải nhỏ hơn hoặc bằng "Đến ngày".', 400);
    }
    const page = Math.max(auditPaginationInteger(query.page, 'page', 1), 1);
    const limit = Math.min(Math.max(auditPaginationInteger(query.limit, 'limit', 15), 1), 100);
    assertRule(Number.isSafeInteger((page - 1) * limit),
      'Vị trí bắt đầu trang vượt phạm vi hỗ trợ.', 400, 'INVALID_AUDIT_PAGINATION');
    return this.repos.auditLogs.query({
      search: query.search || '',
      action: query.action || '',
      actor: query.actor || '',
      entityType: query.entityType || '',
      entityId: query.entityId || '',
      offset: query.offset,
      fromDate,
      toDate,
      page,
      limit,
    });
  }

  exportBackupSnapshot(actor) {
    if (this.db.engine === 'postgres') {
      const format = require('./pgBackupFormat');
      const storage = require('../dal/pgBackup');
      format.requireAdmin(actor);
      return this.db.transaction(async tx => {
        await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const current = await this.repos.authorize(tx);
        format.requireAdmin(current);
        const { now } = await tx.queryOne('SELECT transaction_timestamp() AS now');
        const data = await storage.readSnapshot(tx);
        const snapshot = {
          ...format.current,
          exportedAt: now.toISOString(),
          exportedBy: format.safeText('username', current.username),
          storeConfig: this.pgStoreConfig(data),
          userStubs: data.users.map(({ id,username,full_name,email,phone,role_code,supplier_id,branch_id,created_at,updated_at }) =>
            ({ id,username,full_name,email,phone,role_code,supplier_id,branch_id,created_at,updated_at })),
          counts: Object.fromEntries(Object.entries(data).map(([key,rows]) => [key,rows.length])),
          data,
        };
        // The transport may receive its signing key directly instead of via the environment.
        const key = this.repos.signingSecret;
        format.valid(!key || !JSON.stringify(snapshot).includes(JSON.stringify(key).slice(1,-1)), 'UNSAFE_BACKUP_CONTENT');
        return { ...snapshot, digest: format.digest(snapshot) };
      }).catch(error => { throw storage.translateError(error); });
    }
    return withTransaction(this.db, () => {
      const exportedAt = new Date();
      this._sweepBranchExpiry(vietnamDay(exportedAt.getTime()));
      const data = {};
      const counts = {};
      for (const def of BACKUP_TABLES) {
        const stmt = this.db.prepare(`SELECT * FROM "${def.table}" ORDER BY ${def.orderBy}`);
        stmt.setReadBigInts(true);
        const rows = stmt.all().map(normalizeSqliteExportRow);
        data[def.key] = rows;
        counts[def.key] = rows.length;
      }
      const userStubsStmt = this.db.prepare(
        `SELECT id, username, full_name, email, phone, role_code, supplier_id, branch_id, created_at, updated_at
         FROM users
         ORDER BY id ASC`,
      );
      userStubsStmt.setReadBigInts(true);
      const userStubs = userStubsStmt.all().map(normalizeSqliteExportRow);
      this.repos.auditLogs.append({
        actor,
        action: 'SYSTEM_BACKUP',
        entityType: 'Database',
        entityId: 'retailflow.db',
        detail: `Xuất bản sao lưu SQLite JSON (${counts.products} sản phẩm, ${counts.orders} hóa đơn, ${counts.returns} phiếu trả).`,
      });
      return {
        schemaVersion: 'retailflow-sqlite-v2',
        exportedAt: exportedAt.toISOString(),
        exportedBy: actor.username,
        storeConfig: this.getPublicStoreConfig(),
        userStubs,
        counts,
        data,
      };
    });
  }

  _sweepBranchExpiry(day) {
    for (const branch of this.db.prepare('SELECT id FROM branches').all()) {
      withBranchScope({ branchId: branch.id }, () => this.repos.batches.sweepExpiredBatches(day));
    }
  }

  pgStoreConfig(data) {
    return new SystemService(this.db, { thamSo: { findAll: () => data.thamSo } }).getPublicStoreConfig();
  }

  restoreBackupSnapshot(actor, snapshot) {
    if (this.db.engine === 'postgres') {
      const format = require('./pgBackupFormat');
      const storage = require('../dal/pgBackup');
      format.requireAdmin(actor);
      format.validate(snapshot);
      return this.db.transaction(async tx => {
        await storage.restore(tx, snapshot, this.repos.authorize);
        return {
          restoredAt: new Date().toISOString(),
          totalRows: Object.values(snapshot.counts).reduce((n,count) => n + count,0),
          counts: snapshot.counts,
          storeConfig: this.pgStoreConfig(snapshot.data),
        };
      }).catch(error => { throw storage.translateError(error); });
    }
    validateSqliteBackupStructure(snapshot);
    const data = snapshot.data;

    // Build column allowlist, NOT NULL, and INTEGER affinity map from live SQLite schema and validate all rows upfront
    const schemaMeta = validateSqliteBackupColumns(data, { db: this.db });

    // Validate branch ownership (all discovered branches(id) FK columns, BRANCH_TABLES, and B2B transport tables) BEFORE mutating target DB
    validateSqliteBackupBranches(snapshot, { db: this.db, schemaMeta });

    // Validate negative balances and stock_movements arithmetic BEFORE mutating target data.
    const { validateBackupBalances } = require('./pgBackupFormat');
    validateBackupBalances(data);

    // Enforce 100% of SQLite CHECK, NOT NULL, and UNIQUE constraints across all 56 backup tables BEFORE mutating target DB
    validateSqliteBackupConstraints(data, { schemaMeta });

    const restoredCounts = {};
    let totalRows = 0;

    withBulkRestore(this.db, (checkForeignKeys) => {
        this.db.exec('DROP TRIGGER IF EXISTS trg_stock_movements_no_update');
        this.db.exec('DROP TRIGGER IF EXISTS trg_stock_movements_no_delete');
        this.db.exec('DROP TRIGGER IF EXISTS trg_customer_point_transactions_no_update');
        this.db.exec('DROP TRIGGER IF EXISTS trg_customer_point_transactions_no_delete');

        // Clear all operational tables in reverse dependency order
        for (let i = BACKUP_TABLES.length - 1; i >= 0; i--) {
          const def = BACKUP_TABLES[i];
          this.db.prepare(`DELETE FROM "${def.table}"`).run();
        }

        // Insert restored rows using strictly allowlisted table/column identifiers and bound parameters
        for (const def of BACKUP_TABLES) {
          const rows = data[def.key] || [];
          restoredCounts[def.key] = rows.length;
          totalRows += rows.length;
          if (rows.length === 0) continue;

          const { intColSet } = schemaMeta.get(def.key);
          const stmtCache = new Map();
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const cols = Object.keys(row);
            const sig = cols.join(',');
            let stmt = stmtCache.get(sig);
            if (!stmt) {
              const colSql = cols.map((c) => `"${c}"`).join(', ');
              const phSql = cols.map(() => '?').join(', ');
              stmt = this.db.prepare(`INSERT INTO "${def.table}" (${colSql}) VALUES (${phSql})`);
              stmtCache.set(sig, stmt);
            }
            const vals = cols.map((c) => {
              const v = row[c];
              if (v === undefined || v === null) return null;
              return intColSet.has(c) ? normalizeSqliteRestoreIntValue(v, def.table, c, i) : v;
            });
            try {
              stmt.run(...vals);
            } catch (err) {
              throw new NghiepVuException(
                `Không thể phục hồi bảng "${def.table}": dữ liệu vi phạm ràng buộc CSDL (${err.message}).`,
                400,
                'INVALID_BACKUP_DATA',
              );
            }
          }
        }

        // Recreate immutable triggers on stock_movements inside the same transaction
        backfillProductTaxRates(this.db);
        if (!Array.isArray(snapshot.data.orderPayments)) backfillOrderPayments(this.db);
        if (!Array.isArray(snapshot.data.productUnits)) backfillProductUnits(this.db);
        this.db.exec('DELETE FROM supervisor_overrides');
        normalizeBranchCatalog(this.db);
        this.db.exec(RECREATE_STOCK_MOVEMENT_TRIGGERS_SQL);

        // F-01B: Restore missing historical user stubs as LOCKED accounts so operational FKs never break on fresh DBs
        if (Array.isArray(snapshot.userStubs) && snapshot.userStubs.length > 0) {
          const validRoles = new Set(
            this.db
              .prepare('SELECT code FROM roles')
              .all()
              .map((r) => r.code),
          );
          const validSuppliers = new Set(
            this.db
              .prepare('SELECT id FROM suppliers')
              .all()
              .map((s) => s.id),
          );
          const findByIdStmt = this.db.prepare('SELECT id FROM users WHERE id = ?');
          const findBranchStmt = this.db.prepare('SELECT id FROM branches WHERE id = ?');
          const findByUsernameStmt = this.db.prepare('SELECT id FROM users WHERE lower(username) = lower(?)');
          const insertStubStmt = this.db.prepare(
            `INSERT INTO users (
               id, username, password_hash, full_name, email, phone,
               role_code, supplier_id, status, must_change_password, token_version, branch_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'LOCKED', 1, 1, ?, ?, ?)`,
          );
          // Historical accounts have no password until an administrator issues a reset.
          const lockedStubHash = 'disabled';
          const nowStubIso = new Date().toISOString();
          for (const stub of snapshot.userStubs) {
            if (!stub || typeof stub !== 'object' || Array.isArray(stub)) continue;
            const stubId = String(stub.id || '').trim();
            if (!stubId || findByIdStmt.get(stubId)) continue;
            const roleCode = validRoles.has(String(stub.role_code || '')) ? String(stub.role_code) : 'CASHIER';
            const rawUsername = String(stub.username || `user_${stubId}`).trim() || `user_${stubId}`;
            const safeUsername = findByUsernameStmt.get(rawUsername)
              ? `${rawUsername}_archived_${stubId}`
              : rawUsername;
            const supId =
              stub.supplier_id && validSuppliers.has(String(stub.supplier_id)) ? String(stub.supplier_id) : null;
            insertStubStmt.run(
              stubId,
              safeUsername,
              lockedStubHash,
              String(stub.full_name || safeUsername).slice(0, 150),
              String(stub.email || '').slice(0, 150),
              String(stub.phone || '').slice(0, 30),
              roleCode,
              supId,
              findBranchStmt.get(String(stub.branch_id || ''))?.id || 'CN01',
              String(stub.created_at || nowStubIso),
              String(stub.updated_at || nowStubIso),
            );
          }
        }

        // Verify 100% foreign-key referential integrity before committing
        const fkViolations = checkForeignKeys();
        if (fkViolations.length > 0) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm ${fkViolations.length} ràng buộc toàn vẹn khóa ngoại (ví dụ bảng "${fkViolations[0].table}"). Đã hủy phục hồi và giữ nguyên dữ liệu cũ.`,
            400,
            'INVALID_BACKUP_FK',
            { count: fkViolations.length, sample: fkViolations.slice(0, 5) },
          );
        }

        // Verify financial & stock invariants before committing (prevent tampered backups)
        assertRule(!hasInvalidB2bOwnership(this.db), 'Chi nhánh hoặc đối tác của chứng từ B2B không khớp.', 400, 'INVALID_BACKUP_INVARIANT');
        for (const table of [...BRANCH_TABLES, 'users']) {
          const invalidBranch = this.db.prepare(`SELECT 1 FROM ${table} record LEFT JOIN branches branch
            ON branch.id = record.branch_id WHERE branch.id IS NULL LIMIT 1`).get();
          assertRule(!invalidBranch, `Chi nhánh của bản ghi ${table} không tồn tại.`, 400, 'INVALID_BACKUP_INVARIANT');
        }
        for (const table of REGISTER_TABLES) {
          const invalidRegister = this.db.prepare(`SELECT 1 FROM ${table} record LEFT JOIN registers register
            ON register.id = record.register_id AND register.branch_id = record.branch_id
            WHERE register.id IS NULL LIMIT 1`).get();
          assertRule(!invalidRegister, `Quầy của bản ghi ${table} không thuộc chi nhánh.`, 400, 'INVALID_BACKUP_INVARIANT');
        }
        const invalidTransfer = this.db.prepare(`SELECT t.id FROM stock_transfers t JOIN stock_transfer_items i ON i.transfer_id = t.id
          WHERE (t.status != 'Draft' AND i.quantity != COALESCE((SELECT SUM(a.quantity) FROM stock_transfer_batches a
            WHERE a.transfer_item_id = i.id), 0)) OR (t.status = 'Received' AND i.variance_quantity IS NOT 0)
          OR (t.status IN ('Received', 'ReceivedWithDiscrepancy') AND (t.received_by IS NULL OR i.received_quantity IS NULL))
          OR EXISTS (SELECT 1 FROM stock_transfer_batches a JOIN product_batches b ON b.id = a.source_batch_id
            WHERE a.transfer_item_id = i.id AND (b.branch_id != t.source_branch_id OR b.product_id != i.product_id)) LIMIT 1`).get();
        assertRule(!invalidTransfer, `Phiếu điều chuyển ${invalidTransfer?.id} có dữ liệu không khớp.`, 400, 'INVALID_BACKUP_INVARIANT');
        const paymentDrift = this.db.prepare(`SELECT o.id FROM orders o
          LEFT JOIN order_payments p ON p.order_id = o.id WHERE o.status != 'DaHuy'
          GROUP BY o.id HAVING COUNT(p.id) = 0 OR SUM(p.amount) != o.total_amount LIMIT 1`).get();
        assertRule(!paymentDrift, `Số tiền thanh toán của hóa đơn ${paymentDrift?.id} không khớp.`, 400, 'INVALID_BACKUP_INVARIANT');
        const unitDrift = this.db.prepare(`SELECT p.id FROM products p LEFT JOIN product_units pu
          ON pu.product_id = p.id AND pu.is_base = 1 WHERE pu.id IS NULL OR pu.unit_code != p.unit_code
          OR pu.sale_price != p.sale_price OR pu.barcode IS NOT p.barcode UNION ALL
          SELECT p.id FROM products p JOIN product_units pu ON pu.barcode = p.barcode AND pu.is_base = 0 LIMIT 1`).get();
        assertRule(!unitDrift, `Đơn vị tính của sản phẩm ${unitDrift?.id} không hợp lệ.`, 400, 'INVALID_BACKUP_INVARIANT');
        const negProducts = this.db
          .prepare('SELECT id, sku FROM products WHERE stock_qty < 0 OR sale_price < 0 OR cost_price < 0 LIMIT 1')
          .get();
        if (negProducts) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm bất biến dữ liệu: sản phẩm "${negProducts.sku}" có tồn kho hoặc giá âm.`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        const negBatches = this.db
          .prepare('SELECT id, batch_code FROM product_batches WHERE qty_remaining < 0 LIMIT 1')
          .get();
        if (negBatches) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm bất biến dữ liệu: lô "${negBatches.batch_code}" có số lượng còn lại âm.`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        const invalidMovementStmt = this.db.prepare(
          `SELECT id, stock_before, delta, stock_after
           FROM stock_movements
           WHERE stock_before < 0 OR stock_after < 0 OR (stock_before + delta) != stock_after
           LIMIT 1`,
        );
        invalidMovementStmt.setReadBigInts(true);
        const invalidMovement = invalidMovementStmt.get();
        if (invalidMovement) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm bất biến thẻ kho tại dòng "${invalidMovement.id}": tồn đầu (${invalidMovement.stock_before}) + biến động (${invalidMovement.delta}) không khớp tồn cuối (${invalidMovement.stock_after}).`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        const todayVn = vietnamDay(Date.now());
        const exportedMs = snapshot.exportedAt ? Date.parse(String(snapshot.exportedAt)) : NaN;
        const snapshotDateVn = Number.isFinite(exportedMs)
          ? vietnamDay(exportedMs)
          : '';
        // F-01A: Validate internal snapshot consistency at export time, then sweep newly-expired batches to 'HetHan'
        const stockDriftStmt = snapshotDateVn
          ? this.db.prepare(
              `SELECT p.id, p.sku, p.stock_qty,
                      COALESCE((
                        SELECT SUM(b.qty_remaining) FROM product_batches b
                        WHERE b.product_id = p.id AND b.branch_id = 'CN01'
                          AND b.qty_remaining > 0
                          AND b.status NOT IN ('HetHan', 'DaHuy', 'DaHet')
                          AND (b.expiry_date = '' OR b.expiry_date > ?)
                      ), 0) AS salable_sum
               FROM products p
               WHERE EXISTS (SELECT 1 FROM product_batches b2 WHERE b2.product_id = p.id AND b2.branch_id = 'CN01')
                 AND p.stock_qty != COALESCE((
                   SELECT SUM(b.qty_remaining) FROM product_batches b
                   WHERE b.product_id = p.id AND b.branch_id = 'CN01'
                     AND b.qty_remaining > 0
                     AND b.status NOT IN ('HetHan', 'DaHuy', 'DaHet')
                     AND (b.expiry_date = '' OR b.expiry_date > ?)
                 ), 0)
               LIMIT 1`,
            )
          : this.db.prepare(
              `SELECT p.id, p.sku, p.stock_qty,
                      COALESCE((
                        SELECT SUM(b.qty_remaining) FROM product_batches b
                        WHERE b.product_id = p.id AND b.branch_id = 'CN01'
                          AND b.qty_remaining > 0
                          AND b.status NOT IN ('HetHan', 'DaHuy', 'DaHet')
                      ), 0) AS salable_sum
               FROM products p
               WHERE EXISTS (SELECT 1 FROM product_batches b2 WHERE b2.product_id = p.id AND b2.branch_id = 'CN01')
                 AND p.stock_qty != COALESCE((
                   SELECT SUM(b.qty_remaining) FROM product_batches b
                   WHERE b.product_id = p.id AND b.branch_id = 'CN01'
                     AND b.qty_remaining > 0
                     AND b.status NOT IN ('HetHan', 'DaHuy', 'DaHet')
                 ), 0)
               LIMIT 1`,
            );
        stockDriftStmt.setReadBigInts(true);
        const stockDrift = snapshotDateVn ? stockDriftStmt.get(snapshotDateVn, snapshotDateVn) : stockDriftStmt.get();
        if (stockDrift) {
          throw new NghiepVuException(
            `Bản sao lưu lệch tồn kho giữa sản phẩm "${stockDrift.sku}" (${stockDrift.stock_qty}) và tổng lô khả dụng (${stockDrift.salable_sum}). Đã hủy phục hồi.`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        if (this.repos.batches && typeof this.repos.batches.sweepExpiredBatches === 'function') {
          const branchDrift = this.db.prepare(`WITH batched AS (SELECT branch_id, product_id, SUM(qty_remaining) AS qty
            FROM product_batches WHERE branch_id != 'CN01' AND status NOT IN ('HetHan', 'DaHuy', 'DaHet')
              AND (? = '' OR expiry_date = '' OR expiry_date > ?) GROUP BY branch_id, product_id)
            SELECT 1 FROM batched b LEFT JOIN branch_inventory i ON i.branch_id = b.branch_id AND i.product_id = b.product_id
              WHERE b.qty != COALESCE(i.stock_qty, 0)
            UNION ALL SELECT 1 FROM branch_inventory i LEFT JOIN batched b ON i.branch_id = b.branch_id AND i.product_id = b.product_id
              WHERE i.branch_id != 'CN01' AND i.stock_qty != COALESCE(b.qty, 0) LIMIT 1`).get(snapshotDateVn, snapshotDateVn);
          assertRule(!branchDrift, 'Tồn khả dụng theo chi nhánh không khớp với các lô hàng.', 400, 'INVALID_BACKUP_INVARIANT');
          this._sweepBranchExpiry(todayVn);
        }
        const negCustomersStmt = this.db.prepare(
          'SELECT id, name, loyalty_points FROM customers WHERE loyalty_points < 0 LIMIT 1',
        );
        negCustomersStmt.setReadBigInts(true);
        const negCustomers = negCustomersStmt.get();
        if (negCustomers) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm bất biến dữ liệu: khách hàng "${negCustomers.name}" có số dư điểm âm (${negCustomers.loyalty_points}).`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        const pointsDriftStmt = this.db.prepare(
          `SELECT c.id, c.name, c.loyalty_points,
                  COALESCE((SELECT SUM(pt.delta_points) FROM customer_point_transactions pt WHERE pt.customer_id = c.id), 0) AS ledger_sum
           FROM customers c
           WHERE c.loyalty_points != COALESCE((SELECT SUM(pt.delta_points) FROM customer_point_transactions pt WHERE pt.customer_id = c.id), 0)
           LIMIT 1`,
        );
        pointsDriftStmt.setReadBigInts(true);
        const pointsDrift = pointsDriftStmt.get();
        if (pointsDrift) {
          throw new NghiepVuException(
            `Bản sao lưu lệch số dư điểm khách hàng "${pointsDrift.name}" (${pointsDrift.loyalty_points}) so với sổ cái (${pointsDrift.ledger_sum}). Đã hủy phục hồi.`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }

        this.repos.auditLogs.append({
          actor,
          action: 'SYSTEM_RESTORE',
          entityType: 'Database',
          entityId: 'retailflow.db',
          detail: `Phục hồi bản sao lưu SQLite JSON (${restoredCounts.products || 0} sản phẩm, ${restoredCounts.orders || 0} hóa đơn, tổng ${totalRows} bản ghi).`,
          after: {
            schemaVersion: snapshot.schemaVersion,
            exportedAt: snapshot.exportedAt || null,
            counts: restoredCounts,
          },
        });
    });

    return {
      restoredAt: new Date().toISOString(),
      totalRows,
      counts: restoredCounts,
      storeConfig: this.getPublicStoreConfig(),
    };
  }
}

module.exports = {
  SystemService,
  BACKUP_TABLES,
  BACKUP_KEY_SET,
  SUPPORTED_BACKUP_VERSIONS,
  REQUIRED_BACKUP_KEYS,
  isLegacySqliteV1Backup,
  normalizeLegacyBackupBranchId,
  getSqliteNormalizedBranchIds,
  normalizeSqliteRestoreIntValue,
  getSqliteBackupSchemaMetadata,
  validateSqliteBackupColumns,
  validateSqliteBackupBranches,
  validatePostgresBackupBranches,
  validateSqliteBackupConstraints,
  validateSqliteBackupStructure,
};
