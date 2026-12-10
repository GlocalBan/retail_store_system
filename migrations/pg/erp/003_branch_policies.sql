-- Parent lookups inherit the parent's forced policy. USING also supplies WITH CHECK.
CREATE FUNCTION rf_branch_id() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_branch_id', true), '')
$$;
CREATE FUNCTION rf_global_scope() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('app.scope_mode', true) = 'global'
$$;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON users
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE branch_suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON branch_suppliers
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE product_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON product_batches
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE batch_writeoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE batch_writeoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON batch_writeoffs
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE batch_writeoff_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE batch_writeoff_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON batch_writeoff_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM batch_writeoffs parent WHERE parent.id = batch_writeoff_items.writeoff_id)));

ALTER TABLE voucher_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE voucher_redemptions FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON voucher_redemptions
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM orders parent WHERE parent.id = voucher_redemptions.order_id)));

ALTER TABLE cashier_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashier_shifts FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON cashier_shifts
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchases FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchases
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE purchase_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM purchases parent WHERE parent.id = purchase_items.purchase_id)));

ALTER TABLE purchase_negotiations ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_negotiations FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_negotiations
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM purchases parent WHERE parent.id = purchase_negotiations.purchase_id)));

ALTER TABLE purchase_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_receipts
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE purchase_receipt_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_receipt_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_receipt_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM purchase_receipts parent WHERE parent.id = purchase_receipt_items.receipt_id)));

ALTER TABLE supplier_payables ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payables FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_payables
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE supplier_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_credits FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_credits
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_payments
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM supplier_payables parent WHERE parent.id = supplier_payments.payable_id)));

ALTER TABLE supplier_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_returns FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_returns
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE supplier_return_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_return_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_return_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM supplier_returns parent WHERE parent.id = supplier_return_items.return_id)));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON orders
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON order_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM orders parent WHERE parent.id = order_items.order_id)));

ALTER TABLE order_item_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_item_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON order_item_batches
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM orders parent WHERE parent.id = order_item_batches.order_id)));

ALTER TABLE returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE returns FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON returns
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE return_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE return_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON return_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM returns parent WHERE parent.id = return_items.return_id)));

ALTER TABLE customer_point_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_point_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON customer_point_transactions
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM orders o WHERE o.id = customer_point_transactions.order_id)
    OR EXISTS (SELECT 1 FROM returns r WHERE r.id = customer_point_transactions.return_id)));

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_movements
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE stock_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_audits
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE stock_audit_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_audit_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_audit_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM stock_audits parent WHERE parent.id = stock_audit_items.audit_id)));

ALTER TABLE stock_audit_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_audit_rounds FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_audit_rounds
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM stock_audits parent WHERE parent.id = stock_audit_rounds.audit_id)));

ALTER TABLE order_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON order_payments
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM orders parent WHERE parent.id = order_payments.order_id)));

ALTER TABLE supervisor_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE supervisor_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supervisor_overrides
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE shift_cash_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE shift_cash_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON shift_cash_movements
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM cashier_shifts parent WHERE parent.id = shift_cash_movements.shift_id)));

ALTER TABLE shift_offline_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE shift_offline_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON shift_offline_adjustments
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM cashier_shifts parent WHERE parent.id = shift_offline_adjustments.shift_id)));

ALTER TABLE pos_exception_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_exception_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON pos_exception_logs
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE registers ENABLE ROW LEVEL SECURITY;
ALTER TABLE registers FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON registers
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE branch_inventory ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_inventory FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON branch_inventory
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE stock_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_transfers
  USING (rf_global_scope() OR (rf_branch_id() IN (source_branch_id, destination_branch_id)));

ALTER TABLE stock_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_transfer_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM stock_transfers parent WHERE parent.id = stock_transfer_items.transfer_id)));

ALTER TABLE stock_transfer_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON stock_transfer_batches
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM stock_transfer_items parent WHERE parent.id = stock_transfer_batches.transfer_item_id)));

ALTER TABLE b2b_outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON b2b_outbox_events
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE b2b_inbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_inbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON b2b_inbox_events
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE b2b_purchase_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_purchase_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON b2b_purchase_terms
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE purchase_asns ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_asns FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_asns
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE purchase_asn_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_asn_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON purchase_asn_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM purchase_asns parent WHERE parent.id = purchase_asn_items.asn_id)));

ALTER TABLE supplier_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_invoices
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE supplier_invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_invoice_items FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON supplier_invoice_items
  USING (rf_global_scope() OR (EXISTS (SELECT 1 FROM supplier_invoices parent WHERE parent.id = supplier_invoice_items.invoice_id)));

ALTER TABLE three_way_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE three_way_matches FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON three_way_matches
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

ALTER TABLE debit_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE debit_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY branch_access ON debit_notes
  USING (rf_global_scope() OR (branch_id = rf_branch_id()));

-- Bootstrap only the identity verified by the JWT guard, before branch selection.
CREATE POLICY authenticated_subject ON users FOR SELECT
  USING (id = NULLIF(current_setting('app.authenticated_subject', true), ''));
