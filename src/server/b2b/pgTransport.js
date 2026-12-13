'use strict';

const { randomUUID } = require('node:crypto');
const { B2bTransport } = require('./transport');
const { SCHEMA_VERSION, readBody, digest, verifyEnvelope } = require('./protocol');
const { assertRule } = require('../bll/errors');
const { withBranchScope } = require('../dal/pgBranchScope');
const { toSafeInt } = require('../dal/pgCodecs');
const { effective } = require('./connections');
const { claim, complete } = require('./pgQueue');

class PgTransport extends B2bTransport {
  async enqueue(tx, eventType, correlationId, payload, code = this.config?.partnerId) {
    const config = tx?.engine === 'postgres' && await effective(this, code, tx);
    assertRule(
      config?.outboundTypes.has(eventType) &&
        tx?.engine === 'postgres' &&
        !tx.close &&
        payload.branchId,
      'Cần giao dịch và cấu hình B2B.',
      409,
      'B2B_NOT_CONFIGURED',
    );
    const eventId = randomUUID();
    const event = {
      schemaVersion: SCHEMA_VERSION,
      eventId,
      eventType,
      correlationId,
      occurredAt: new Date(this.clock()).toISOString(),
      producer: config.producer,
      partnerId: config.partnerId,
      payload,
    };
    // Writers serialize by PO. Keep sub-millisecond insertion order even when a
    // single transaction emits both a GRN and a debit note.
    await tx.execute(
      `INSERT INTO b2b_outbox_events
      (event_id, branch_id, partner_id, idempotency_key, correlation_id, event_type, raw_body, next_attempt_at, created_at)
      SELECT $1,$2,$3,$1,$4,$5,$6,now(),greatest(clock_timestamp(),max(created_at)+interval '1 microsecond')
      FROM b2b_outbox_events WHERE branch_id=$2 AND partner_id=$3 AND correlation_id=$4`,
      [eventId, payload.branchId, event.partnerId, correlationId, eventType, JSON.stringify(event)],
    );
    return eventId;
  }

  async receive(req) {
    const raw = await readBody(req);
    const event = verifyEnvelope(req.headers, raw, await effective(this, req.headers['x-b2b-partner-id']), this.clock());
    const key = [event.partnerId, event.eventId];
    const fingerprint = digest(raw);
    return withBranchScope(this.db, { branchId: event.payload.branchId }, async (tx) => {
      const inserted = await tx.queryOne(
        `INSERT INTO b2b_inbox_events
        (partner_id,idempotency_key,event_id,branch_id,correlation_id,event_type,body_digest,received_at)
        VALUES ($1,$2,$2,$3,$4,$5,$6,now()) ON CONFLICT DO NOTHING RETURNING event_id`,
        [...key, event.payload.branchId, event.correlationId, event.eventType, fingerprint],
      );
      if (inserted) await this.applyEvent(event, tx);
      else {
        const previous = await tx.queryOne(
          `SELECT body_digest FROM b2b_inbox_events
          WHERE partner_id=$1 AND idempotency_key=$2 AND event_id=$2`,
          key,
        );
        assertRule(
          previous?.body_digest === fingerprint,
          'Khóa B2B đã được dùng cho nội dung khác.',
          409,
          'B2B_IDEMPOTENCY_CONFLICT',
        );
      }
      return { eventId: event.eventId, duplicate: !inserted };
    });
  }

  async list(branch = null, tx = this.db) {
    const rows = await tx.queryMany(
      `SELECT event_id AS "eventId", branch_id AS "branchId",
      partner_id AS "partnerId", delivery_id AS "deliveryId", replayed_by AS "replayedBy",
      replay_reason AS "replayReason", replayed_at AS "replayedAt", event_type AS "eventType", correlation_id AS "correlationId", status, attempts,
      created_at AS "createdAt", delivered_at AS "deliveredAt", last_error AS "lastError"
      FROM b2b_outbox_events WHERE ($1::text IS NULL OR branch_id=$1) AND ($1 IS NOT NULL OR partner_id=$2)
      ORDER BY created_at DESC, event_id DESC LIMIT 100`,
      [branch, this.config?.partnerId],
    );
    return rows.map((row) => ({ ...row, attempts: toSafeInt(row.attempts) }));
  }

  async replay(id, branch = null, tx = this.db, { actor = 'operator', reason = 'Manual replay' } = {}) {
    const result = await tx.execute(
      `UPDATE b2b_outbox_events SET status='PENDING',attempts=0,
      next_attempt_at=now(),lease_until=to_timestamp(0),lease_token=NULL,last_error=NULL,
      replayed_by=$4,replay_reason=$5,replayed_at=now()
      WHERE event_id=$1 AND status='DEAD_LETTER' AND (partner_id=$2 OR
      ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM b2b_connections c WHERE c.supplier_code=partner_id AND c.enabled)))
      AND ($3::text IS NULL OR branch_id=$3)`,
      [id, this.config?.partnerId, branch, actor, reason],
    );
    assertRule(
      result.rowCount === 1,
      'Không tìm thấy sự kiện B2B chờ gửi lại.',
      409,
      'B2B_REPLAY_NOT_AVAILABLE',
    );
  }

  async deliverPartner(config, limit) {
    const rows = await claim(this.db, config, limit);
    const deliveries = await Promise.allSettled(
      rows.map(async (row) => {
        const failure = await this.dispatch(row, this.clock(), config);
        const completed = await complete(this.db, config, row, failure);
        if (completed) this.recordResult(config, failure);
        return { eventId: row.event_id, completed };
      }),
    );
    const failed = deliveries.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return deliveries.map((result) => result.value);
  }

}

module.exports = { PgTransport };
