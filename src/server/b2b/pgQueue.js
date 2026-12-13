'use strict';

const { randomUUID } = require('node:crypto');
const { withBranchScope } = require('../dal/pgBranchScope');
const { toSafeInt } = require('../dal/pgCodecs');
const { MAX_ATTEMPTS } = require('./transport');

// A blocked earlier event (even a dead letter) must not be overtaken by an
// invoice, ASN or revision of the same PO. SKIP LOCKED only skips queue heads.
const claimSql = `WITH due AS (
  SELECT q.event_id FROM b2b_outbox_events q
  WHERE q.partner_id=$2 AND (
    (q.status IN ('PENDING','RETRYING') AND q.next_attempt_at <= now() AND q.lease_until <= now())
    OR (q.status='IN_PROGRESS' AND q.lease_expires_at <= now())
  ) AND NOT EXISTS (
    SELECT 1 FROM b2b_outbox_events prev
    WHERE prev.branch_id=q.branch_id AND prev.partner_id=q.partner_id
      AND prev.correlation_id=q.correlation_id AND prev.status <> 'DELIVERED'
      AND (prev.created_at,prev.event_id) < (q.created_at,q.event_id)
  )
  ORDER BY q.created_at, q.event_id FOR UPDATE SKIP LOCKED LIMIT $1
)
UPDATE b2b_outbox_events q SET
  status=CASE WHEN attempts >= $5 THEN 'DEAD_LETTER' ELSE 'IN_PROGRESS' END,
  delivery_id=CASE WHEN attempts < $5 THEN gen_random_uuid()::text ELSE delivery_id END,
  lease_owner=CASE WHEN attempts < $5 THEN $3::text END,
  lease_expires_at=CASE WHEN attempts < $5 THEN now()+$4::int*interval '1 ms' END,
  last_error=CASE WHEN attempts >= $5 THEN 'LEASE_EXPIRED' ELSE last_error END,
  attempts=least(attempts+1,$5), lease_token=NULL, lease_until=to_timestamp(0)
FROM due WHERE q.event_id=due.event_id RETURNING q.*`;

async function claim(db, config, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new RangeError('Invalid batch size');
  const rows = await withBranchScope(db, { global: true }, async (tx) => {
    if (config.keyId) {
      const route = await tx.queryOne(
        'SELECT max_concurrency FROM b2b_connections WHERE supplier_code=$1 AND enabled AND active_key_id=$2 AND endpoint_url=$3 FOR UPDATE',
        [config.partnerId, config.keyId, config.target]);
      if (!route) return [];
      const used = await tx.queryOne(
        "SELECT count(*) AS n FROM b2b_outbox_events WHERE partner_id=$1 AND status='IN_PROGRESS' AND lease_expires_at>now()",
        [config.partnerId]);
      limit = Math.min(limit, Number(route.max_concurrency) - Number(used.n));
      if (limit <= 0) return [];
    }
    return tx.queryMany(claimSql, [
      limit,
      config.partnerId,
      randomUUID(),
      config.requestTimeoutMs + 5000,
      MAX_ATTEMPTS,
    ]);
  });
  return rows.filter((row) => row.status === 'IN_PROGRESS');
}

function outcome(attempts, retryMs, failure) {
  return {
    status: !failure ? 'DELIVERED' : attempts >= MAX_ATTEMPTS ? 'DEAD_LETTER' : 'RETRYING',
    delay: failure ? retryMs * 2 ** (attempts - 1) : 0,
  };
}

async function complete(db, config, row, failure) {
  const { status, delay } = outcome(toSafeInt(row.attempts), config.retryMs, failure);
  const result = await withBranchScope(db, { global: true }, (tx) =>
    tx.execute(
      `UPDATE b2b_outbox_events SET status=$1, last_error=$2,
      next_attempt_at=now()+$3::bigint*interval '1 ms',
      delivered_at=CASE WHEN $1='DELIVERED' THEN now() END,
      lease_owner=NULL, lease_expires_at=NULL
      WHERE event_id=$4 AND lease_owner=$5 AND partner_id=$6
        AND status='IN_PROGRESS' AND lease_expires_at > clock_timestamp()`,
      [status, failure ?? null, require('./connections').jitter(delay), row.event_id, row.lease_owner, config.partnerId],
    ),
  );
  return result.rowCount === 1;
}

module.exports = { claim, complete, outcome, claimSql };
