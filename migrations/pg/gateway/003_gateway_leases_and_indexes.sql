-- Keep legacy lease fields for pre-upgrade snapshots. New claims use a fresh
-- owner per attempt, including when the same process recovers its own work.
ALTER TABLE b2b_outbox_events
  ADD COLUMN lease_owner text,
  ADD COLUMN lease_expires_at timestamptz,
  DROP CONSTRAINT b2b_outbox_events_status_check,
  ADD CONSTRAINT b2b_outbox_events_status_check
    CHECK (status IN ('PENDING','RETRYING','IN_PROGRESS','DELIVERED','DEAD_LETTER')),
  ADD CONSTRAINT b2b_active_lease CHECK (
    (status = 'IN_PROGRESS' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (status <> 'IN_PROGRESS' AND lease_owner IS NULL AND lease_expires_at IS NULL)
  );

CREATE INDEX idx_b2b_due ON b2b_outbox_events(partner_id, next_attempt_at, created_at, event_id)
  WHERE status IN ('PENDING','RETRYING');
CREATE INDEX idx_b2b_expired ON b2b_outbox_events(partner_id, lease_expires_at)
  WHERE status = 'IN_PROGRESS';
CREATE INDEX idx_b2b_predecessor ON b2b_outbox_events(branch_id, partner_id, correlation_id, created_at, event_id)
  WHERE status <> 'DELIVERED';
