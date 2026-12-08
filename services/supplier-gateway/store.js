'use strict';

const { withTransaction } = require('../../src/server/dal/dbAdapter.js');
const { assertRule } = require('../../src/server/bll/errors.js');
const { B2bTransport, createTransportTables } = require('../../src/server/b2b/transport.js');
const { transportConfig } = require('../../src/server/b2b/protocol.js');
const trade = require('../../src/server/b2b/trade.js');

const RESPONSES = {
  ACCEPT: ['PO_ACKNOWLEDGED', 'AWAITING_ERP'],
  COUNTER: ['PO_COUNTER_PROPOSED', 'AWAITING_ERP'],
  REJECT: ['PO_REJECTED', 'CANCELLED'],
};

function migrate(db) {
  createTransportTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_orders (
      branch_id TEXT NOT NULL, purchase_id TEXT NOT NULL, partner_id TEXT NOT NULL, correlation_id TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('AWAITING_SUPPLIER','AWAITING_ERP','AGREED','CANCELLED')),
      terms_json TEXT NOT NULL CHECK (json_valid(terms_json)), response_json TEXT CHECK (json_valid(response_json)),
      updated_at TEXT NOT NULL, PRIMARY KEY (branch_id, purchase_id)
    );
    CREATE TABLE IF NOT EXISTS gateway_asns (
      asn_no TEXT PRIMARY KEY NOT NULL, branch_id TEXT NOT NULL, purchase_id TEXT NOT NULL,
      manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)), receipt_json TEXT CHECK (json_valid(receipt_json)),
      FOREIGN KEY (branch_id, purchase_id) REFERENCES gateway_orders(branch_id, purchase_id)
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_asns_order ON gateway_asns(branch_id, purchase_id);
    CREATE TABLE IF NOT EXISTS gateway_invoices (
      invoice_no TEXT PRIMARY KEY NOT NULL, asn_no TEXT NOT NULL UNIQUE REFERENCES gateway_asns(asn_no),
      invoice_json TEXT NOT NULL CHECK (json_valid(invoice_json))
    );
    CREATE TABLE IF NOT EXISTS gateway_debit_notes (
      id TEXT PRIMARY KEY NOT NULL, branch_id TEXT NOT NULL, purchase_id TEXT NOT NULL,
      claim_json TEXT NOT NULL CHECK (json_valid(claim_json)), resolution_json TEXT CHECK (json_valid(resolution_json)),
      FOREIGN KEY (branch_id, purchase_id) REFERENCES gateway_orders(branch_id, purchase_id)
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_debit_notes_order ON gateway_debit_notes(branch_id, purchase_id);
  `);
}

class GatewayStore {
  constructor(db, settings, runtime) {
    this.db = db;
    migrate(db);
    const config = transportConfig('supplier-gateway', settings);
    assertRule(config, 'Supplier Gateway cần cấu hình đối tác ERP.', 400, 'B2B_NOT_CONFIGURED');
    this.transport = new B2bTransport(db, config, (event) => this.receiveEvent(event), runtime);
  }

  order(branch, id) {
    const value = this.db.prepare('SELECT * FROM gateway_orders WHERE branch_id = ? AND purchase_id = ?').get(branch, id);
    assertRule(value, 'Không tìm thấy PO tại chi nhánh này.', 404, 'B2B_ORDER_NOT_FOUND');
    return value;
  }

  now() {
    return new Date(this.transport.clock()).toISOString();
  }

  list() {
    return this.db.prepare(`SELECT branch_id AS branchId, purchase_id AS purchaseId, correlation_id AS correlationId,
      revision, status, updated_at AS updatedAt FROM gateway_orders ORDER BY updated_at DESC, purchase_id DESC LIMIT 250`).all();
  }

  getOrder(branch, id) {
    const order = this.order(branch, id);
    const asns = this.db.prepare(`SELECT a.manifest_json, a.receipt_json, i.invoice_json
      FROM gateway_asns a LEFT JOIN gateway_invoices i ON i.asn_no = a.asn_no
      WHERE a.branch_id = ? AND a.purchase_id = ? ORDER BY a.rowid`).all(branch, id);
    const claims = this.db.prepare(`SELECT claim_json, resolution_json FROM gateway_debit_notes
      WHERE branch_id = ? AND purchase_id = ? ORDER BY rowid`).all(branch, id);
    return { ...JSON.parse(order.terms_json), branchId: branch, purchaseId: id, correlationId: order.correlation_id,
      revision: order.revision, status: order.status, response: JSON.parse(order.response_json),
      asns: asns.map((row) => ({ ...JSON.parse(row.manifest_json), branchId: branch, receipt: JSON.parse(row.receipt_json),
        invoice: row.invoice_json ? { ...JSON.parse(row.invoice_json), branchId: branch } : null })),
      claims: claims.map((row) => ({ ...JSON.parse(row.claim_json), resolution: JSON.parse(row.resolution_json) })) };
  }

  receiveEvent(event) {
    const payload = event.payload;
    const id = trade.identifier(payload.purchaseId, 'PO');
    const branch = payload.branchId;
    assertRule(event.correlationId === `${branch}:${id}`, 'Mã liên kết không khớp chi nhánh và PO.', 403, 'B2B_SCOPE_MISMATCH');
    if (event.eventType === 'PO_DISPATCHED' || event.eventType === 'PO_REVISION_ACCEPTED') {
      this.receivePurchase(event);
      return;
    }
    const order = this.order(branch, id);
    assertRule(order.partner_id === event.partnerId && order.correlation_id === event.correlationId,
      'Đối tác của PO không khớp.', 403, 'B2B_SCOPE_MISMATCH');
    if (event.eventType === 'GRN_RECEIVED') {
      const asn = this.db.prepare('SELECT * FROM gateway_asns WHERE asn_no = ? AND branch_id = ? AND purchase_id = ?')
        .get(trade.identifier(payload.asnNo, 'ASN'), branch, id);
      assertRule(asn && !asn.receipt_json, 'ASN đã có GRN hoặc không thuộc PO.', 409, 'B2B_GRN_CONFLICT');
      const manifest = JSON.parse(asn.manifest_json);
      const received = trade.lines(payload.lines);
      assertRule(received.length === manifest.lines.length && manifest.lines.every((line) => {
        const found = received.find((row) => row?.lineNo === line.lineNo);
        return found && Number.isSafeInteger(found.acceptedQty) && Number.isSafeInteger(found.rejectedQty) &&
          found.acceptedQty >= 0 && found.rejectedQty >= 0 && found.acceptedQty + found.rejectedQty === line.shippedQty;
      }), 'GRN không khớp số lượng ASN.', 409, 'B2B_QC_QTY_MISMATCH');
      trade.identifier(payload.receiptId, 'GRN');
      this.db.prepare('UPDATE gateway_asns SET receipt_json = ? WHERE asn_no = ?').run(JSON.stringify(payload), asn.asn_no);
    } else {
      const claimId = trade.identifier(payload.debitNoteId, 'Debit note');
      trade.number(payload.amount, 'Giá trị khiếu nại');
      trade.text(payload.reason, 'Lý do khiếu nại', 3, 300);
      const result = this.db.prepare(`INSERT INTO gateway_debit_notes (id, branch_id, purchase_id, claim_json)
        VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).run(claimId, branch, id, JSON.stringify(payload));
      assertRule(result.changes, 'Debit note đã tồn tại.', 409, 'B2B_NOTE_DUPLICATE');
    }
  }

  receivePurchase(event) {
    const { payload } = event;
    const { branchId, purchaseId } = payload;
    const revision = trade.number(payload.revision, 'Phiên bản PO', 1);
    if (payload.expectedDeliveryDate) trade.date(payload.expectedDeliveryDate, 'Ngày giao');
    const items = trade.lines(payload.items).map((row) => {
      const qty = trade.number(row?.qty, 'Số lượng đặt', 1, 1000000000);
      const unitCost = trade.number(row?.unitCost, 'Đơn giá đặt');
      trade.number(qty * unitCost, 'Giá trị dòng');
      return { productId: trade.identifier(row?.productId, 'Sản phẩm'), qty, unitCost,
        sku: trade.text(row?.sku, 'SKU', 0), productName: trade.text(row?.productName, 'Tên sản phẩm', 0) };
    });
    assertRule(new Set(items.map((row) => row.productId)).size === items.length, 'PO có sản phẩm trùng.', 400);
    const current = this.db.prepare('SELECT * FROM gateway_orders WHERE branch_id = ? AND purchase_id = ?').get(branchId, purchaseId);
    const agreement = event.eventType === 'PO_REVISION_ACCEPTED';
    assertRule(agreement ? current?.revision === revision && current.status === 'AWAITING_ERP' :
      revision === (current?.revision ?? 0) + 1 && (!current || current.status === 'AWAITING_ERP' || payload.status === 'Cancelled'),
    'Phiên bản PO chưa có hoặc không thể cập nhật.', 409, 'B2B_STALE_REVISION');
    const status = agreement ? 'AGREED' : payload.status === 'Cancelled' ? 'CANCELLED' : 'AWAITING_SUPPLIER';
    this.db.prepare(`INSERT INTO gateway_orders
      (branch_id, purchase_id, partner_id, correlation_id, revision, status, terms_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(branch_id, purchase_id) DO UPDATE SET revision = excluded.revision,
        status = excluded.status, terms_json = excluded.terms_json, updated_at = excluded.updated_at`)
      .run(branchId, purchaseId, event.partnerId, event.correlationId, revision, status,
        JSON.stringify({ items, expectedDeliveryDate: payload.expectedDeliveryDate || '' }), this.now());
  }

  action(branchId, purchaseId, kind, input) {
    return withTransaction(this.db, () => {
      const order = this.order(branchId, purchaseId);
      const scope = { branchId, purchaseId };
      if (kind === 'respond') {
        assertRule(order.status === 'AWAITING_SUPPLIER' && Object.hasOwn(RESPONSES, input?.action),
          'PO chưa chờ phản hồi hoặc hành động không hợp lệ.', 409, 'B2B_REPLY_NOT_ALLOWED');
        const response = trade.responseInput(input, input.action);
        assertRule(response.revision === order.revision && response.items?.every((row) =>
          JSON.parse(order.terms_json).items.some((item) => item.productId === row.productId)) !== false,
        'Phản hồi không khớp phiên bản hoặc sản phẩm của PO.', 409, 'B2B_STALE_REVISION');
        const [type, status] = RESPONSES[input.action];
        this.db.prepare('UPDATE gateway_orders SET status = ?, response_json = ?, updated_at = ? WHERE branch_id = ? AND purchase_id = ?')
          .run(status, JSON.stringify(response), this.now(), branchId, purchaseId);
        return this.transport.enqueue(type, order.correlation_id, { ...response, ...scope });
      }
      if (kind === 'asns') return this.createAsn(order, scope, input);
      if (kind === 'invoices') return this.createInvoice(order, scope, input);
      return this.resolveClaim(order, scope, input);
    });
  }

  createAsn(order, scope, input) {
    assertRule(order.status === 'AGREED', 'PO chưa được ERP xác nhận.', 409, 'B2B_PO_NOT_RECEIVABLE');
    const manifest = trade.asnInput(input);
    const byProduct = new Map(JSON.parse(order.terms_json).items.map((item) => [item.productId, item.qty]));
    const shipments = this.db.prepare('SELECT manifest_json, receipt_json FROM gateway_asns WHERE branch_id = ? AND purchase_id = ?')
      .all(scope.branchId, scope.purchaseId);
    for (const shipment of shipments) {
      const receipt = JSON.parse(shipment.receipt_json);
      for (const item of JSON.parse(shipment.manifest_json).lines) {
        const units = receipt?.lines.find((row) => row.lineNo === item.lineNo)?.acceptedQty ?? item.shippedQty;
        byProduct.set(item.productId, byProduct.get(item.productId) - units);
      }
    }
    for (const item of manifest.lines) {
      const remaining = byProduct.get(item.productId);
      assertRule(remaining >= item.shippedQty, 'Lượng gửi vượt số lượng còn lại của PO.', 409, 'B2B_ASN_INVALID_FOR_PO');
      byProduct.set(item.productId, remaining - item.shippedQty);
    }
    const result = this.db.prepare(`INSERT INTO gateway_asns (asn_no, branch_id, purchase_id, manifest_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(asn_no) DO NOTHING`).run(manifest.asnNo, scope.branchId, scope.purchaseId, JSON.stringify(manifest));
    assertRule(result.changes, 'Số ASN đã được sử dụng.', 409, 'B2B_ASN_DUPLICATE');
    return this.transport.enqueue('ASN_DISPATCHED', order.correlation_id, { ...manifest, ...scope });
  }

  createInvoice(order, scope, input) {
    const invoice = trade.invoiceInput(input);
    const asn = this.db.prepare('SELECT manifest_json FROM gateway_asns WHERE asn_no = ? AND branch_id = ? AND purchase_id = ?')
      .get(invoice.asnNo, scope.branchId, scope.purchaseId);
    assertRule(asn, 'ASN hóa đơn không thuộc PO này.', 409, 'B2B_ASN_REQUIRED');
    const manifest = JSON.parse(asn.manifest_json);
    assertRule(invoice.lines.every((item) => manifest.lines.some((line) => line.lineNo === item.lineNo)),
      'Hóa đơn có dòng không thuộc ASN.', 400, 'B2B_INVOICE_LINE_MISMATCH');
    const result = this.db.prepare(`INSERT INTO gateway_invoices (invoice_no, asn_no, invoice_json)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(invoice.invoiceNo, invoice.asnNo, JSON.stringify(invoice));
    assertRule(result.changes, 'ASN hoặc số hóa đơn đã có chứng từ.', 409, 'B2B_INVOICE_DUPLICATE');
    return this.transport.enqueue('INVOICE_SUBMITTED', order.correlation_id, { ...invoice, ...scope });
  }

  resolveClaim(order, scope, input) {
    const id = trade.identifier(input?.debitNoteId, 'Debit note');
    const row = this.db.prepare('SELECT claim_json FROM gateway_debit_notes WHERE id = ? AND branch_id = ? AND purchase_id = ? AND resolution_json IS NULL')
      .get(id, scope.branchId, scope.purchaseId);
    assertRule(row, 'Không tìm thấy debit note đang mở.', 409, 'B2B_NOTE_ALREADY_RESOLVED');
    const claim = JSON.parse(row.claim_json);
    const action = input.action;
    assertRule(['ACCEPT_CREDIT', 'DISPUTE_CLAIM'].includes(action), 'Phản hồi khiếu nại không hợp lệ.', 400);
    const resolution = action === 'ACCEPT_CREDIT' ? { creditRef: trade.text(input.creditRef, 'Mã credit note', 3, 300), amount: claim.amount } :
      { reason: trade.text(input.reason, 'Lý do tranh chấp', 3, 300) };
    if (resolution.creditRef) {
      const used = this.db.prepare("SELECT 1 FROM gateway_debit_notes WHERE json_extract(resolution_json, '$.creditRef') = ?")
        .get(resolution.creditRef);
      assertRule(!used, 'Mã credit note đã được sử dụng.', 409, 'B2B_CREDIT_DUPLICATE');
    }
    const event = { ...resolution, ...scope, debitNoteId: id, action };
    this.db.prepare('UPDATE gateway_debit_notes SET resolution_json = ? WHERE id = ?').run(JSON.stringify(event), id);
    return this.transport.enqueue('DEBIT_NOTE_RESOLVED', order.correlation_id, event);
  }
}

module.exports = { GatewayStore };
