CREATE INDEX idx_b2b_outbox_ready ON b2b_outbox_events(partner_id, status, next_attempt_at);
CREATE INDEX idx_b2b_outbox_correlation ON b2b_outbox_events(branch_id, partner_id, correlation_id);
CREATE INDEX idx_gateway_asns_order ON gateway_asns(branch_id, purchase_id);
CREATE INDEX idx_gateway_debit_notes_order ON gateway_debit_notes(branch_id, purchase_id);
