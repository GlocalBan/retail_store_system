'use strict';

const { createHash } = require('node:crypto');
const { assertRule, ForbiddenException, NghiepVuException } = require('./errors');
const {
  toDecimalString,
  toBool01,
  formatIsoTimestamp,
  normalizeOptionalDate,
} = require('../dal/pgCodecs');
const { BACKUP_TABLES, validatePostgresBackupBranches } = require('./systemService');

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const version = 'retailflow-postgres-v1';
const current = { formatVersion: 2, schemaVersion: 'v2.1.0' };
const outboxFields = ['delivery_id', 'replayed_by', 'replay_reason', 'replayed_at'];
const catalogs = {
  'v2.0.0': { erp: [64, 647, 46], gateway: [7, 49, 0] },
  'v2.1.0': { erp: [65, 664, 47], gateway: [8, 65, 0] },
};

function upgrade(snapshot) {
  validateStructure(snapshot);
  validateBackupBalances(snapshot.data);
  const auditLogs = snapshot.data.auditLogs.map(row => ({ branch_id: null, ...row }));
  if (snapshot.schemaVersion === current.schemaVersion) return { ...snapshot.data, auditLogs };
  const b2bOutboxEvents = snapshot.data.b2bOutboxEvents.map(row => {
    valid(outboxFields.every(name => !Object.hasOwn(row, name)), 'INVALID_BACKUP_COLUMN');
    return { ...row, delivery_id: null, replayed_by: null, replay_reason: null, replayed_at: null };
  });
  return { ...snapshot.data, auditLogs, b2bOutboxEvents };
}

const tables = new Map(BACKUP_TABLES.map(({ table, key }) => [table, key]));
for (const name of [
  'roles',
  'permissions',
  'role_permissions',
  'users',
  'audit_logs',
  'runtime_readiness',
  'revoked_tokens',
  'supervisor_overrides',
])
  tables.set(
    name,
    name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
  );

function requireAdmin(actor) {
  if (actor?.role_code !== 'ADMIN') throw new ForbiddenException();
}

function valid(condition, code = 'INVALID_BACKUP_SCHEMA', message = 'Bản sao PostgreSQL không hợp lệ.') {
  assertRule(condition, message, 400, code);
}

function parseExactInt64(value) {
  let big;
  if (typeof value === 'bigint') {
    big = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value))
      throw new TypeError('Expected an integer');
    if (!Number.isSafeInteger(value))
      throw new RangeError('Integer is outside the JSON safe range');
    big = BigInt(value);
  } else if (typeof value === 'string') {
    if (!/^[+-]?\d+$/.test(value))
      throw new TypeError('Expected an integer');
    big = BigInt(value);
  } else {
    throw new TypeError('Expected an integer');
  }
  if (big < INT64_MIN || big > INT64_MAX)
    throw new RangeError('Integer is outside the signed 64-bit range');
  return big;
}

function inspectStockMovementRow(row, index) {
  const label = row && row.id ? `#${index + 1} (${String(row.id)})` : `#${index + 1}`;
  if (!object(row)) {
    return {
      ok: false,
      code: 'INVALID_BACKUP_ROW',
      reason: 'INVALID_ROW',
      message: `Dòng thẻ kho ${label} không hợp lệ.`,
    };
  }
  if (
    Object.hasOwn(row, 'branch_id') &&
    (row.branch_id === null ||
      (row.branch_id !== undefined && (typeof row.branch_id !== 'string' || !row.branch_id.trim())))
  ) {
    return {
      ok: false,
      code: 'INVALID_BACKUP_INVARIANT',
      reason: 'INVALID_BRANCH_ID',
      message: `Bản sao lưu vi phạm bất biến thẻ kho tại dòng ${label}: mã chi nhánh (branch_id) không hợp lệ.`,
    };
  }
  let before;
  let delta;
  let after;
  try {
    before = parseExactInt64(row.stock_before);
    delta = parseExactInt64(row.delta);
    after = parseExactInt64(row.stock_after);
  } catch {
    return {
      ok: false,
      code: 'INVALID_BACKUP_INVARIANT',
      reason: 'NON_INTEGER_VALUE',
      message: `Bản sao lưu vi phạm bất biến thẻ kho tại dòng ${label}: giá trị tồn đầu, biến động hoặc tồn cuối không phải số nguyên 64-bit hợp lệ.`,
    };
  }
  if (before < 0n) {
    return {
      ok: false,
      code: 'INVALID_BACKUP_INVARIANT',
      reason: 'NEGATIVE_BALANCE',
      message: `Bản sao lưu vi phạm bất biến thẻ kho tại dòng ${label}: tồn đầu (${before}) không được âm.`,
      values: { before, delta, after },
    };
  }
  if (after < 0n) {
    return {
      ok: false,
      code: 'INVALID_BACKUP_INVARIANT',
      reason: 'NEGATIVE_BALANCE',
      message: `Bản sao lưu vi phạm bất biến thẻ kho tại dòng ${label}: tồn cuối (${after}) không được âm.`,
      values: { before, delta, after },
    };
  }
  const expectedAfter = before + delta;
  if (expectedAfter !== after) {
    return {
      ok: false,
      code: 'INVALID_BACKUP_INVARIANT',
      reason: 'FORMULA_MISMATCH',
      message: `Bản sao lưu vi phạm công thức thẻ kho tại dòng ${label}: tồn đầu (${before}) + biến động (${delta}) = ${expectedAfter}, không khớp tồn cuối (${after}).`,
      values: { before, delta, after, expectedAfter },
    };
  }
  return { ok: true, values: { before, delta, after } };
}

function checkNonNegativeInt64(value, label, fieldLabel) {
  if (value === undefined || value === null) return;
  let parsed;
  try {
    parsed = parseExactInt64(value);
  } catch {
    throw new NghiepVuException(
      `Bản sao lưu chứa giá trị số nguyên không hợp lệ tại ${label} (${fieldLabel}).`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
  }
  if (parsed < 0n) {
    throw new NghiepVuException(
      `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có ${fieldLabel} âm (${parsed}).`,
      400,
      'INVALID_BACKUP_INVARIANT',
    );
  }
}

function checkNonNegativeDecimal(value, label, fieldLabel) {
  if (value === undefined || value === null) return;
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new NghiepVuException(
        `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có ${fieldLabel} âm (${value}).`,
        400,
        'INVALID_BACKUP_INVARIANT',
      );
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new NghiepVuException(
        `Bản sao lưu chứa giá trị số không hợp lệ tại ${label} (${fieldLabel}).`,
        400,
        'INVALID_BACKUP_INVARIANT',
      );
    }
    if (value < 0) {
      throw new NghiepVuException(
        `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có ${fieldLabel} âm (${value}).`,
        400,
        'INVALID_BACKUP_INVARIANT',
      );
    }
    return;
  }
  if (typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value)) {
    if (value.startsWith('-') && !/^-0+(?:\.0+)?$/.test(value)) {
      throw new NghiepVuException(
        `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có ${fieldLabel} âm (${value}).`,
        400,
        'INVALID_BACKUP_INVARIANT',
      );
    }
    return;
  }
  throw new NghiepVuException(
    `Bản sao lưu chứa giá trị số không hợp lệ tại ${label} (${fieldLabel}).`,
    400,
    'INVALID_BACKUP_INVARIANT',
  );
}

function validateStockMovements(rows) {
  if (!Array.isArray(rows)) return;
  for (let i = 0; i < rows.length; i++) {
    const check = inspectStockMovementRow(rows[i], i);
    if (!check.ok) {
      throw new NghiepVuException(check.message, 400, check.code);
    }
  }
}

function validateBackupBalances(data) {
  if (!object(data)) return;
  if (Array.isArray(data.stockMovements)) {
    validateStockMovements(data.stockMovements);
  }
  if (Array.isArray(data.products)) {
    for (let i = 0; i < data.products.length; i++) {
      const row = data.products[i];
      if (!object(row)) continue;
      const label = `sản phẩm "${row.sku || row.id || `#${i + 1}`}"`;
      checkNonNegativeInt64(row.stock_qty, label, 'tồn kho');
      checkNonNegativeInt64(row.damaged_stock_qty, label, 'tồn hỏng');
      checkNonNegativeInt64(row.sale_price, label, 'giá bán');
      checkNonNegativeInt64(row.min_stock, label, 'tồn tối thiểu');
      checkNonNegativeDecimal(row.cost_price, label, 'giá vốn');
    }
  }
  if (Array.isArray(data.branchInventory)) {
    const seenBranchInvKeys = new Set();
    for (let i = 0; i < data.branchInventory.length; i++) {
      const row = data.branchInventory[i];
      if (!object(row)) continue;
      const label = `tồn chi nhánh "${row.branch_id || '?'}/${row.product_id || `#${i + 1}`}"`;
      if (
        typeof row.branch_id === 'string' &&
        row.branch_id.trim() &&
        typeof row.product_id === 'string' &&
        row.product_id.trim()
      ) {
        const key = JSON.stringify([row.branch_id, row.product_id]);
        if (seenBranchInvKeys.has(key)) {
          throw new NghiepVuException(
            `Bản sao lưu vi phạm khóa chính bảng branch_inventory: trùng lặp ${label}.`,
            400,
            'INVALID_BACKUP_INVARIANT',
          );
        }
        seenBranchInvKeys.add(key);
      }
      checkNonNegativeInt64(row.stock_qty, label, 'tồn kho');
      checkNonNegativeInt64(row.damaged_stock_qty, label, 'tồn hỏng');
      checkNonNegativeDecimal(row.cost_price, label, 'giá vốn');
    }
  }
  if (Array.isArray(data.productBatches)) {
    for (let i = 0; i < data.productBatches.length; i++) {
      const row = data.productBatches[i];
      if (!object(row)) continue;
      const label = `lô "${row.batch_code || row.id || `#${i + 1}`}"`;
      if (
        Object.hasOwn(row, 'branch_id') &&
        (row.branch_id === null ||
          (row.branch_id !== undefined && (typeof row.branch_id !== 'string' || !row.branch_id.trim())))
      ) {
        throw new NghiepVuException(
          `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có mã chi nhánh (branch_id) không hợp lệ.`,
          400,
          'INVALID_BACKUP_INVARIANT',
        );
      }
      if (Object.hasOwn(row, 'initial_qty') && row.initial_qty === null) {
        throw new NghiepVuException(
          `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có số lượng nhập đầu (initial_qty) là NULL.`,
          400,
          'INVALID_BACKUP_INVARIANT',
        );
      }
      if (Object.hasOwn(row, 'qty_remaining') && row.qty_remaining === null) {
        throw new NghiepVuException(
          `Bản sao lưu vi phạm bất biến dữ liệu: ${label} có số lượng còn lại (qty_remaining) là NULL.`,
          400,
          'INVALID_BACKUP_INVARIANT',
        );
      }
      checkNonNegativeInt64(row.initial_qty, label, 'số lượng nhập đầu');
      checkNonNegativeInt64(row.qty_remaining, label, 'số lượng còn lại');
      checkNonNegativeDecimal(row.unit_cost, label, 'đơn giá lô');
    }
  }
  if (Array.isArray(data.customers)) {
    for (let i = 0; i < data.customers.length; i++) {
      const row = data.customers[i];
      if (!object(row)) continue;
      const label = `khách hàng "${row.name || row.id || `#${i + 1}`}"`;
      checkNonNegativeInt64(row.loyalty_points, label, 'số dư điểm');
    }
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
function digest({ digest: ignored, ...payload }) {
  return createHash('sha256')
    .update(JSON.stringify(canonical(payload)), 'utf8')
    .digest('hex');
}

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sensitiveKey =
  /(?:password|passwd|passphrase|secret|access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|^pin$|supervisor[_-]?pin|private[_-]?key)/i;
const unsafe =
  /(?:(?<![a-z0-9_])[a-z]:[\\/]|\\\\[^\\]+\\|-----BEGIN [\w ]*PRIVATE KEY|(?:postgres(?:ql)?|https?):\/\/[^/\s]+:[^/\s]+@|Bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:gh[pousr]_|github_pat_)\w+|(?:password|secret|api[_-]?key|token|pin)["']?\s*[:=]\s*["']?[^,\s}"]+)/i;
const runtimeKeys = [
  'DATABASE_URL',
  'GATEWAY_DATABASE_URL',
  'JWT_SECRET',
  'B2B_WEBHOOK_SECRET',
  'SUPPLIER_OPERATOR_PASSWORD',
  'POSTGRES_PASSWORD',
  'ERP_PASSWORD',
  'GATEWAY_PASSWORD',
];
function scrub(value) {
  if (typeof value !== 'string') return value;
  if (
    unsafe.test(value) ||
    (process.env.USERNAME?.length >= 4 &&
      value.toLowerCase().includes(process.env.USERNAME.toLowerCase())) ||
    runtimeKeys.some((k) => process.env[k] && value.includes(process.env[k]))
  )
    return '[redacted]';
  return value;
}

function safeText(column, value) {
  if (typeof value !== 'string') return value;
  if (column.endsWith('_json') || column === 'raw_body' || /^[\s]*[\[{]/.test(value)) {
    let changed = false;
    let parsed;
    try {
      parsed = JSON.parse(value, (k, v) => {
        const clean =
          sensitiveKey.test(k) || /^(?:token|pinHash|token_hash)$/i.test(k)
            ? '[redacted]'
            : scrub(v);
        if (v !== clean || scrub(k) !== k) changed = true;
        return clean;
      });
    } catch {
      valid(column !== 'raw_body', 'UNSAFE_BACKUP_CONTENT');
      return scrub(value);
    }
    // Rewriting the signed body would change its idempotency fingerprint.
    if (column === 'raw_body') {
      valid(!changed && scrub(value) === value, 'UNSAFE_BACKUP_CONTENT');
      return value;
    }
    if (changed)
      return scrub(JSON.stringify(parsed)) === '[redacted]' ? 'null' : JSON.stringify(parsed);
  }
  return scrub(value);
}

function normalize(type, v) {
  if (v === null) return null;
  switch (type) {
    case 'bool':
      return toBool01(v);
    case 'int8': {
      // Preserve full signed 64-bit BIGINT precision without rounding through JS Number.
      const big = parseExactInt64(v);
      if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) return big.toString();
      return Number(big);
    }
    case 'numeric':
      return toDecimalString(v);
    case 'date':
      return normalizeOptionalDate(v);
    case 'timestamptz': {
      if (v === '') return null;
      const iso = formatIsoTimestamp(v);
      const micro = /\.(\d{6})Z$/.exec(v);
      return micro && !micro[1].endsWith('000') ? iso.slice(0, -1) + micro[1].slice(3) + 'Z' : iso;
    }
    case 'text':
      valid(typeof v === 'string');
      return v;
    default:
      throw new Error('Unsupported backup type');
  }
}

function cleanRow(row, columns) {
  const result = {};
  for (const { name, type } of columns) {
    const value = normalize(type, row[name]);
    result[name] = type === 'text' ? safeText(name, value) : value;
  }
  if (sensitiveKey.test(result.ma_tham_so || '')) result.gia_tri = '[redacted]';
  return result;
}

function validateStructure(snapshot) {
  valid(object(snapshot));
  const legacy = snapshot.schemaVersion === version && !Object.hasOwn(snapshot, 'formatVersion');
  valid(legacy || (snapshot.schemaVersion === 'v2.0.0' && snapshot.formatVersion === 1) ||
    (snapshot.schemaVersion === current.schemaVersion && snapshot.formatVersion === current.formatVersion),
    'INVALID_BACKUP_VERSION');
  valid(
    typeof snapshot.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(snapshot.digest) &&
      digest(snapshot) === snapshot.digest,
    'INVALID_BACKUP_DIGEST',
  );
  const { data, counts, exportedAt } = snapshot;
  valid(Object.keys(snapshot).length === (legacy ? 8 : 9));
  valid(
    object(data) &&
      object(counts) &&
      object(snapshot.storeConfig) &&
      Array.isArray(snapshot.userStubs) &&
      typeof snapshot.exportedBy === 'string' &&
      typeof exportedAt === 'string' &&
      Number.isFinite(Date.parse(exportedAt)),
  );
  valid(
    Object.keys(data).length === tables.size && Object.keys(counts).length === tables.size,
    'INVALID_BACKUP_TABLE',
  );
  for (const key of tables.values()) {
    valid(
      Array.isArray(data[key]) && data[key].length === counts[key] && data[key].every(object),
      'INVALID_BACKUP_TABLE',
    );
  }
}

function validate(snapshot) {
  validateStructure(snapshot);
  validateBackupBalances(snapshot.data);
  validatePostgresBackupBranches(snapshot);
}

function validateRows(schema, data) {
  for (const { key, columns } of schema)
    for (const row of data[key]) {
      valid(
        Object.keys(row).length === columns.length &&
          columns.every((c) => Object.hasOwn(row, c.name)),
        'INVALID_BACKUP_COLUMN',
      );
      let normalized;
      try {
        normalized = cleanRow(row, columns);
      } catch {
        valid(false, 'INVALID_BACKUP_ROW');
      }
      valid(
        columns.every((c) => normalized[c.name] === row[c.name]),
        'INVALID_BACKUP_ROW',
      );
      if (key === 'supervisorOverrides')
        valid(/^disabled:[0-9a-f]{64}$/.test(row.token_hash), 'INVALID_BACKUP_ROW');
      if (key === 'b2bOutboxEvents')
        valid(
          row.lease_token === null &&
            row.lease_owner === (row.status === 'IN_PROGRESS' ? 'restored:' + row.event_id : null),
          'INVALID_BACKUP_ROW',
        );
    }
}

module.exports = {
  current, catalogs, upgrade, outboxFields,
  version,
  tables,
  digest,
  requireAdmin,
  valid,
  validate,
  validateStructure,
  validateRows,
  validateStockMovements,
  validateBackupBalances,
  inspectStockMovementRow,
  parseExactInt64,
  INT64_MIN,
  INT64_MAX,
  MIN_SAFE_BIGINT,
  MAX_SAFE_BIGINT,
  cleanRow,
  safeText,
  normalize,
};
