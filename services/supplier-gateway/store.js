'use strict';

const { runSqliteSteps, runPostgresSteps, runSyncSteps } = require('../../src/server/dal/transactionSteps');
const { toSafeInt } = require('../../src/server/dal/pgCodecs');
const { PgTransport } = require('../../src/server/b2b/pgTransport');

function decodeOrder(row) {
  return row?.revision == null ? row : { ...row, revision: toSafeInt(row.revision) };
}

function lock(tx, key) {
  return tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 91))', [key]);
}

// Fixed store SQL only. Never interpolate request values.
function query(tx, method, sql, ...values) {
  if (tx.engine !== 'postgres') return tx.prepare(sql)[method](...values);
  let index = 0;
  const text = sql.replaceAll('?', () => '$' + ++index);
  if (method === 'get') return tx.queryOne(text, values).then(decodeOrder);
  if (method === 'all') return tx.queryMany(text, values);
  return tx.execute(text, values).then(result => ({ changes: result.rowCount }));
}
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
    if (db.engine !== 'postgres') migrate(db);
    const config = transportConfig('supplier-gateway', settings);
    assertRule(config, 'Supplier Gateway cần cấu hình đối tác ERP.', 400, 'B2B_NOT_CONFIGURED');
    this.transport = db.engine === 'postgres'
      ? new PgTransport(db, config, (event, tx) => runPostgresSteps(() => this.receiveEvent(tx, event)), runtime)
      : new B2bTransport(db, config, event => runSyncSteps(() => this.receiveEvent(db, event)), runtime);
  }

  run(steps) {
    return this.db.engine === 'postgres'
      ? this.db.transaction(tx => runPostgresSteps(() => steps(tx)))
      : runSqliteSteps(this.db, () => steps(this.db));
  }

  getOrder(branch, id) {
    return this.run(tx => this.detail(tx, branch, id));
  }

  action(branch, id, kind, input) {
    return this.run(tx => this.act(tx, branch, id, kind, input));
  }

  enqueue(tx, ...args) {
    return tx.engine === 'postgres' ? this.transport.enqueue(tx, ...args) : this.transport.enqueue(...args);
  }

  *order(tx, branch, id) {
    const value = yield query(tx, 'get', 'SELECT * FROM gateway_orders WHERE branch_id = ? AND purchase_id = ?', branch, id);
    assertRule(value && value.partner_id === this.transport.config.partnerId, 'Không tìm thấy PO tại chi nhánh này.', 404, 'B2B_ORDER_NOT_FOUND');
    return value;
  }

  now() {
    return new Date(this.transport.clock()).toISOString();
  }

  list() {
    if (this.db.engine === 'postgres') return this.db.queryMany(`SELECT branch_id AS "branchId",
      purchase_id AS "purchaseId", correlation_id AS "correlationId", revision, status, updated_at AS "updatedAt"
      FROM gateway_orders WHERE partner_id=$1 ORDER BY updated_at DESC, purchase_id DESC LIMIT 250`,
      [this.transport.config.partnerId]).then(rows => rows.map(decodeOrder));
    return this.db.prepare(`SELECT branch_id AS branchId, purchase_id AS purchaseId, correlation_id AS correlationId,
      revision, status, updated_at AS updatedAt FROM gateway_orders ORDER BY updated_at DESC, purchase_id DESC LIMIT 250`).all();
  }

  *detail(tx, branch, id) {
    const order = yield* this.order(tx, branch, id);
    const asns = yield query(tx, 'all', `SELECT a.manifest_json, a.receipt_json, i.invoice_json
      FROM gateway_asns a LEFT JOIN gateway_invoices i ON i.asn_no = a.asn_no
      WHERE a.branch_id = ? AND a.purchase_id = ? ORDER BY ${tx.engine === 'postgres' ? 'a.asn_no' : 'a.rowid'}`, branch, id);
    const claims = yield query(tx, 'all', `SELECT claim_json, resolution_json FROM gateway_debit_notes
      WHERE branch_id = ? AND purchase_id = ? ORDER BY ${tx.engine === 'postgres' ? 'id' : 'rowid'}`, branch, id);
    return { ...JSON.parse(order.terms_json), branchId: branch, purchaseId: id, correlationId: order.correlation_id,
      revision: order.revision, status: order.status, response: JSON.parse(order.response_json),
      asns: asns.map((row) => ({ ...JSON.parse(row.manifest_json), branchId: branch, receipt: JSON.parse(row.receipt_json),
        invoice: row.invoice_json ? { ...JSON.parse(row.invoice_json), branchId: branch } : null })),
      claims: claims.map((row) => ({ ...JSON.parse(row.claim_json), resolution: JSON.parse(row.resolution_json) })) };
  }

  *receiveEvent(tx, event) {
    const payload = event.payload;
    const id = trade.identifier(payload.purchaseId, 'PO');
    const branch = payload.branchId;
    assertRule(event.correlationId === `${branch}:${id}`, 'Mã liên kết không khớp chi nhánh và PO.', 403, 'B2B_SCOPE_MISMATCH');
    if (tx.engine === 'postgres') yield lock(tx, event.correlationId);
    if (event.eventType === 'PO_DISPATCHED' || event.eventType === 'PO_REVISION_ACCEPTED') {
      yield* this.receivePurchase(tx, event);
      return;
    }
    const order = yield* this.order(tx, branch, id);
    assertRule(order.partner_id === event.partnerId && order.correlation_id === event.correlationId,
      'Đối tác của PO không khớp.', 403, 'B2B_SCOPE_MISMATCH');
    if (event.eventType === 'GRN_RECEIVED') {
      const asn = yield query(tx, 'get', 'SELECT * FROM gateway_asns WHERE asn_no = ? AND branch_id = ? AND purchase_id = ?', trade.identifier(payload.asnNo, 'ASN'), branch, id);
      assertRule(asn && !asn.receipt_json, 'ASN đã có GRN hoặc không thuộc PO.', 409, 'B2B_GRN_CONFLICT');
      const manifest = JSON.parse(asn.manifest_json);
      const received = trade.lines(payload.lines);
      assertRule(received.length === manifest.lines.length && manifest.lines.every((line) => {
        const found = received.find((row) => row?.lineNo === line.lineNo);
        return found && Number.isSafeInteger(found.acceptedQty) && Number.isSafeInteger(found.rejectedQty) &&
          found.acceptedQty >= 0 && found.rejectedQty >= 0 && found.acceptedQty + found.rejectedQty === line.shippedQty;
      }), 'GRN không khớp số lượng ASN.', 409, 'B2B_QC_QTY_MISMATCH');
      trade.identifier(payload.receiptId, 'GRN');
      yield query(tx, 'run', 'UPDATE gateway_asns SET receipt_json = ? WHERE asn_no = ?', JSON.stringify(payload), asn.asn_no);
    } else {
      const claimId = trade.identifier(payload.debitNoteId, 'Debit note');
      trade.number(payload.amount, 'Giá trị khiếu nại');
      trade.text(payload.reason, 'Lý do khiếu nại', 3, 300);
      const result = yield query(tx, 'run', `INSERT INTO gateway_debit_notes (id, branch_id, purchase_id, claim_json)
        VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, claimId, branch, id, JSON.stringify(payload));
      assertRule(result.changes, 'Debit note đã tồn tại.', 409, 'B2B_NOTE_DUPLICATE');
    }
  }

  *receivePurchase(tx, event) {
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
    const current = yield query(tx, 'get', 'SELECT * FROM gateway_orders WHERE branch_id = ? AND purchase_id = ?', branchId, purchaseId);
    assertRule(!current || current.partner_id === event.partnerId, 'Sai đối tác PO.', 403, 'B2B_SCOPE_MISMATCH');
    const agreement = event.eventType === 'PO_REVISION_ACCEPTED';
    assertRule(agreement ? current?.revision === revision && current.status === 'AWAITING_ERP' :
      revision === (current?.revision ?? 0) + 1 && (!current || current.status === 'AWAITING_ERP' || payload.status === 'Cancelled'),
    'Phiên bản PO chưa có hoặc không thể cập nhật.', 409, 'B2B_STALE_REVISION');
    const status = agreement ? 'AGREED' : payload.status === 'Cancelled' ? 'CANCELLED' : 'AWAITING_SUPPLIER';
    yield query(tx, 'run', `INSERT INTO gateway_orders
      (branch_id, purchase_id, partner_id, correlation_id, revision, status, terms_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(branch_id, purchase_id) DO UPDATE SET revision = excluded.revision,
        status = excluded.status, terms_json = excluded.terms_json, updated_at = excluded.updated_at`, branchId, purchaseId, event.partnerId, event.correlationId, revision, status,
        JSON.stringify({ items, expectedDeliveryDate: payload.expectedDeliveryDate || '' }), this.now());
  }

  *act(tx, branchId, purchaseId, kind, input) {
      if (tx.engine === 'postgres') yield lock(tx, branchId + ':' + purchaseId);
      const order = yield* this.order(tx, branchId, purchaseId);
      const scope = { branchId, purchaseId };
      if (kind === 'respond') {
        assertRule(order.status === 'AWAITING_SUPPLIER' && Object.hasOwn(RESPONSES, input?.action),
          'PO chưa chờ phản hồi hoặc hành động không hợp lệ.', 409, 'B2B_REPLY_NOT_ALLOWED');
        const response = trade.responseInput(input, input.action);
        assertRule(response.revision === order.revision && response.items?.every((row) =>
          JSON.parse(order.terms_json).items.some((item) => item.productId === row.productId)) !== false,
        'Phản hồi không khớp phiên bản hoặc sản phẩm của PO.', 409, 'B2B_STALE_REVISION');
        const [type, status] = RESPONSES[input.action];
        yield query(tx, 'run', 'UPDATE gateway_orders SET status = ?, response_json = ?, updated_at = ? WHERE branch_id = ? AND purchase_id = ?', status, JSON.stringify(response), this.now(), branchId, purchaseId);
        return yield this.enqueue(tx, type, order.correlation_id, { ...response, ...scope });
      }
      if (kind === 'asns') return yield* this.createAsn(tx, order, scope, input);
      if (kind === 'invoices') return yield* this.createInvoice(tx, order, scope, input);
      return yield* this.resolveClaim(tx, order, scope, input);
  }

  *createAsn(tx, order, scope, input) {
    assertRule(order.status === 'AGREED', 'PO chưa được ERP xác nhận.', 409, 'B2B_PO_NOT_RECEIVABLE');
    const manifest = trade.asnInput(input);
    const byProduct = new Map(JSON.parse(order.terms_json).items.map((item) => [item.productId, item.qty]));
    const shipments = yield query(tx, 'all', 'SELECT manifest_json, receipt_json FROM gateway_asns WHERE branch_id = ? AND purchase_id = ?', scope.branchId, scope.purchaseId);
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
    const result = yield query(tx, 'run', `INSERT INTO gateway_asns (asn_no, branch_id, purchase_id, manifest_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(asn_no) DO NOTHING`, manifest.asnNo, scope.branchId, scope.purchaseId, JSON.stringify(manifest));
    assertRule(result.changes, 'Số ASN đã được sử dụng.', 409, 'B2B_ASN_DUPLICATE');
    return yield this.enqueue(tx, 'ASN_DISPATCHED', order.correlation_id, { ...manifest, ...scope });
  }

  *createInvoice(tx, order, scope, input) {
    const invoice = trade.invoiceInput(input);
    const asn = yield query(tx, 'get', 'SELECT manifest_json FROM gateway_asns WHERE asn_no = ? AND branch_id = ? AND purchase_id = ?', invoice.asnNo, scope.branchId, scope.purchaseId);
    assertRule(asn, 'ASN hóa đơn không thuộc PO này.', 409, 'B2B_ASN_REQUIRED');
    const manifest = JSON.parse(asn.manifest_json);
    assertRule(invoice.lines.every((item) => manifest.lines.some((line) => line.lineNo === item.lineNo)),
      'Hóa đơn có dòng không thuộc ASN.', 400, 'B2B_INVOICE_LINE_MISMATCH');
    const result = yield query(tx, 'run', `INSERT INTO gateway_invoices (invoice_no, asn_no, invoice_json)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, invoice.invoiceNo, invoice.asnNo, JSON.stringify(invoice));
    assertRule(result.changes, 'ASN hoặc số hóa đơn đã có chứng từ.', 409, 'B2B_INVOICE_DUPLICATE');
    return yield this.enqueue(tx, 'INVOICE_SUBMITTED', order.correlation_id, { ...invoice, ...scope });
  }

  *resolveClaim(tx, order, scope, input) {
    const id = trade.identifier(input?.debitNoteId, 'Debit note');
    const row = yield query(tx, 'get', 'SELECT claim_json FROM gateway_debit_notes WHERE id = ? AND branch_id = ? AND purchase_id = ? AND resolution_json IS NULL', id, scope.branchId, scope.purchaseId);
    assertRule(row, 'Không tìm thấy debit note đang mở.', 409, 'B2B_NOTE_ALREADY_RESOLVED');
    const claim = JSON.parse(row.claim_json);
    const action = input.action;
    assertRule(['ACCEPT_CREDIT', 'DISPUTE_CLAIM'].includes(action), 'Phản hồi khiếu nại không hợp lệ.', 400);
    const resolution = action === 'ACCEPT_CREDIT' ? { creditRef: trade.text(input.creditRef, 'Mã credit note', 3, 300), amount: claim.amount } :
      { reason: trade.text(input.reason, 'Lý do tranh chấp', 3, 300) };
    if (resolution.creditRef) {
      if (tx.engine === 'postgres') yield lock(tx, 'credit:' + resolution.creditRef);
      const used = yield query(tx, 'get', tx.engine === 'postgres'
        ? "SELECT 1 FROM gateway_debit_notes WHERE resolution_json::jsonb ->> 'creditRef' = ?"
        : "SELECT 1 FROM gateway_debit_notes WHERE json_extract(resolution_json, '$.creditRef') = ?", resolution.creditRef);
      assertRule(!used, 'Mã credit note đã được sử dụng.', 409, 'B2B_CREDIT_DUPLICATE');
    }
    const event = { ...resolution, ...scope, debitNoteId: id, action };
    yield query(tx, 'run', 'UPDATE gateway_debit_notes SET resolution_json = ? WHERE id = ?', JSON.stringify(event), id);
    return yield this.enqueue(tx, 'DEBIT_NOTE_RESOLVED', order.correlation_id, event);
  }
}

module.exports = { GatewayStore };
