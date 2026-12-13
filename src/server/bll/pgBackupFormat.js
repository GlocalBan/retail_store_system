'use strict';

const { createHash } = require('node:crypto');
const { assertRule, ForbiddenException } = require('./errors');
const {
  toSafeInt,
  toDecimalString,
  toBool01,
  formatIsoTimestamp,
  normalizeOptionalDate,
} = require('../dal/pgCodecs');
const { BACKUP_TABLES } = require('./systemService');

const version = 'retailflow-postgres-v1';
const current = { formatVersion: 2, schemaVersion: 'v2.1.0' };
const outboxFields = ['delivery_id', 'replayed_by', 'replay_reason', 'replayed_at'];
const catalogs = {
  'v2.0.0': { erp: [64, 647, 46], gateway: [7, 49, 0] },
  'v2.1.0': { erp: [65, 664, 47], gateway: [8, 65, 0] },
};

function upgrade(snapshot) {
  validate(snapshot);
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

function valid(condition, code = 'INVALID_BACKUP_SCHEMA') {
  assertRule(condition, 'Bản sao PostgreSQL không hợp lệ.', 400, code);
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
      // Preserve BIGINT values outside JavaScript's exact integer range.
      if (typeof v === 'string' && /^-?\d+$/.test(v) && !Number.isSafeInteger(Number(v)))
        return BigInt(v).toString();
      return toSafeInt(v);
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

function validate(snapshot) {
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
  validateRows,
  cleanRow,
  safeText,
  normalize,
};
