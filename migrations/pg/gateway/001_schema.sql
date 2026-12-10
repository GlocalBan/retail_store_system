CREATE TABLE b2b_outbox_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  raw_body TEXT NOT NULL CHECK (raw_body IS JSON),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RETRYING','DELIVERED','DEAD_LETTER')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_until TIMESTAMPTZ NOT NULL DEFAULT to_timestamp(0),
  lease_token TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  UNIQUE (partner_id, idempotency_key)
);

CREATE TABLE b2b_inbox_events (
  partner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (partner_id, idempotency_key),
  UNIQUE (partner_id, event_id)
);

CREATE TABLE gateway_orders (
  branch_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL UNIQUE,
  revision BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('AWAITING_SUPPLIER','AWAITING_ERP','AGREED','CANCELLED')),
  terms_json TEXT NOT NULL CHECK (terms_json IS JSON),
  response_json TEXT CHECK (response_json IS JSON),
  updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (branch_id, purchase_id)
);

CREATE TABLE runtime_readiness (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  probed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE gateway_asns (
  asn_no TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK (manifest_json IS JSON),
  receipt_json TEXT CHECK (receipt_json IS JSON),
  FOREIGN KEY (branch_id, purchase_id) REFERENCES gateway_orders(branch_id, purchase_id)
);

CREATE TABLE gateway_debit_notes (
  id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL,
  claim_json TEXT NOT NULL CHECK (claim_json IS JSON),
  resolution_json TEXT CHECK (resolution_json IS JSON),
  FOREIGN KEY (branch_id, purchase_id) REFERENCES gateway_orders(branch_id, purchase_id)
);

CREATE TABLE gateway_invoices (
  invoice_no TEXT PRIMARY KEY NOT NULL,
  asn_no TEXT NOT NULL UNIQUE REFERENCES gateway_asns(asn_no),
  invoice_json TEXT NOT NULL CHECK (invoice_json IS JSON)
);
