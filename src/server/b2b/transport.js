'use strict';

const { resolveTarget, sendWebhook } = require('./outbound');

const { randomUUID } = require('node:crypto');
const { withTransaction } = require('../dal/dbAdapter.js');
const { assertRule } = require('../bll/errors.js');
const { SCHEMA_VERSION, digest, signedHeaders, verifyEnvelope, readBody } = require('./protocol.js');

const { effective, profiles, jitter } = require('./connections');
const MAX_ATTEMPTS = 5;

function createTransportTables(db, ensureColumn) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS b2b_outbox_events (
      event_id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      raw_body TEXT NOT NULL CHECK (json_valid(raw_body)),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RETRYING','DELIVERED','DEAD_LETTER')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
      next_attempt_at INTEGER NOT NULL,
      lease_until INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      last_error TEXT,
      UNIQUE (partner_id, idempotency_key)
    );
CREATE TABLE IF NOT EXISTS b2b_connections (
  supplier_code text PRIMARY KEY,
  endpoint_url text NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  timeout_ms INTEGER NOT NULL DEFAULT 4000 CHECK (timeout_ms BETWEEN 200 AND 30000),
  max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency BETWEEN 1 AND 16),
  active_key_id text NOT NULL,
  active_secret text NOT NULL CHECK (length(CAST(active_secret AS BLOB)) >= 32),
  grace_key_id text, grace_secret text, grace_expires_at TEXT,
  failure_threshold INTEGER NOT NULL DEFAULT 3 CHECK (failure_threshold BETWEEN 1 AND 100),
  cooldown_ms INTEGER NOT NULL DEFAULT 30000 CHECK (cooldown_ms BETWEEN 1000 AND 3600000),
  CHECK ((grace_key_id IS NULL AND grace_secret IS NULL AND grace_expires_at IS NULL) OR
    (grace_key_id IS NOT NULL AND grace_key_id <> active_key_id AND grace_secret IS NOT NULL
     AND length(CAST(grace_secret AS BLOB)) >= 32 AND grace_expires_at IS NOT NULL))
);
  `);
  const columns = db.prepare('PRAGMA table_info(b2b_outbox_events)').all();
  ensureColumn ??= (table, name) => {
    if (!columns.some(c => c.name === name)) db.exec('ALTER TABLE b2b_outbox_events ADD COLUMN ' + name + ' TEXT');
  };
  for (const name of ['delivery_id','replayed_by','replay_reason','replayed_at'])
    ensureColumn('b2b_outbox_events', name, 'TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_b2b_outbox_ready ON b2b_outbox_events(partner_id, status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_b2b_outbox_correlation ON b2b_outbox_events(branch_id, partner_id, correlation_id);
    CREATE TABLE IF NOT EXISTS b2b_inbox_events (
      partner_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      body_digest TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (partner_id, idempotency_key),
      UNIQUE (partner_id, event_id)
    );
  `);
}

class B2bTransport {
  constructor(db, config, applyEvent, { clock = Date.now, send = sendWebhook, lookup } = {}) {
    this.circuits = new Map();
    this.db = db;
    this.config = config;
    this.applyEvent = applyEvent;
    this.clock = clock;
    this.send = send;
    this.lookup = lookup;
  }

  enqueue(eventType, correlationId, payload, code = this.config?.partnerId) {
    const config = effective(this, code);
    assertRule(config?.outboundTypes.has(eventType) && this.db.isTransaction && payload.branchId,
      'Không thể ghi sự kiện B2B ngoài giao dịch hoặc thiếu cấu hình.', 409, 'B2B_NOT_CONFIGURED');
    const eventId = randomUUID();
    const now = this.clock();
    const event = { schemaVersion: SCHEMA_VERSION, eventId, eventType, correlationId,
      occurredAt: new Date(now).toISOString(), producer: config.producer, partnerId: config.partnerId, payload };
    this.db.prepare(`INSERT INTO b2b_outbox_events
      (event_id, branch_id, partner_id, idempotency_key, correlation_id, event_type, raw_body, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, payload.branchId, event.partnerId, eventId, correlationId,
      eventType, JSON.stringify(event), now, event.occurredAt);
    return eventId;
  }

  async receive(req) {
    const raw = await readBody(req);
    const event = verifyEnvelope(req.headers, raw, await effective(this, req.headers['x-b2b-partner-id']), this.clock());
    const fingerprint = digest(raw);
    return withTransaction(this.db, () => {
      const previous = this.db.prepare(`SELECT body_digest FROM b2b_inbox_events
        WHERE partner_id = ? AND idempotency_key = ?`).get(event.partnerId, event.eventId);
      if (previous) {
        assertRule(previous.body_digest === fingerprint, 'Khóa B2B đã được dùng cho nội dung khác.',
          409, 'B2B_IDEMPOTENCY_CONFLICT');
        return { eventId: event.eventId, duplicate: true };
      }
      this.applyEvent(event);
      this.db.prepare(`INSERT INTO b2b_inbox_events
        (partner_id, idempotency_key, branch_id, correlation_id, event_id, event_type, body_digest, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(event.partnerId, event.eventId, event.payload.branchId, event.correlationId,
        event.eventId, event.eventType, fingerprint, new Date(this.clock()).toISOString());
      return { eventId: event.eventId, duplicate: false };
    });
  }

  list(branchId = null) {
    return this.db.prepare(`SELECT event_id AS eventId, branch_id AS branchId, event_type AS eventType,
      correlation_id AS correlationId, status, attempts, created_at AS createdAt, delivered_at AS deliveredAt,
      partner_id AS partnerId, delivery_id AS deliveryId, replayed_by AS replayedBy,
      replay_reason AS replayReason, replayed_at AS replayedAt, last_error AS lastError FROM b2b_outbox_events WHERE (? IS NULL OR branch_id = ?)
      ORDER BY rowid DESC LIMIT 100`).all(branchId, branchId);
  }

  replay(id, branchId = null, { actor = 'operator', reason = 'Manual replay' } = {}) {
    const result = this.db.prepare(`UPDATE b2b_outbox_events SET status = 'PENDING', attempts = 0,
      next_attempt_at = ?, lease_until = 0, lease_token = NULL, last_error = NULL,
      replayed_by = ?, replay_reason = ?, replayed_at = ?
      WHERE event_id = ? AND status = 'DEAD_LETTER' AND
        (partner_id = ? OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM b2b_connections c WHERE c.supplier_code=partner_id AND c.enabled)))
        AND (? IS NULL OR branch_id = ?)`)
      .run(this.clock(), actor, reason, new Date(this.clock()).toISOString(), id, this.config?.partnerId ?? '', branchId, branchId, branchId);
    assertRule(result.changes === 1, 'Không tìm thấy sự kiện B2B chờ gửi lại.', 409, 'B2B_REPLAY_NOT_AVAILABLE');
  }

  async deliverOne() {
    return (await this.deliverBatch(1)).length > 0;
  }

  async deliverBatch(limit, background = false) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid batch size');
    const configs = await profiles(this);
    const results = await Promise.allSettled(configs.map(async config => {
      if (!config.keyId) return this.deliverPartner(config, background ? 1 : limit);
      let state = this.circuits.get(config.partnerId);
      if (!state) {
        state = { mode: 'CLOSED', failures: 0, busy: false };
        this.circuits.set(config.partnerId, state);
      }
      if (state.busy || (state.mode === 'OPEN' && this.clock() < state.retryAt)) return [];
      if (state.mode === 'OPEN') state.mode = 'HALF_OPEN';
      state.busy = true;
      try {
        const count = state.mode === 'HALF_OPEN' ? 1 : Math.min(limit, config.concurrency);
        return await this.deliverPartner(config, count);
      } finally {
        state.busy = false;
      }
    }));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    return results.flatMap(r => r.value);
  }

  recordResult(config, failure) {
    const state = this.circuits.get(config.partnerId);
    if (!state) return;
    if (!failure) {
      state.failures = 0;
      state.mode = 'CLOSED';
    } else if (++state.failures >= config.threshold || state.mode === 'HALF_OPEN') {
      state.mode = 'OPEN';
      state.retryAt = this.clock() + config.cooldown;
    }
  }

  async deliverPartner(config, limit) {
    const rows = await Promise.all(Array.from({ length: limit }, () => this.deliverRow(config)));
    return rows.filter(Boolean);
  }

  async deliverRow(config) {
    const now = this.clock();
    const lease = randomUUID();
    const row = this.db.prepare(`UPDATE b2b_outbox_events SET lease_until = ?, lease_token = ?, delivery_id = ?
      WHERE rowid = (SELECT rowid FROM b2b_outbox_events next
        WHERE partner_id = ? AND status IN ('PENDING','RETRYING') AND next_attempt_at <= ? AND lease_until <= ?
          AND NOT EXISTS (SELECT 1 FROM b2b_outbox_events earlier WHERE earlier.rowid < next.rowid
            AND earlier.branch_id = next.branch_id AND earlier.partner_id = next.partner_id
            AND earlier.correlation_id = next.correlation_id AND earlier.status != 'DELIVERED')
          AND (SELECT count(*) FROM b2b_outbox_events live WHERE live.partner_id = next.partner_id AND live.lease_until > ?) < ?
        ORDER BY rowid LIMIT 1) RETURNING *`).get(now + config.requestTimeoutMs + 5000, lease, randomUUID(), config.partnerId, now, now, now, config.concurrency ?? 100);
    if (!row) return false;
    const failure = await this.dispatch(row, now, config);
    const attempts = row.attempts + 1;
    const status = !failure ? 'DELIVERED' : attempts >= MAX_ATTEMPTS ? 'DEAD_LETTER' : 'RETRYING';
    const finishedAt = this.clock();
    this.db.prepare(`UPDATE b2b_outbox_events SET status = ?, attempts = ?, next_attempt_at = ?,
      delivered_at = ?, last_error = ?, lease_until = 0, lease_token = NULL WHERE event_id = ? AND lease_token = ?`)
      .run(status, attempts, finishedAt + jitter(config.retryMs * 2 ** (attempts - 1)),
        failure ? null : new Date(finishedAt).toISOString(), failure ?? null, row.event_id, lease);
    this.recordResult(config, failure);
    return { eventId: row.event_id };
  }

  async dispatch(row, now = this.clock(), config = this.config) {
    let failure;
    try {
      const event = JSON.parse(row.raw_body);
      const signal = AbortSignal.timeout(config.requestTimeoutMs);
      const address = await resolveTarget(config, signal, this.lookup);
      signal.throwIfAborted();
      const response = await this.send(config.target, {
        method: 'POST', redirect: 'error', signal,
        headers: signedHeaders(event, row.raw_body, config.secret, now, config.keyId, row.delivery_id ?? randomUUID()), body: row.raw_body,
      }, address);
      if (!response.ok) {
        failure = `HTTP_${response.status}`;
      } else {
        const ack = await response.json();
        if (ack?.eventId !== row.event_id) failure = 'INVALID_ACK';
      }
      if (response.body && !response.bodyUsed) await response.body.cancel();
    } catch {
      failure = 'DELIVERY_UNAVAILABLE';
    }
    return failure;
  }

  start() {
    if (this.timer) return;
    this.lastTick = this.clock();
    this.timer = setInterval(() => {
      this.lastTick = this.clock();
      if (this.pending) return;
      this.pending = this.deliverBatch(16, true)
        .then(() => { this.lastWorkerError = false; }, () => { this.lastWorkerError = true; })
        .finally(() => { this.pending = null; });
    }, this.config?.intervalMs ?? 1000);
    this.timer.unref();
  }

  workerHealthy() {
    return (!this.config && !this.timer) || Boolean(this.timer && !this.lastWorkerError && this.clock() - this.lastTick <= (this.config?.intervalMs ?? 1000) * 5);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    await this.pending;
  }
}

module.exports = { MAX_ATTEMPTS, B2bTransport, createTransportTables };
