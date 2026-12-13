'use strict';

const { randomUUID } = require('node:crypto');
const { runSqliteSteps } = require('../dal/transactionSteps');
const { currentBranch, withBranchScope } = require('../dal/branchScope.js');
const { assertRule } = require('../bll/errors.js');
const { ErpB2bRepository } = require('./erpRepository.js');
const { B2bTransport } = require('./transport.js');
const { endpoint, transportConfig } = require('./protocol.js');
const trade = require('./trade.js');

const REPLIES = { PO_ACKNOWLEDGED: 'ACCEPT', PO_COUNTER_PROPOSED: 'COUNTER', PO_REJECTED: 'REJECT' };

function within(value, expected, tolerance) {
  return Math.abs(value - expected) <= expected * tolerance / 100;
}

function shelfLifeOk(line, today, minPct) {
  const start = Date.parse(line.mfg_date);
  const end = Date.parse(line.expiry_date);
  const remaining = end - Date.parse(today);
  return Number.isFinite(start) && end > start && remaining > 0 && start <= Date.parse(today) &&
    remaining * 100 >= (end - start) * minPct;
}

class ErpB2bService {
  constructor(storage, repos, settings, runtime) {
    this.db = storage;
    this.repos = repos;
    this.repo = new ErpB2bRepository(storage);
    if (storage.engine === 'postgres') {
      this.transport = settings;
      return;
    }
    const config = transportConfig('retailflow-erp', settings);
    this.transport = new B2bTransport(storage, config, (event) => this.applyEvent(event), runtime);
  }

  connection(code) {
    return require('./connections').effective(this.transport, code, this.db.tx ?? this.db);
  }

  enqueue(...args) {
    return this.db.engine === 'postgres' ? this.transport.enqueue(this.db.tx, ...args) : this.transport.enqueue(...args);
  }

  now() {
    return new Date(this.transport.clock()).toISOString();
  }

  supplierSettings(id) {
    return this.repo.runSteps(() => this.supplierSettingsSteps(id));
  }

  *supplierSettingsSteps(id) {
    const row = yield this.repos.suppliers.findById(id);
    assertRule(row, 'Không tìm thấy nhà cung cấp.', 404);
    const catalog = yield this.db.prepare(`SELECT product_id AS "productId", unit_cost AS "unitCost", min_order_qty AS "minOrderQty"
      FROM supplier_catalog_terms WHERE supplier_id = ? ORDER BY product_id`).all(id);
    return {
      supplierId: id, paymentTermsDays: row.payment_terms_days, leadTimeDays: row.lead_time_days,
      minShelfLifePct: row.min_shelf_life_pct, enabled: Boolean(row.b2b_enabled), partnerId: row.b2b_partner_code,
      endpointUrl: row.b2b_endpoint_url, priceTolerancePct: row.b2b_price_tolerance_pct,
      qtyTolerancePct: row.b2b_qty_tolerance_pct, catalog,
    };
  }

  configureSupplier(actor, id, input) {
    const steps = () => this.configureSupplierSteps(actor, id, input);
    return this.db.engine === 'postgres' ? this.repo.runSteps(steps) : runSqliteSteps(this.db, steps);
  }

  *configureSupplierSteps(actor, id, input) {
    assertRule(actor.is_hq, 'Chỉ quản lý trụ sở được cấu hình đối tác B2B.', 403);
    const current = yield this.supplierSettings(id);
    const next = { ...current, ...input };
    const url = next.endpointUrl ? endpoint(next.endpointUrl) : null;
    const config = yield this.connection(next.partnerId);
    assertRule(typeof next.enabled === 'boolean' && ((!next.endpointUrl && !next.partnerId) ||
      (config && url === config.target && next.partnerId === config.partnerId)),
    'Mã và URL nhà cung cấp phải khớp đối tác đã cấu hình trên máy chủ.', 400, 'B2B_PARTNER_NOT_AUTHORIZED');
    const pairs = Array.isArray(next.catalog) && next.catalog.length === 0 ? [] : trade.lines(next.catalog);
    const catalog = pairs.map((row) => ({
      productId: trade.identifier(row?.productId, 'Sản phẩm'),
      unitCost: row?.unitCost == null ? null : trade.number(row.unitCost, 'Giá hợp đồng'),
      minOrderQty: trade.number(row?.minOrderQty, 'MOQ', 1, 1000000000),
    }));
    assertRule(new Set(catalog.map((row) => row.productId)).size === catalog.length, 'SKU trùng.', 400);
    for (const row of catalog) assertRule(yield this.repos.products.findById(row.productId), 'SKU không tồn tại.', 400);
    {
      const conflict = next.partnerId && (yield this.db.prepare('SELECT id FROM suppliers WHERE b2b_partner_code = ? AND id != ?')
        .get(next.partnerId, id));
      assertRule(!conflict, 'Mã đối tác B2B đã được gán cho nhà cung cấp khác.', 409);
      yield this.db.prepare(`UPDATE suppliers SET lead_time_days = ?, min_shelf_life_pct = ?, b2b_enabled = ?,
        b2b_partner_code = ?, b2b_endpoint_url = ?, b2b_price_tolerance_pct = ?, b2b_qty_tolerance_pct = ? WHERE id = ?`)
        .run(trade.number(next.leadTimeDays, 'Số ngày giao', 0, 365), trade.number(next.minShelfLifePct, 'Hạn dùng tối thiểu', 0, 100),
          this.db.engine === 'postgres' ? next.enabled : Number(next.enabled), next.partnerId || null, url, trade.number(next.priceTolerancePct, 'Dung sai giá', 0, 100),
          trade.number(next.qtyTolerancePct, 'Dung sai số lượng', 0, 100), id);
      yield this.db.prepare('DELETE FROM supplier_catalog_terms WHERE supplier_id = ?').run(id);
      const add = this.db.prepare('INSERT INTO supplier_catalog_terms (supplier_id, product_id, unit_cost, min_order_qty) VALUES (?, ?, ?, ?)');
      for (const row of catalog) yield add.run(id, row.productId, row.unitCost, row.minOrderQty);
      yield this.repos.auditLogs.append({ actor, action: 'B2B_SUPPLIER_TERMS_UPDATE', entityType: 'Supplier', entityId: id });
    }
    return this.supplierSettings(id);
  }

  detail(po) {
    return this.repo.runSteps(() => this.detailSteps(po));
  }

  *detailSteps(po) {
    const terms = yield this.repo.terms(po.id, po.branch_id);
    const supplier = yield this.repos.suppliers.findById(po.supplier_id);
    const catalog = yield this.db.prepare('SELECT * FROM supplier_catalog_terms WHERE supplier_id = ?').all(po.supplier_id);
    const warnings = [];
    for (const row of catalog) {
      const item = po.items?.find((line) => line.product_id === row.product_id);
      if (!item) continue;
      if (item.qty < row.min_order_qty) warnings.push(`${item.sku || item.product_id}: dưới MOQ ${row.min_order_qty}.`);
      if (row.unit_cost !== null && item.unit_cost !== row.unit_cost) warnings.push(`${item.sku || item.product_id}: lệch đơn giá hợp đồng.`);
    }
    if (!terms && !warnings.length && !supplier?.b2b_partner_code) return undefined;
    const asns = terms ? yield this.repo.asns(terms) : [];
    for (const row of asns) row.lines = yield this.repo.asnItems(row.id);
    return { branchId: po.branch_id, revision: terms?.revision ?? null, correlationId: terms?.correlation_id ?? null,
      leadTimeDays: supplier?.lead_time_days, warnings,
      asns,
      debitNotes: terms ? yield this.repo.notes(terms) : [] };
  }

  dispatch(po) {
    return this.repo.runSteps(() => this.dispatchSteps(po));
  }

  *dispatchSteps(po) {
    const supplier = yield this.repos.suppliers.findById(po.supplier_id);
    if (!supplier?.b2b_enabled || !supplier.b2b_partner_code) return;
    const config = yield this.connection(supplier.b2b_partner_code);
    assertRule(config && supplier.b2b_partner_code === config.partnerId && endpoint(supplier.b2b_endpoint_url) === config.target,
      'Đối tác B2B chưa sẵn sàng nhận PO.', 409, 'B2B_NOT_CONFIGURED');
    yield this.sendPurchase('PO_DISPATCHED', (yield this.repo.openPurchase(po, config, supplier)), po);
  }

  sendPurchase(type, terms, po) {
    return this.repo.runSteps(() => this.sendPurchaseSteps(type, terms, po));
  }

  *sendPurchaseSteps(type, terms, po) {
    assertRule(yield this.connection(terms.partner_id),
      'Sai đối tác PO.', 403, 'B2B_SCOPE_MISMATCH');
    const items = trade.lines(po.items).map((row) => ({ productId: row.product_id, sku: row.sku, productName: row.product_name,
      qty: row.qty, unitCost: row.unit_cost }));
    yield this.enqueue(type, terms.correlation_id, { branchId: terms.branch_id, purchaseId: po.id,
      revision: terms.revision, expectedDeliveryDate: po.expected_delivery_date || '', status: po.status, items }, terms.partner_id);
  }

  sendChangedPurchase(po) {
    return this.repo.runSteps(() => this.sendChangedPurchaseSteps(po));
  }

  *sendChangedPurchaseSteps(po) {
    const terms = yield this.repo.terms(po.id, po.branch_id);
    if (terms) yield this.sendPurchase('PO_DISPATCHED', (yield this.repo.revise(terms)), po);
  }

  agreed(po) {
    return this.repo.runSteps(() => this.agreedSteps(po));
  }

  *agreedSteps(po) {
    const terms = yield this.repo.terms(po.id, po.branch_id);
    if (!terms) return;
    assertRule(terms.verified_revision === terms.revision, 'Phiên bản PO chưa có phản hồi B2B hợp lệ.', 409, 'B2B_REPLY_REQUIRED');
    yield this.sendPurchase('PO_REVISION_ACCEPTED', terms, po);
  }

  applyEvent(event) {
    return this.repo.runSteps(() => this.applyEventSteps(event));
  }

  *applyEventSteps(event) {
    const payload = event.payload;
    const purchaseId = trade.identifier(payload.purchaseId, 'Đơn đặt hàng');
    const terms = yield this.repo.terms(purchaseId, payload.branchId);
    assertRule(terms?.partner_id === event.partnerId && terms.correlation_id === event.correlationId,
      'Đối tác, PO hoặc chi nhánh B2B không khớp.', 403, 'B2B_SCOPE_MISMATCH');
    return withBranchScope({ branchId: terms.branch_id }, () =>
      this.repo.runSteps(() => this.applyScoped(event, terms, purchaseId, payload)));
  }

  *applyScoped(event, terms, purchaseId, payload) {
    const po = yield this.repos.purchases.findById(purchaseId);
    assertRule(po, 'Không tìm thấy PO trong chi nhánh nhận sự kiện.', 404);
    const action = REPLIES[event.eventType];
    if (action) {
      const response = trade.responseInput(payload, action);
      assertRule(terms.revision === response.revision && response.items?.every((item) =>
        po.items.some((row) => row.product_id === item.productId)) !== false,
      'Phản hồi không khớp phiên bản hoặc dòng PO.', 409, 'B2B_STALE_REVISION');
      const actor = this.repos.supplierActor ? yield this.repos.supplierActor(po.supplier_id)
        : yield this.db.prepare(`SELECT id,username,full_name,supplier_id,role_code FROM users WHERE supplier_id = ?
          AND role_code = 'SUPPLIER' AND status = 'ACTIVE' ORDER BY id LIMIT 1`).get(po.supplier_id);
      assertRule(actor, 'Cần tài khoản đại diện nhà cung cấp đang hoạt động.', 409, 'B2B_SUPPLIER_ACTOR_REQUIRED');
      yield this.repo.verifyRevision(terms);
      yield this.warehouse.respondToPurchase(actor, po.id, response, { verifiedB2b: true });
      if (action === 'ACCEPT') yield this.agreed(yield this.repos.purchases.findById(po.id));
      return;
    }
    if (event.eventType === 'ASN_DISPATCHED') yield this.acceptAsn(terms, po, payload);
    else if (event.eventType === 'INVOICE_SUBMITTED') yield this.acceptInvoice(terms, payload);
    else yield this.resolveNote(terms, po, payload);
  }

  acceptAsn(terms, po, payload) {
    return this.repo.runSteps(() => this.acceptAsnSteps(terms, po, payload));
  }

  *acceptAsnSteps(terms, po, payload) {
    assertRule(['DaThongNhat', 'DangNhanHang'].includes(po.status) && terms.verified_revision === terms.revision,
      'PO chưa thống nhất hoặc đã nhận đủ hàng.', 409, 'B2B_PO_NOT_RECEIVABLE');
    const asn = trade.asnInput(payload);
    const shipped = new Map((yield this.repo.shippedByProduct(terms)).map((row) => [row.product_id, row.quantity]));
    for (const line of asn.lines) {
      const item = po.items.find((row) => row.product_id === line.productId);
      const product = yield this.repos.products.findById(line.productId);
      const quantity = (shipped.get(line.productId) || 0) + line.shippedQty;
      assertRule(item && quantity <= item.qty && (!product.has_expiry || (line.mfgDate && line.expiryDate)),
        'Sản phẩm, lô hoặc số lượng ASN không hợp lệ cho PO.', 409, 'B2B_ASN_INVALID_FOR_PO');
      shipped.set(line.productId, quantity);
    }
    const duplicate = yield this.db.prepare('SELECT 1 FROM purchase_asns WHERE partner_id = ? AND asn_no = ?').get(terms.partner_id, asn.asnNo);
    assertRule(!duplicate, 'Số ASN đã được dùng.', 409, 'B2B_ASN_DUPLICATE');
    yield this.repo.createAsn(randomUUID(), terms, asn, this.now());
  }

  acceptInvoice(terms, payload) {
    return this.repo.runSteps(() => this.acceptInvoiceSteps(terms, payload));
  }

  *acceptInvoiceSteps(terms, payload) {
    const invoice = trade.invoiceInput(payload);
    const asn = yield this.repo.findAsn(terms, invoice.asnNo);
    assertRule(asn, 'Chưa nhận ASN của hóa đơn này.', 409, 'B2B_ASN_REQUIRED');
    const shipped = yield this.repo.asnItems(asn.id);
    assertRule(invoice.lines.every((row) => shipped.some((item) => item.line_no === row.lineNo)),
      'Hóa đơn có dòng không thuộc ASN.', 400, 'B2B_INVOICE_LINE_MISMATCH');
    const duplicate = yield this.db.prepare('SELECT 1 FROM supplier_invoices WHERE partner_id = ? AND invoice_no = ?')
      .get(terms.partner_id, invoice.invoiceNo);
    assertRule(!duplicate && !(yield this.repo.invoice(asn.id)), 'ASN hoặc số hóa đơn đã được ghi nhận.', 409, 'B2B_INVOICE_DUPLICATE');
    yield this.repo.createInvoice(randomUUID(), terms, asn, invoice);
    const receipt = yield this.repo.existingReceipt(asn.id, terms.branch_id);
    if (receipt?.status === 'DaDuyet') yield this.match(terms, yield this.repos.supplierOps.findGrnById(receipt.id));
  }

  prepareGrn(po, asnNo, inputLines, today) {
    return this.repo.runSteps(() => this.prepareGrnSteps(po, asnNo, inputLines, today));
  }

  *prepareGrnSteps(po, asnNo, inputLines, today) {
    const terms = yield this.repo.terms(po.id, po.branch_id);
    if (!terms && !asnNo) return null;
    const asn = terms && (yield this.repo.findAsn(terms, asnNo ?? ''));
    assertRule(asn && !(yield this.repo.existingReceipt(asn.id, terms.branch_id)),
      'Chọn ASN của đúng PO và chi nhánh chưa lập GRN.', 409, 'B2B_ASN_REQUIRED');
    const manifest = yield this.repo.asnItems(asn.id);
    assertRule(inputLines.length === manifest.length, 'Cần khai nhận và từ chối cho tất cả dòng ASN.', 400, 'B2B_QC_INCOMPLETE');
    const items = [];
    for (const line of manifest) {
      const counts = inputLines.find((row) => row?.asnLineNo === line.line_no);
      const receivedQty = trade.number(counts?.receivedQty, 'Số lượng nhận', 0, line.shipped_qty);
      const rejectedQty = trade.number(counts?.rejectedQty, 'Số lượng từ chối', 0, line.shipped_qty);
      assertRule(receivedQty + rejectedQty === line.shipped_qty, 'Tổng nhận và từ chối phải bằng lượng ASN.', 400, 'B2B_QC_QTY_MISMATCH');
      const qcNote = trade.text(counts.qcNote, 'Lý do từ chối', rejectedQty ? 3 : 0, 300);
      const qcOverride = trade.text(counts.qcOverride, 'Lý do ngoại lệ hạn dùng', 0, 300);
      const product = yield this.repos.products.findById(line.product_id);
      this.checkShelfLife(line, product.has_expiry, receivedQty, qcOverride, today, terms);
      items.push({ productId: line.product_id, receivedQty, rejectedQty, qcNote, qcOverride, asnLineNo: line.line_no,
        unitCost: po.items.find((item) => item.product_id === line.product_id).unit_cost,
        batchCode: line.batch_code, mfgDate: line.mfg_date, expiryDate: line.expiry_date });
    }
    return { asn, items };
  }

  checkShelfLife(line, hasExpiry, qty, reason, today, terms) {
    if (!hasExpiry || qty === 0) return;
    assertRule(line.expiry_date > today && line.mfg_date <= today &&
      (shelfLifeOk(line, today, terms.min_shelf_life_pct) || reason.length >= 3),
    'Lô không đạt hạn dùng còn lại. Từ chối hoặc ghi lý do ngoại lệ để người duyệt kiểm tra.', 409, 'B2B_SHELF_LIFE_HOLD');
  }

  verifyGrn(po, grn, today) {
    return this.repo.runSteps(() => this.verifyGrnSteps(po, grn, today));
  }

  *verifyGrnSteps(po, grn, today) {
    const terms = yield this.repo.terms(po.id, po.branch_id);
    if (!terms) return null;
    assertRule(grn.b2b_asn_id, 'Phiếu nhận B2B cần tham chiếu ASN.', 409, 'B2B_ASN_REQUIRED');
    for (const row of grn.items) this.checkShelfLife(row, row.has_expiry, row.received_qty, row.b2b_qc_override, today, terms);
    return terms;
  }

  confirmGrn(terms, grn) {
    return this.repo.runSteps(() => this.confirmGrnSteps(terms, grn));
  }

  *confirmGrnSteps(terms, grn) {
    const asn = yield this.db.prepare('SELECT asn_no FROM purchase_asns WHERE id = ? AND branch_id = ? AND purchase_id = ?')
      .get(grn.b2b_asn_id, terms.branch_id, terms.purchase_id);
    yield this.enqueue('GRN_RECEIVED', terms.correlation_id, { branchId: terms.branch_id, purchaseId: terms.purchase_id,
      asnNo: asn.asn_no, receiptId: grn.id, confirmedAt: grn.confirmed_at,
      lines: grn.items.map((row) => ({ lineNo: row.b2b_asn_line_no, acceptedQty: row.received_qty,
        rejectedQty: row.rejected_qty, reason: row.qc_note, overrideReason: row.b2b_qc_override })) }, terms.partner_id);
    const rejected = grn.items.filter((row) => row.rejected_qty > 0);
    if (rejected.length) yield this.issueNote(terms, { receiptId: grn.id, kind: 'DOCK_REJECTION', source: grn.id,
      amount: rejected.reduce((sum, row) => sum + row.rejected_qty * row.unit_cost, 0),
      reason: rejected.map((row) => `${row.batch_code}: ${row.qc_note}`).join(' · ').slice(0, 300) });
    yield this.match(terms, grn);
  }

  match(terms, grn) {
    return this.repo.runSteps(() => this.matchSteps(terms, grn));
  }

  *matchSteps(terms, grn) {
    const payable = yield this.repos.supplierOps.findPayableByReceipt(grn.id);
    const invoice = yield this.repo.invoice(grn.b2b_asn_id);
    const now = this.now();
    const record = (status, reason, amount = null) => this.repo.recordMatch({ grn, payable, invoice, status, reason, amount, now });
    const notes = (yield this.repo.notes(terms, grn.id)).filter((row) => row.kind !== 'SUPPLIER_RETURN');
    if (notes.some((row) => row.status === 'DISPUTED')) return record('DISPUTED', 'DISPUTED_CLAIM');
    if (!invoice) return record('VARIANCE_HOLD', 'AWAITING_INVOICE');
    if (payable.b2b_match_status === 'MATCHED') return;
    const billed = new Map((yield this.repo.invoiceItems(invoice.id)).map((row) => [row.line_no, row]));
    let expectedGross = 0;
    let compatible = true;
    for (const physical of grn.items) {
      const bill = billed.get(physical.b2b_asn_line_no);
      const expected = physical.received_qty;
      if (!within(bill?.qty ?? 0, expected, terms.qty_tolerance_pct) ||
        (expected && bill && !within(bill.unit_cost, physical.unit_cost, terms.price_tolerance_pct))) compatible = false;
      // Use the invoice's declared tax ratio on accepted, agreed-price units. Round at line level.
      const rate = bill?.unit_cost ? bill.vat_amount / (bill.unit_cost * bill.qty) : 0;
      const net = expected * physical.unit_cost;
      expectedGross += net + Math.round(net * rate);
    }
    const acceptedCredit = notes.filter((row) => row.status === 'CREDIT_ACCEPTED').reduce((sum, row) => sum + row.credit_amount, 0);
    const amount = Math.max(0, invoice.total_amount - acceptedCredit);
    if ((compatible && within(amount, expectedGross, terms.price_tolerance_pct)) || (acceptedCredit > 0 && amount === expectedGross)) {
      return record('MATCHED', acceptedCredit ? 'CREDIT_RECONCILED' : 'MATCHED', amount);
    }
    yield record('VARIANCE_HOLD', 'INVOICE_VARIANCE');
    const dockAllowance = notes.filter((row) => row.kind === 'DOCK_REJECTION' && row.status === 'OPEN')
      .reduce((sum, row) => sum + row.amount, 0);
    if (amount > expectedGross + dockAllowance || (amount < expectedGross && !dockAllowance)) {
      yield this.issueNote(terms, { receiptId: grn.id, kind: 'INVOICE_VARIANCE', source: invoice.id,
        amount: Math.max(0, amount - expectedGross - dockAllowance), reason: 'Số lượng, đơn giá hoặc tổng hóa đơn không khớp GRN.' });
    }
  }

  issueNote(terms, { receiptId = null, supplierReturnId = null, kind, source, amount, reason }) {
    return this.repo.runSteps(() => this.issueNoteSteps(terms, { receiptId, supplierReturnId, kind, source, amount, reason }));
  }

  *issueNoteSteps(terms, { receiptId = null, supplierReturnId = null, kind, source, amount, reason }) {
    const data = { id: randomUUID(), branchId: terms.branch_id, purchaseId: terms.purchase_id,
      receiptId, supplierReturnId, kind, sourceKey: `${kind}:${source}`, amount, reason, createdAt: this.now() };
    if (yield this.repo.insertNote(data)) yield this.enqueue('DEBIT_NOTE_ISSUED', terms.correlation_id,
      { branchId: data.branchId, purchaseId: data.purchaseId, debitNoteId: data.id, receiptId, supplierReturnId, kind, amount, reason }, terms.partner_id);
  }

  supplierReturn(row) {
    const terms = row.purchase_id && this.repo.terms(row.purchase_id, row.branch_id || currentBranch());
    if (!terms) return false;
    const receipts = this.db.prepare(`SELECT DISTINCT r.id FROM purchase_receipts r
      JOIN purchase_receipt_items i ON i.receipt_id = r.id JOIN supplier_return_items s
        ON s.product_id = i.product_id AND s.batch_code = i.batch_code
      WHERE s.return_id = ? AND r.branch_id = ? AND r.purchase_id = ? AND r.status = 'DaDuyet'`)
      .all(row.id, terms.branch_id, terms.purchase_id);
    this.issueNote(terms, { receiptId: receipts.length === 1 ? receipts[0].id : null, supplierReturnId: row.id,
      kind: 'SUPPLIER_RETURN', source: row.id, amount: row.total_amount, reason: row.reason });
    return true;
  }

  resolveNote(terms, po, payload) {
    return this.repo.runSteps(() => this.resolveNoteSteps(terms, po, payload));
  }

  *resolveNoteSteps(terms, po, payload) {
    const id = trade.identifier(payload.debitNoteId, 'Mã debit note');
    const accepted = payload.action === 'ACCEPT_CREDIT';
    assertRule(accepted || payload.action === 'DISPUTE_CLAIM', 'Phản hồi debit note không hợp lệ.', 400);
    const reference = trade.text(accepted ? payload.creditRef : payload.reason, 'Chứng từ hoặc lý do xử lý', 3, 300);
    const previous = (yield this.repo.notes(terms)).find((row) => row.id === id);
    assertRule(previous?.status === 'OPEN', 'Debit note không còn chờ xử lý.', 409, 'B2B_NOTE_ALREADY_RESOLVED');
    const amount = accepted ? trade.number(payload.amount, 'Số tiền credit', previous.amount, previous.amount) : 0;
    if (accepted) {
      const duplicate = this.repos.creditUsed ? yield this.repos.creditUsed(reference)
        : yield this.db.prepare("SELECT 1 FROM debit_notes WHERE credit_ref = ? AND status = 'CREDIT_ACCEPTED'").get(reference);
      assertRule(!duplicate, 'Mã credit đã được sử dụng.', 409, 'B2B_CREDIT_DUPLICATE');
    }
    const note = yield this.repo.resolveNote(id, terms, accepted ? 'CREDIT_ACCEPTED' : 'DISPUTED', reference, amount, this.now());
    if (note.kind === 'SUPPLIER_RETURN') {
      const payable = note.receipt_id && (yield this.repos.supplierOps.findPayableByReceipt(note.receipt_id));
      if (accepted && payable?.b2b_match_status === 'MATCHED') {
        yield this.repos.supplierOps.reducePayableForReturn(payable.id, amount, { supplierReturnId: note.supplier_return_id, note: reference });
      } else if (accepted && amount) {
        yield this.repos.supplierOps.createSupplierCredit({ supplierId: po.supplier_id, supplierReturnId: note.supplier_return_id,
          payableId: null, amount, note: reference });
      } else if (!accepted && payable) {
        yield this.db.prepare("UPDATE supplier_payables SET b2b_match_status = 'DISPUTED' WHERE id = ? AND branch_id = ?")
          .run(payable.id, terms.branch_id);
        yield this.db.prepare("UPDATE three_way_matches SET status = 'DISPUTED', reason = 'DISPUTED_CLAIM' WHERE payable_id = ? AND branch_id = ?")
          .run(payable.id, terms.branch_id);
      }
    } else if (note.receipt_id) {
      yield this.match(terms, yield this.repos.supplierOps.findGrnById(note.receipt_id));
    }
  }
}

module.exports = { ErpB2bService };
