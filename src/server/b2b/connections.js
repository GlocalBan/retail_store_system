'use strict';

const { assertRule } = require('../bll/errors');
const { TOKEN, transportConfig } = require('./protocol');
const { resolveTarget } = require('./outbound');

function manager({ user, permissions }) {
  assertRule(user?.is_hq && (user.role_code === 'ADMIN' ||
    (user.role_code === 'MANAGER' && permissions.includes('SUPPLIER_MANAGE'))), 'Cần quyền quản lý trụ sở.', 403);
}

function profile(worker, row) {
  return {
    ...transportConfig(worker.config?.producer ?? 'retailflow-erp', {
      partnerId: row.supplier_code, url: row.endpoint_url, secret: row.active_secret,
      requestTimeoutMs: Number(row.timeout_ms), allowedOrigins: worker.config?.allowedOrigins,
      retryMs: worker.config?.retryMs,
    }),
    keyId: row.active_key_id, graceId: row.grace_key_id, graceSecret: row.grace_secret,
    graceUntil: new Date(row.grace_expires_at).getTime(), concurrency: Number(row.max_concurrency),
    threshold: Number(row.failure_threshold), cooldown: Number(row.cooldown_ms),
  };
}

function effective(worker, code, db = worker.db) {
  const fallback = worker.config;
  if (typeof code !== 'string' || !TOKEN.test(code) || (fallback?.producer === 'supplier-gateway' && code !== fallback.partnerId)) return null;
  const choose = row => row ? (row.enabled ? profile(worker, row) : null) :
    (fallback?.partnerId === code ? fallback : null);
  const sql = 'SELECT * FROM b2b_connections WHERE supplier_code=';
  if (db.queryOne) return db.queryOne(sql + '$1', [code]).then(choose);
  return choose(db.prepare?.(sql + '?').get(code));
}

async function profiles(worker, db = worker.db) {
  const sql = 'SELECT * FROM b2b_connections ORDER BY supplier_code';
  const rows = db.queryMany ? await db.queryMany(sql) : db.prepare(sql).all();
  const base = worker.config;
  const configs = rows.filter(r => r.enabled &&
    (base?.producer !== 'supplier-gateway' || r.supplier_code === base.partnerId)).map(r => profile(worker, r));
  if (base && !rows.some(r => r.supplier_code === base.partnerId)) configs.push(base);
  return configs;
}

async function validateProfile(worker, code, input) {
  assertRule(input && typeof input === 'object' && !Array.isArray(input), 'Thiếu cấu hình.', 400);
  const token = s => typeof s === 'string' && TOKEN.test(s);
  const key = s => typeof s === 'string' && !s.includes('\0') && Buffer.byteLength(s) >= 32 && Buffer.byteLength(s) <= 512;
  const check = ok => assertRule(ok, 'Cấu hình kết nối B2B không hợp lệ.', 400, 'B2B_INVALID_CONFIG');
  const number = (value, min, max) => {
    check(Number.isSafeInteger(value) && value >= min && value <= max);
    return value;
  };
  check(token(code) && token(input.activeKeyId) && key(input.activeSecret) &&
    typeof input.endpointUrl === 'string' && typeof input.enabled === 'boolean');
  const row = {
    supplier_code: code, endpoint_url: input.endpointUrl, enabled: input.enabled,
    timeout_ms: number(input.timeoutMs ?? 4000, 200, 30000),
    max_concurrency: number(input.maxConcurrency ?? 1, 1, 16),
    active_key_id: input.activeKeyId, active_secret: input.activeSecret,
    grace_key_id: null, grace_secret: null, grace_expires_at: null,
    failure_threshold: number(input.failureThreshold ?? 3, 1, 100),
    cooldown_ms: number(input.cooldownMs ?? 30000, 1000, 3600000),
  };
  if ([input.graceKeyId, input.graceSecret, input.graceExpiresAt].some(v => v != null)) {
    check(token(input.graceKeyId) && input.graceKeyId !== input.activeKeyId &&
      key(input.graceSecret) && input.graceSecret !== input.activeSecret &&
      typeof input.graceExpiresAt === 'string' && Date.parse(input.graceExpiresAt) > worker.clock());
    row.grace_key_id = input.graceKeyId;
    row.grace_secret = input.graceSecret;
    row.grace_expires_at = new Date(input.graceExpiresAt).toISOString();
  }
  const config = profile(worker, row);
  try {
    await resolveTarget(config, AbortSignal.timeout(config.requestTimeoutMs), worker.lookup);
  } catch {
    check(false);
  }
  row.endpoint_url = config.target;
  return row;
}

function masked(row) {
  return {
    supplierCode: row.supplier_code, endpointUrl: row.endpoint_url, enabled: Boolean(row.enabled),
    timeoutMs: Number(row.timeout_ms), maxConcurrency: Number(row.max_concurrency),
    activeKeyId: row.active_key_id, graceKeyId: row.grace_key_id, graceExpiresAt: row.grace_expires_at,
    failureThreshold: Number(row.failure_threshold), cooldownMs: Number(row.cooldown_ms),
  };
}

async function saveProfile(db, row) {
  const fields = Object.keys(row);
  const values = Object.values(row);
  const sql = 'INSERT INTO b2b_connections (' + fields.join(',') + ') VALUES (' +
    fields.map((_, i) => db.queryOne ? '$' + (i + 1) : '?').join(',') +
    ') ON CONFLICT(supplier_code) DO UPDATE SET ' +
    fields.slice(1).map(k => k + '=excluded.' + k).join(',');
  if (db.queryOne) await db.execute(sql, values);
  else db.prepare(sql).run(...values.map(v => typeof v === 'boolean' ? Number(v) : v));
  return masked(row);
}

async function status(worker, db, branch) {
  const all = (sql, args = []) => db.queryMany ? db.queryMany(sql, args) : db.prepare(sql.replaceAll('$1', '?')).all(...args);
  const rows = await all('SELECT * FROM b2b_connections ORDER BY supplier_code');
  const counts = await all(`SELECT partner_id, status, count(*) AS n FROM b2b_outbox_events
    WHERE branch_id=$1 GROUP BY partner_id, status`, [branch]);
  const items = rows.map(masked);
  const code = worker.config?.partnerId;
  if (code && !items.some(i => i.supplierCode === code))
    items.push({ supplierCode: code, enabled: true, source: 'env' });
  for (const item of items) {
    const state = worker.circuits.get(item.supplierCode);
    item.circuit = state?.mode ?? 'CLOSED';
    item.failures = state?.failures ?? 0;
    item.queue = item.deadLetter = item.delivered = 0;
    for (const row of counts.filter(r => r.partner_id === item.supplierCode)) {
      const name = row.status === 'DEAD_LETTER' ? 'deadLetter' : row.status === 'DELIVERED' ? 'delivered' : 'queue';
      item[name] += Number(row.n);
    }
  }
  return { items };
}

function jitter(delay, random = Math.random) {
  return Math.round(delay * (0.8 + random() * 0.2));
}

function replayAudit(actor, input) {
  const reason = input?.reason ?? 'Gửi lại thủ công';
  assertRule(typeof reason === 'string' && reason.trim() && reason.length <= 300, 'Lý do gửi lại không hợp lệ.', 400);
  return { actor: actor.id, reason: reason.trim() };
}

module.exports = { manager, effective, profiles, validateProfile, saveProfile, status, jitter, replayAudit };
