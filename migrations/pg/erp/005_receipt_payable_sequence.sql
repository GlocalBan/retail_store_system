-- Serialize the high-water scan with receipt/AP writes during upgrade.
LOCK TABLE supplier_payables IN SHARE ROW EXCLUSIVE MODE;
SELECT set_config('app.scope_mode', 'global', true);

CREATE SEQUENCE payable_doc_seq;
WITH historical AS (
  SELECT max(substring(id from '^CNCC([0-9]+)$')::bigint) AS high_water FROM supplier_payables
)
SELECT setval('payable_doc_seq', greatest(high_water, 1), coalesce(high_water > 0, false)) FROM historical;

CREATE UNIQUE INDEX supplier_payables_one_per_receipt ON supplier_payables(receipt_id)
  WHERE receipt_id IS NOT NULL;
CREATE INDEX audit_logs_pg_operation_replay ON audit_logs(entity_id)
  WHERE action = 'PG_OP_REPLAY';

SELECT set_config('app.scope_mode', '', true);
