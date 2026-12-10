-- The migrator holds the ERP migration lock. Exclude concurrent legacy inserts
-- while discovering the high-water marks, including documents from other branches.
LOCK TABLE orders, returns, stock_transfers, purchase_receipts, cashier_shifts IN SHARE ROW EXCLUSIVE MODE;
SELECT set_config('app.scope_mode', 'global', true);

CREATE UNIQUE INDEX cashier_shifts_one_open_per_cashier ON cashier_shifts(cashier_id) WHERE status = 'DangMo';
-- The unique order idempotency and offline receipt indexes already exist in 002.

DO $migration$
DECLARE
  doc record;
  high_water bigint;
  policy record;
BEGIN
  FOR doc IN SELECT * FROM (VALUES
    ('orders', 'HD', 'order_doc_seq'),
    ('returns', 'TH', 'return_doc_seq'),
    ('stock_transfers', 'STO-', 'transfer_doc_seq'),
    ('purchase_receipts', 'GRN', 'receipt_doc_seq'),
    ('cashier_shifts', 'CA', 'shift_doc_seq')
  ) AS documents(relation_name, prefix, sequence_name)
  LOOP
    EXECUTE format('CREATE SEQUENCE %I', doc.sequence_name);
    EXECUTE format('SELECT max(substring(id from %L)::bigint) FROM %I',
      '^' || doc.prefix || '([0-9]+)$', doc.relation_name) INTO high_water;
    PERFORM setval(doc.sequence_name::regclass, greatest(high_water, 1), coalesce(high_water > 0, false));
  END LOOP;

  -- Preserve each existing parent/branch predicate as the explicit write check.
  FOR policy IN SELECT tablename, qual FROM pg_policies
    WHERE schemaname=current_schema() AND policyname='branch_access' AND cmd='ALL'
  LOOP
    EXECUTE format('ALTER POLICY branch_access ON %I WITH CHECK (%s)', policy.tablename, policy.qual);
  END LOOP;
END
$migration$;
SELECT set_config('app.scope_mode', '', true);
