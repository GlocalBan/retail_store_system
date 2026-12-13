-- Existing immutable events have no trustworthy store attribution.
ALTER TABLE audit_logs ADD COLUMN branch_id text;
ALTER TABLE audit_logs ALTER COLUMN branch_id SET DEFAULT rf_branch_id();
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_logs FOR SELECT
  USING (rf_global_scope() OR branch_id = rf_branch_id());
CREATE POLICY audit_write ON audit_logs FOR INSERT
  WITH CHECK (rf_global_scope() OR branch_id IS NOT DISTINCT FROM rf_branch_id());
-- The application sets only previously authorized order IDs or branch-bound replay hashes.
CREATE POLICY legacy_receipt ON audit_logs FOR SELECT
  USING (branch_id IS NULL AND rf_branch_id() IS NOT NULL
    AND action IN ('POS_IDEMPOTENT_RESPONSE','PG_OP_REPLAY')
    AND nullif(current_setting('app.legacy_receipts',true),'')::jsonb ? entity_id);
CREATE INDEX idx_audit_branch_time ON audit_logs(branch_id, created_at DESC, id DESC);
