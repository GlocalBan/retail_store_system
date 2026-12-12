'use strict';

const { runSyncSteps, runPostgresSteps } = require('../dal/transactionSteps');

class ErpB2bRepository {
  runSteps(steps) {
    return this.db.engine === 'postgres' ? runPostgresSteps(steps) : runSyncSteps(steps);
  }

  constructor(db) {
    this.db = db;
  }

  terms(purchaseId, branchId) {
    return this.db.prepare('SELECT * FROM b2b_purchase_terms WHERE purchase_id = ? AND branch_id = ?').get(purchaseId, branchId);
  }

  openPurchase(po, config, supplier) {
    return this.db.prepare(`INSERT INTO b2b_purchase_terms
      (purchase_id, branch_id, partner_id, correlation_id, payment_days, min_shelf_life_pct, price_tolerance_pct, qty_tolerance_pct)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(po.id, po.branch_id, config.partnerId,
      `${po.branch_id}:${po.id}`, supplier.payment_terms_days ?? 30, supplier.min_shelf_life_pct,
      supplier.b2b_price_tolerance_pct, supplier.b2b_qty_tolerance_pct);
  }

  revise(terms) {
    return this.db.prepare(`UPDATE b2b_purchase_terms SET revision = revision + 1, verified_revision = NULL
      WHERE purchase_id = ? AND branch_id = ? RETURNING *`).get(terms.purchase_id, terms.branch_id);
  }

  verifyRevision(terms) {
    this.db.prepare('UPDATE b2b_purchase_terms SET verified_revision = revision WHERE purchase_id = ? AND branch_id = ?')
      .run(terms.purchase_id, terms.branch_id);
  }

  findAsn(terms, asnNo) {
    return this.db.prepare('SELECT * FROM purchase_asns WHERE partner_id = ? AND branch_id = ? AND purchase_id = ? AND asn_no = ?')
      .get(terms.partner_id, terms.branch_id, terms.purchase_id, asnNo);
  }

  asns(terms) {
    return this.db.prepare(`SELECT a.*, r.id AS receipt_id, r.status AS receipt_status, i.invoice_no,
      m.status AS match_status, m.reason AS match_reason FROM purchase_asns a
      LEFT JOIN purchase_receipts r ON r.b2b_asn_id = a.id AND r.status != 'DaHuy'
      LEFT JOIN supplier_invoices i ON i.asn_id = a.id
      LEFT JOIN three_way_matches m ON m.receipt_id = r.id
      WHERE a.branch_id = ? AND a.purchase_id = ? ORDER BY a.created_at, a.id`).all(terms.branch_id, terms.purchase_id);
  }

  asnItems(asnId) {
    return this.db.prepare('SELECT * FROM purchase_asn_items WHERE asn_id = ? ORDER BY line_no').all(asnId);
  }

  shippedByProduct(terms) {
    return this.db.prepare(`SELECT i.product_id, SUM(COALESCE(g.received_qty, i.shipped_qty)) AS quantity FROM purchase_asn_items i
      JOIN purchase_asns a ON a.id = i.asn_id
      LEFT JOIN purchase_receipts r ON r.b2b_asn_id = a.id AND r.status = 'DaDuyet'
      LEFT JOIN purchase_receipt_items g ON g.receipt_id = r.id AND g.b2b_asn_line_no = i.line_no
      WHERE a.branch_id = ? AND a.purchase_id = ? GROUP BY i.product_id`)
      .all(terms.branch_id, terms.purchase_id);
  }

  createAsn(id, terms, data, createdAt) {
    return this.runSteps(() => this.createAsnSteps(id, terms, data, createdAt));
  }

  *createAsnSteps(id, terms, data, createdAt) {
    yield this.db.prepare(`INSERT INTO purchase_asns
      (id, branch_id, purchase_id, partner_id, asn_no, carrier_name, tracking_no, expected_arrival_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, terms.branch_id, terms.purchase_id, terms.partner_id,
      data.asnNo, data.carrierName, data.trackingNo, data.expectedArrivalDate, createdAt);
    const insert = this.db.prepare(`INSERT INTO purchase_asn_items
      (asn_id, line_no, product_id, batch_code, mfg_date, expiry_date, shipped_qty) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const emptyDate = this.db.engine === 'postgres' ? null : '';
    for (const row of data.lines) yield insert.run(id, row.lineNo, row.productId, row.batchCode, row.mfgDate || emptyDate, row.expiryDate || emptyDate, row.shippedQty);
  }

  invoice(asnId) {
    return this.db.prepare('SELECT * FROM supplier_invoices WHERE asn_id = ?').get(asnId);
  }

  createInvoice(id, terms, asn, data) {
    return this.runSteps(() => this.createInvoiceSteps(id, terms, asn, data));
  }

  *createInvoiceSteps(id, terms, asn, data) {
    yield this.db.prepare(`INSERT INTO supplier_invoices
      (id, branch_id, asn_id, partner_id, invoice_no, invoice_date, subtotal, vat_amount, total_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, terms.branch_id, asn.id, terms.partner_id, data.invoiceNo,
      data.invoiceDate, data.subtotal, data.vatAmount, data.totalAmount);
    const insert = this.db.prepare(`INSERT INTO supplier_invoice_items (invoice_id, line_no, qty, unit_cost, vat_amount)
      VALUES (?, ?, ?, ?, ?)`);
    for (const row of data.lines) yield insert.run(id, row.lineNo, row.qty, row.unitCost, row.vatAmount);
  }

  invoiceItems(id) {
    return this.db.prepare('SELECT * FROM supplier_invoice_items WHERE invoice_id = ?').all(id);
  }

  existingReceipt(asnId, branchId) {
    return this.db.prepare("SELECT id, status FROM purchase_receipts WHERE b2b_asn_id = ? AND branch_id = ? AND status != 'DaHuy'")
      .get(asnId, branchId);
  }

  recordMatch({ grn, payable, invoice, status, reason, amount, now }) {
    return this.runSteps(() => this.recordMatchSteps({ grn, payable, invoice, status, reason, amount, now }));
  }

  *recordMatchSteps({ grn, payable, invoice, status, reason, amount, now }) {
    yield this.db.prepare(`INSERT INTO three_way_matches (receipt_id, branch_id, payable_id, invoice_id, status, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(receipt_id) DO UPDATE SET invoice_id = excluded.invoice_id,
        status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at`)
      .run(grn.id, grn.branch_id, payable.id, invoice?.id ?? null, status, reason, now);
    if (amount === null) {
      yield this.db.prepare('UPDATE supplier_payables SET b2b_match_status = ? WHERE id = ? AND branch_id = ?')
        .run(status, payable.id, grn.branch_id);
      return;
    }
    yield this.db.prepare(`UPDATE supplier_payables SET b2b_match_status = ?, total_amount = ?, balance_amount = ?,
      credit_amount = ?, status = ?, updated_at = ? WHERE id = ? AND branch_id = ?`)
      .run(status, amount, Math.max(0, amount - payable.paid_amount), Math.max(0, payable.paid_amount - amount),
        payable.paid_amount >= amount ? 'DaThanhToanNCC' : payable.paid_amount > 0 ? 'ThanhToanMotPhan' : 'ChuaThanhToan',
        now, payable.id, grn.branch_id);
  }

  notes(terms, receiptId = null) {
    return this.db.prepare(`SELECT * FROM debit_notes WHERE branch_id = ? AND purchase_id = ?
      AND (CAST(? AS TEXT) IS NULL OR receipt_id = ?) ORDER BY created_at, id`).all(terms.branch_id, terms.purchase_id, receiptId, receiptId);
  }

  insertNote(data) {
    return this.db.prepare(`INSERT INTO debit_notes
      (id, branch_id, purchase_id, receipt_id, supplier_return_id, kind, source_key, amount, reason, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?) ON CONFLICT(source_key) DO NOTHING RETURNING id`)
      .get(data.id, data.branchId, data.purchaseId, data.receiptId, data.supplierReturnId,
        data.kind, data.sourceKey, data.amount, data.reason, data.createdAt);
  }

  resolveNote(id, terms, status, reference, amount, now) {
    return this.db.prepare(`UPDATE debit_notes SET status = ?, credit_ref = ?, credit_amount = ?, resolved_at = ?
      WHERE id = ? AND purchase_id = ? AND branch_id = ? AND status = 'OPEN' RETURNING *`)
      .get(status, reference, amount, now, id, terms.purchase_id, terms.branch_id);
  }
}

module.exports = { ErpB2bRepository };
