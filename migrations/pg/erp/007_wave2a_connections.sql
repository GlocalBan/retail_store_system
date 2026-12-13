-- Operational partner credentials are independent of the ERP restore graph.
CREATE TABLE b2b_connections (
  supplier_code text PRIMARY KEY,
  endpoint_url text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  timeout_ms bigint NOT NULL DEFAULT 4000 CHECK (timeout_ms BETWEEN 200 AND 30000),
  max_concurrency bigint NOT NULL DEFAULT 1 CHECK (max_concurrency BETWEEN 1 AND 16),
  active_key_id text NOT NULL,
  active_secret text NOT NULL CHECK (octet_length(active_secret) >= 32),
  grace_key_id text, grace_secret text, grace_expires_at timestamptz,
  failure_threshold bigint NOT NULL DEFAULT 3 CHECK (failure_threshold BETWEEN 1 AND 100),
  cooldown_ms bigint NOT NULL DEFAULT 30000 CHECK (cooldown_ms BETWEEN 1000 AND 3600000),
  CHECK ((grace_key_id IS NULL AND grace_secret IS NULL AND grace_expires_at IS NULL) OR
    (grace_key_id IS NOT NULL AND grace_key_id <> active_key_id AND grace_secret IS NOT NULL
     AND octet_length(grace_secret) >= 32 AND grace_expires_at IS NOT NULL))
);
ALTER TABLE b2b_outbox_events
  ADD COLUMN delivery_id text,
  ADD COLUMN replayed_by text,
  ADD COLUMN replay_reason text,
  ADD COLUMN replayed_at timestamptz;

-- Limited to the single subject selected by the HQ admin assignment transaction.
CREATE POLICY assignment_read ON users FOR SELECT
  USING (id = nullif(current_setting('app.assignment_target', true), ''));
CREATE POLICY assignment_move ON users FOR UPDATE
  USING (id = nullif(current_setting('app.assignment_target', true), ''))
  WITH CHECK (id = nullif(current_setting('app.assignment_target', true), ''));
CREATE POLICY assignment_shift ON cashier_shifts FOR SELECT
  USING (cashier_id = nullif(current_setting('app.assignment_target', true), '') AND status='DangMo');
