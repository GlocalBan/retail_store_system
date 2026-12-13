'use strict';

const { createTransportTables } = require('./transport.js');

const B2B_BACKUP_TABLES = [
  ['supplierCatalogTerms', 'supplier_catalog_terms', 'supplier_id, product_id'],
  ['b2bPurchaseTerms', 'b2b_purchase_terms', 'purchase_id'],
  ['purchaseAsns', 'purchase_asns', 'id'],
  ['purchaseAsnItems', 'purchase_asn_items', 'asn_id, line_no'],
  ['supplierInvoices', 'supplier_invoices', 'id'],
  ['supplierInvoiceItems', 'supplier_invoice_items', 'invoice_id, line_no'],
  ['threeWayMatches', 'three_way_matches', 'receipt_id'],
  ['debitNotes', 'debit_notes', 'id'],
  ['b2bOutboxEvents', 'b2b_outbox_events', 'rowid'],
  ['b2bInboxEvents', 'b2b_inbox_events', 'partner_id, idempotency_key'],
].map(([key, table, orderBy]) => ({ key, table, orderBy }));

function migrateErpB2b(db, ensureColumn) {
  ensureColumn('suppliers', 'lead_time_days', 'INTEGER NOT NULL DEFAULT 3 CHECK (lead_time_days BETWEEN 0 AND 365)');
  ensureColumn('suppliers', 'min_shelf_life_pct', 'INTEGER NOT NULL DEFAULT 70 CHECK (min_shelf_life_pct BETWEEN 0 AND 100)');
  ensureColumn('suppliers', 'b2b_endpoint_url', 'TEXT');
  ensureColumn('suppliers', 'b2b_partner_code', 'TEXT');
  ensureColumn('suppliers', 'b2b_enabled', 'INTEGER NOT NULL DEFAULT 1 CHECK (b2b_enabled IN (0, 1))');
  ensureColumn('suppliers', 'b2b_price_tolerance_pct', 'INTEGER NOT NULL DEFAULT 0 CHECK (b2b_price_tolerance_pct BETWEEN 0 AND 100)');
  ensureColumn('suppliers', 'b2b_qty_tolerance_pct', 'INTEGER NOT NULL DEFAULT 0 CHECK (b2b_qty_tolerance_pct BETWEEN 0 AND 100)');
  ensureColumn('purchase_receipts', 'b2b_asn_id', 'TEXT REFERENCES purchase_asns(id)');
  ensureColumn('purchase_receipt_items', 'b2b_asn_line_no', 'INTEGER CHECK (b2b_asn_line_no > 0)');
  ensureColumn('purchase_receipt_items', 'b2b_qc_override', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('supplier_payables', 'b2b_match_status', "TEXT CHECK (b2b_match_status IN ('MATCHED','VARIANCE_HOLD','DISPUTED'))");

  createTransportTables(db, ensureColumn);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_b2b_partner ON suppliers(b2b_partner_code)
      WHERE b2b_partner_code IS NOT NULL;

    CREATE TABLE IF NOT EXISTS supplier_catalog_terms (
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      unit_cost INTEGER CHECK (unit_cost >= 0),
      min_order_qty INTEGER NOT NULL DEFAULT 1 CHECK (min_order_qty > 0),
      PRIMARY KEY (supplier_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS b2b_purchase_terms (
      purchase_id TEXT PRIMARY KEY NOT NULL REFERENCES purchases(id),
      branch_id TEXT NOT NULL REFERENCES branches(id),
      partner_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
      verified_revision INTEGER,
      payment_days INTEGER NOT NULL,
      min_shelf_life_pct INTEGER NOT NULL,
      price_tolerance_pct INTEGER NOT NULL,
      qty_tolerance_pct INTEGER NOT NULL,
      CHECK (verified_revision IS NULL OR verified_revision = revision)
    );
    CREATE TABLE IF NOT EXISTS purchase_asns (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL REFERENCES branches(id),
      purchase_id TEXT NOT NULL REFERENCES b2b_purchase_terms(purchase_id),
      partner_id TEXT NOT NULL,
      asn_no TEXT NOT NULL,
      carrier_name TEXT NOT NULL,
      tracking_no TEXT NOT NULL,
      expected_arrival_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (partner_id, asn_no)
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_asns_po ON purchase_asns(branch_id, purchase_id);
    CREATE TABLE IF NOT EXISTS purchase_asn_items (
      asn_id TEXT NOT NULL REFERENCES purchase_asns(id),
      line_no INTEGER NOT NULL CHECK (line_no > 0),
      product_id TEXT NOT NULL REFERENCES products(id),
      batch_code TEXT NOT NULL,
      mfg_date TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      shipped_qty INTEGER NOT NULL CHECK (shipped_qty > 0),
      PRIMARY KEY (asn_id, line_no)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_b2b_asn ON purchase_receipts(b2b_asn_id)
      WHERE b2b_asn_id IS NOT NULL AND status != 'DaHuy';
    CREATE TABLE IF NOT EXISTS supplier_invoices (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL REFERENCES branches(id),
      asn_id TEXT NOT NULL UNIQUE REFERENCES purchase_asns(id),
      partner_id TEXT NOT NULL,
      invoice_no TEXT NOT NULL,
      invoice_date TEXT NOT NULL,
      subtotal INTEGER NOT NULL CHECK (subtotal >= 0),
      vat_amount INTEGER NOT NULL CHECK (vat_amount >= 0),
      total_amount INTEGER NOT NULL CHECK (total_amount = subtotal + vat_amount),
      UNIQUE (partner_id, invoice_no)
    );
    CREATE TABLE IF NOT EXISTS supplier_invoice_items (
      invoice_id TEXT NOT NULL REFERENCES supplier_invoices(id),
      line_no INTEGER NOT NULL CHECK (line_no > 0),
      qty INTEGER NOT NULL CHECK (qty > 0),
      unit_cost INTEGER NOT NULL CHECK (unit_cost >= 0),
      vat_amount INTEGER NOT NULL CHECK (vat_amount >= 0),
      PRIMARY KEY (invoice_id, line_no)
    );
    CREATE TABLE IF NOT EXISTS three_way_matches (
      receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES purchase_receipts(id),
      branch_id TEXT NOT NULL REFERENCES branches(id),
      payable_id TEXT NOT NULL UNIQUE REFERENCES supplier_payables(id),
      invoice_id TEXT REFERENCES supplier_invoices(id),
      status TEXT NOT NULL CHECK (status IN ('MATCHED','VARIANCE_HOLD','DISPUTED')),
      reason TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS debit_notes (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL REFERENCES branches(id),
      purchase_id TEXT NOT NULL REFERENCES b2b_purchase_terms(purchase_id),
      receipt_id TEXT REFERENCES purchase_receipts(id),
      supplier_return_id TEXT REFERENCES supplier_returns(id),
      kind TEXT NOT NULL CHECK (kind IN ('DOCK_REJECTION','INVOICE_VARIANCE','SUPPLIER_RETURN')),
      source_key TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL CHECK (amount >= 0),
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('OPEN','CREDIT_ACCEPTED','DISPUTED')),
      credit_amount INTEGER NOT NULL DEFAULT 0 CHECK (credit_amount >= 0 AND credit_amount <= amount),
      credit_ref TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_debit_notes_po ON debit_notes(branch_id, purchase_id);
  `);
}

function hasInvalidB2bOwnership(db) {
  return db.prepare(`SELECT 1 FROM (
      SELECT t.branch_id, p.branch_id AS owner FROM b2b_purchase_terms t JOIN purchases p ON p.id = t.purchase_id
      UNION ALL SELECT a.branch_id, t.branch_id FROM purchase_asns a JOIN b2b_purchase_terms t ON t.purchase_id = a.purchase_id
        WHERE a.partner_id = t.partner_id
      UNION ALL SELECT a.branch_id, NULL FROM purchase_asns a JOIN b2b_purchase_terms t ON t.purchase_id = a.purchase_id
        WHERE a.partner_id != t.partner_id
      UNION ALL SELECT i.branch_id, a.branch_id FROM supplier_invoices i JOIN purchase_asns a ON a.id = i.asn_id
        AND i.partner_id = a.partner_id
      UNION ALL SELECT i.branch_id, NULL FROM supplier_invoices i JOIN purchase_asns a ON a.id = i.asn_id
        WHERE i.partner_id != a.partner_id
      UNION ALL SELECT r.branch_id, CASE WHEN r.purchase_id = a.purchase_id THEN a.branch_id END
        FROM purchase_receipts r JOIN purchase_asns a ON a.id = r.b2b_asn_id
      UNION ALL SELECT r.branch_id, NULL FROM purchase_receipt_items g JOIN purchase_receipts r ON r.id = g.receipt_id
        LEFT JOIN purchase_asn_items a ON a.asn_id = r.b2b_asn_id AND a.line_no = g.b2b_asn_line_no
        WHERE r.b2b_asn_id IS NOT NULL AND (a.product_id IS NOT g.product_id OR a.shipped_qty IS NOT g.received_qty + g.rejected_qty)
      UNION ALL SELECT m.branch_id, CASE WHEN p.receipt_id = r.id AND p.branch_id = r.branch_id
        AND (m.invoice_id IS NULL OR i.asn_id = r.b2b_asn_id) THEN r.branch_id END
        FROM three_way_matches m JOIN purchase_receipts r ON r.id = m.receipt_id
        JOIN supplier_payables p ON p.id = m.payable_id LEFT JOIN supplier_invoices i ON i.id = m.invoice_id
      UNION ALL SELECT n.branch_id, CASE WHEN (n.receipt_id IS NULL OR r.purchase_id = n.purchase_id)
        AND (n.supplier_return_id IS NULL OR sr.purchase_id = n.purchase_id) THEN t.branch_id END
        FROM debit_notes n JOIN b2b_purchase_terms t ON t.purchase_id = n.purchase_id
        LEFT JOIN purchase_receipts r ON r.id = n.receipt_id LEFT JOIN supplier_returns sr ON sr.id = n.supplier_return_id
      UNION ALL SELECT o.branch_id, t.branch_id FROM b2b_outbox_events o LEFT JOIN b2b_purchase_terms t
        ON t.correlation_id = o.correlation_id AND t.partner_id = o.partner_id
        AND json_extract(o.raw_body, '$.payload.branchId') = o.branch_id
        AND json_extract(o.raw_body, '$.eventId') = o.event_id
      UNION ALL SELECT i.branch_id, t.branch_id FROM b2b_inbox_events i LEFT JOIN b2b_purchase_terms t
        ON t.correlation_id = i.correlation_id AND t.partner_id = i.partner_id
    ) WHERE branch_id IS NOT owner LIMIT 1`).get();
}

module.exports = { migrateErpB2b, B2B_BACKUP_TABLES, hasInvalidB2bOwnership };
