'use strict';

const { resolveTarget, sendWebhook } = require('./outbound');

const { randomUUID } = require('node:crypto');
const { withTransaction } = require('../dal/dbAdapter.js');
const { assertRule } = require('../bll/errors.js');
const { SCHEMA_VERSION, digest, signedHeaders, verifyEnvelope, readBody } = require('./protocol.js');

const MAX_ATTEMPTS = 5;

function createTransportTables(db) {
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
    this.db = db;
    this.config = config;
    this.applyEvent = applyEvent;
    this.clock = clock;
    this.send = send;
    this.lookup = lookup;
  }

  enqueue(eventType, correlationId, payload) {
    assertRule(this.config?.outboundTypes.has(eventType) && this.db.isTransaction && payload.branchId,
      'Không thể ghi sự kiện B2B ngoài giao dịch hoặc thiếu cấu hình.', 409, 'B2B_NOT_CONFIGURED');
    const eventId = randomUUID();
    const now = this.clock();
    const event = { schemaVersion: SCHEMA_VERSION, eventId, eventType, correlationId,
      occurredAt: new Date(now).toISOString(), producer: this.config.producer, partnerId: this.config.partnerId, payload };
    this.db.prepare(`INSERT INTO b2b_outbox_events
      (event_id, branch_id, partner_id, idempotency_key, correlation_id, event_type, raw_body, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, payload.branchId, event.partnerId, eventId, correlationId,
      eventType, JSON.stringify(event), now, event.occurredAt);
    return eventId;
  }

  async receive(req) {
    const raw = await readBody(req);
    const event = verifyEnvelope(req.headers, raw, this.config, this.clock());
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
      last_error AS lastError FROM b2b_outbox_events WHERE (? IS NULL OR branch_id = ?)
      ORDER BY rowid DESC LIMIT 100`).all(branchId, branchId);
  }

  replay(id, branchId = null) {
    const result = this.db.prepare(`UPDATE b2b_outbox_events SET status = 'PENDING', attempts = 0,
      next_attempt_at = ?, lease_until = 0, lease_token = NULL, last_error = NULL
      WHERE event_id = ? AND status = 'DEAD_LETTER' AND partner_id = ? AND (? IS NULL OR branch_id = ?)`)
      .run(this.clock(), id, this.config?.partnerId ?? '', branchId, branchId);
    assertRule(result.changes === 1, 'Không tìm thấy sự kiện B2B chờ gửi lại.', 409, 'B2B_REPLAY_NOT_AVAILABLE');
  }

  async deliverOne() {
    if (!this.config) return false;
    const now = this.clock();
    const lease = randomUUID();
    const row = this.db.prepare(`UPDATE b2b_outbox_events SET lease_until = ?, lease_token = ?
      WHERE rowid = (SELECT rowid FROM b2b_outbox_events next
        WHERE partner_id = ? AND status IN ('PENDING','RETRYING') AND next_attempt_at <= ? AND lease_until <= ?
          AND NOT EXISTS (SELECT 1 FROM b2b_outbox_events earlier WHERE earlier.rowid < next.rowid
            AND earlier.branch_id = next.branch_id AND earlier.partner_id = next.partner_id
            AND earlier.correlation_id = next.correlation_id AND earlier.status != 'DELIVERED')
        ORDER BY rowid LIMIT 1) RETURNING *`).get(now + this.config.requestTimeoutMs + 5000, lease, this.config.partnerId, now, now);
    if (!row) return false;
    const failure = await this.dispatch(row, now);
    const attempts = row.attempts + 1;
    const status = !failure ? 'DELIVERED' : attempts >= MAX_ATTEMPTS ? 'DEAD_LETTER' : 'RETRYING';
    const finishedAt = this.clock();
    this.db.prepare(`UPDATE b2b_outbox_events SET status = ?, attempts = ?, next_attempt_at = ?,
      delivered_at = ?, last_error = ?, lease_until = 0, lease_token = NULL WHERE event_id = ? AND lease_token = ?`)
      .run(status, attempts, finishedAt + this.config.retryMs * 2 ** (attempts - 1),
        failure ? null : new Date(finishedAt).toISOString(), failure ?? null, row.event_id, lease);
    return true;
  }

  async dispatch(row, now = this.clock()) {
    let failure;
    try {
      const event = JSON.parse(row.raw_body);
      const signal = AbortSignal.timeout(this.config.requestTimeoutMs);
      const address = await resolveTarget(this.config, signal, this.lookup);
      signal.throwIfAborted();
      const response = await this.send(this.config.target, {
        method: 'POST', redirect: 'error', signal,
        headers: signedHeaders(event, row.raw_body, this.config.secret, now), body: row.raw_body,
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
    if (!this.config || this.timer) return;
    this.lastTick = this.clock();
    this.timer = setInterval(() => {
      this.lastTick = this.clock();
      if (this.pending) return;
      this.pending = this.deliverOne()
        .then(() => { this.lastWorkerError = false; }, () => { this.lastWorkerError = true; })
        .finally(() => { this.pending = null; });
    }, this.config.intervalMs);
    this.timer.unref();
  }

  workerHealthy() {
    return !this.config || Boolean(this.timer && !this.lastWorkerError && this.clock() - this.lastTick <= this.config.intervalMs * 5);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    await this.pending;
  }
}

module.exports = { MAX_ATTEMPTS, B2bTransport, createTransportTables };
