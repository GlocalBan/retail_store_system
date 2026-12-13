'use strict';

const { SalesService } = require('./salesService');
const { WarehouseService } = require('./warehouseService');
const { StockTransferService } = require('./stockTransferService');
const { SystemService } = require('./systemService');
const { hasHeadquartersAccess } = require('./branchService');
const { NotFoundException, assertRule } = require('./errors');
const { withBranchScope: globalScope } = require('../dal/pgBranchScope');
const { runPostgresSteps } = require('../dal/transactionSteps');
const {
  acquireIdempotencyLock,
  lockShiftForUpdate,
  lockDiscountAndLoyalty,
  acquireStockAdvisoryLocks,
} = require('../dal/pgLocks');
const { writeAudit, nextDocument } = require('../dal/pgPosLedger');
const { createOperationsStock } = require('../dal/pgOperationsStock');
const { returnRepositories } = require('../dal/pgReturns');
const { receivingRepositories } = require('../dal/pgReceiving');
const { createTransferRepository, transferResponse } = require('../dal/pgStockTransfers');
const { toBool01, formatVnDate } = require('../dal/pgCodecs');

class PgReturns extends SalesService {
  runOpsTransaction(steps) {
    return runPostgresSteps(steps);
  }
  projectOpsResult(result, project) {
    return result.then(project);
  }
}

class PgReceiving extends WarehouseService {
  runOpsTransaction(steps) {
    return runPostgresSteps(steps);
  }
  projectOpsResult(result, project) {
    return result.then(project);
  }
  findDirectPoPayable(id) {
    return this.db.queryOne(
      'SELECT id FROM supplier_payables WHERE branch_id=$1 AND purchase_id=$2 AND receipt_id IS NULL LIMIT 1',
      [this.branchId, id],
    );
  }
  setReceiptBatchCode(id, code) {
    return this.db.execute('UPDATE purchase_receipt_items SET batch_code=$2 WHERE id=$1', [
      id,
      code,
    ]);
  }
}

class PgTransfers extends StockTransferService {
  runOpsTransaction(steps) {
    return runPostgresSteps(steps);
  }
  nextTransferId() {
    return nextDocument(this.db, 'transfer_doc_seq', 'STO-', 6);
  }
  async checkRole(actor) {
    assertRule(
      ['MANAGER', 'WAREHOUSE'].includes(actor.role_code),
      'Bạn không có quyền điều chuyển tồn kho.',
      403,
    );
    if (actor.role_code === 'WAREHOUSE') await checkBlindCount(this.db, this.branchId);
  }
  async get(actor, id) {
    await this.checkRole(actor);
    const row = await this.repos.transfers.find(id);
    if (!row) throw new NotFoundException();
    return row;
  }
}

async function checkBlindCount(tx, branchId) {
  const active = await tx.queryMany(
    `SELECT a.status,a.is_blind FROM stock_audits a WHERE a.branch_id=$1
    AND a.status IN ('DangDem','ChoDemLai','ChoDuyet') AND EXISTS (SELECT 1 FROM stock_audit_items i WHERE i.audit_id=a.id)`,
    [branchId],
  );
  assertRule(
    !active.some(
      (a) => a.status !== 'ChoDuyet' || a.is_blind === null || toBool01(a.is_blind) === 1,
    ),
    'Đang kiểm kê mù tại chi nhánh này.',
    409,
  );
}

async function lockStock(tx, keys) {
  // The advisory keys also cover missing lots and absent branch_inventory balances.
  // Include depleted and expired rows because returns can restore an original lot.
  for (const { branchId, productId } of await acquireStockAdvisoryLocks(tx, keys)) {
    await tx.queryMany(
      `SELECT id FROM product_batches WHERE branch_id=$1 AND product_id=$2
      ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC FOR UPDATE`,
      [branchId, productId],
    );
  }
}

async function refundShifts(tx, scope, approval, requestedId) {
  const { branchId, registerId, actor } = scope;
  const candidates = await tx.queryMany(
    `SELECT id,cashier_id,register_id FROM cashier_shifts WHERE branch_id=$1
    AND status='DangMo' AND ($2='' OR id=$2) ORDER BY id`,
    [branchId, requestedId],
  );
  const atRegister = candidates.filter((row) => row.register_id === registerId);
  const anchor = requestedId
    ? candidates[0]
    : atRegister.find((r) => r.cashier_id === actor.id) ||
      atRegister.find((r) => r.cashier_id === approval.created_by) ||
      (candidates.length === 1 ? candidates[0] : null);
  const locked = anchor && (await lockShiftForUpdate(tx, branchId, anchor.id));
  const open = locked?.status === 'DangMo' ? locked : null;
  return {
    findById: () => open,
    findOpenByCashier: (id) => (open?.cashier_id === id ? open : null),
    list: () => (open ? [open] : anchor ? [] : candidates),
  };
}

async function returns(tx, scope, op, body, id, base) {
  const { branchId, actor } = scope;
  const slip =
    op === 'create'
      ? null
      : await tx.queryOne('SELECT order_id FROM returns WHERE id=$1 AND branch_id=$2', [
          id,
          branchId,
        ]);
  if (op !== 'create' && !slip) throw new NotFoundException();
  const orderId = slip?.order_id ?? String(body.orderId || '').trim();
  await acquireIdempotencyLock(tx, 'return-order', orderId);
  const repos = { ...base, ...returnRepositories(tx, branchId) };
  const service = new PgReturns(tx, repos, new SystemService(tx, repos));
  if (op === 'create') return service.createReturn(actor, body);
  if (op === 'reject') return service.rejectReturn(actor, id, body.reason);
  const approval = await repos.returns.findById(id);
  assertRule(approval.status === 'ChoDuyet', 'Phiếu trả hàng đã xử lý.', 409, 'CONFLICT');
  assertRule(
    approval.created_by !== actor.id,
    'Người lập không được tự duyệt phiếu trả hàng.',
    403,
    'FORBIDDEN',
  );
  const order = await repos.orders.findById(orderId);
  if (!order) throw new NotFoundException();
  const requestedId = String(body.refundShiftId || '').trim();
  const cashBound =
    order.payment_method === 'CASH' ||
    order.payments.some((p) => p.method === 'CASH' && p.amount > 0);
  if (cashBound) repos.shifts = await refundShifts(tx, scope, approval, requestedId);
  await lockDiscountAndLoyalty(tx, {
    voucherIds: order.voucher_id ? [order.voucher_id] : [],
    promotionIds: order.promotion_id ? [order.promotion_id] : [],
    customerIds: order.customer_id ? [order.customer_id] : [],
  });
  await lockStock(
    tx,
    approval.items.map((item) => ({ branchId, productId: item.product_id })),
  );
  return service.approveReturn(actor, id, { refundShiftId: requestedId });
}

async function receiving(tx, scope, op, body, id, base, adapter, transport) {
  const { branchId, actor } = scope;
  const repos = { ...base, ...receivingRepositories(tx, branchId) };
  const receipt = op === 'confirm' && (await repos.supplierOps.findGrnById(id));
  if (op === 'confirm' && !receipt) throw new NotFoundException();
  const purchaseId =
    receipt?.purchase_id ?? String(body.purchaseId || body.purchase_id || '').trim();
  await acquireIdempotencyLock(tx, 'grn-purchase', purchaseId);
  if (purchaseId)
    await tx.queryOne('SELECT id FROM purchases WHERE id=$1 AND branch_id=$2 FOR UPDATE', [
      purchaseId,
      branchId,
    ]);
  const b2b = await tx.queryOne(
    'SELECT 1 FROM b2b_purchase_terms WHERE purchase_id=$1 AND branch_id=$2',
    [purchaseId, branchId],
  );
  let trade;
  if (body.asnNo || receipt?.b2b_asn_id || b2b) {
    assertRule(b2b && transport?.config, 'PO B2B cần quy trình đối chiếu ASN.', 409, 'B2B_RECEIPT_REQUIRED');
    const { pgStatements, pgTradeRepositories } = require('../b2b/pgErpRepository');
    const { ErpB2bService } = require('../b2b/erp');
    Object.assign(repos, pgTradeRepositories(adapter, tx, branchId));
    trade = new ErpB2bService(pgStatements(tx), repos, transport);
    const terms = await trade.repo.terms(purchaseId, branchId);
    assertRule(terms.partner_id === transport.config.partnerId, 'Sai đối tác PO.', 403, 'B2B_SCOPE_MISMATCH');
  }
  if (actor.role_code === 'WAREHOUSE') await checkBlindCount(tx, branchId);
  const service = new PgReceiving(tx, repos, trade);
  service.branchId = branchId;
  if (op === 'create') return service.createGoodsReceipt(actor, body);
  assertRule(
    receipt.received_by !== actor.id,
    'Người lập không được tự duyệt GRN.',
    403,
    'FORBIDDEN',
  );
  await lockStock(
    tx,
    receipt.items
      .filter((item) => item.received_qty > 0)
      .map((item) => ({ branchId, productId: item.product_id })),
  );
  return service.confirmGoodsReceipt(actor, id);
}

async function transfer(tx, adapter, scope, op, body, id, base) {
  const { branchId, actor } = scope;
  assertRule(
    ['MANAGER', 'WAREHOUSE'].includes(actor.role_code),
    'Bạn không có quyền điều chuyển tồn kho.',
    403,
  );
  if (id) await acquireIdempotencyLock(tx, 'stock-transfer', id);
  const document = id
    ? await tx.queryOne(
        `SELECT source_branch_id,destination_branch_id FROM stock_transfers
    WHERE id=$1 AND (source_branch_id=$2 OR destination_branch_id=$2)`,
        [id, branchId],
      )
    : {
        source_branch_id: branchId,
        destination_branch_id: String(body.destinationBranchId || '').trim(),
      };
  if (!document) throw new NotFoundException();
  const { source_branch_id: source, destination_branch_id: destination } = document;
  assertRule(source !== destination && destination, 'Chi nhánh nhận không hợp lệ.', 400);
  for (const branch of [source, destination]) {
    assertRule(
      branch === actor.branch_id || hasHeadquartersAccess(actor),
      'Chi nhánh ngoài phạm vi.',
      403,
      'BRANCH_ACCESS_DENIED',
    );
    assertRule(
      await tx.queryOne("SELECT id FROM branches WHERE id=$1 AND status='HoatDong'", [branch]),
      'Chi nhánh không hoạt động.',
      403,
      'BRANCH_ACCESS_DENIED',
    );
  }
  assertRule(
    op === 'create' || branchId === (op === 'dispatch' ? source : destination),
    'Chọn chi nhánh thực hiện điều chuyển.',
    403,
  );
  return globalScope(adapter, { tx, global: true }, async (global) => {
    const repos = {
      ...base,
      ...createOperationsStock(global, branchId),
      auditLogs: { append: (event) => writeAudit(global, event) },
      transfers: createTransferRepository(global, source, destination),
      branches: {
        findActive: (branch) =>
          global.queryOne("SELECT id FROM branches WHERE id=$1 AND status='HoatDong'", [branch]),
      },
    };
    const service = new PgTransfers(global, repos);
    service.branchId = branchId;
    if (op === 'create') return transferResponse(await service.create(actor, body));
    const row = await service.get(actor, id);
    await lockStock(
      global,
      row.items.flatMap((item) =>
        [source, destination].map((branchId) => ({ branchId, productId: item.product_id })),
      ),
    );
    const result = await (op === 'dispatch'
      ? service.dispatch(actor, id)
      : service.receive(actor, id, body));
    return transferResponse(result);
  });
}

async function runOperation(tx, adapter, scope, { kind, op, id }, body, transport) {
  const rows = await tx.queryMany('SELECT * FROM tham_so');
  const base = {
    ...createOperationsStock(tx, scope.branchId),
    auditLogs: { append: (event) => writeAudit(tx, event) },
    thamSo: {
      findByCode: (code) => rows.find((row) => row.ma_tham_so === code),
      findAll: () => rows,
    },
  };
  if (kind === 'returns') return returns(tx, scope, op, body, id, base);
  if (kind === 'grns') return receiving(tx, scope, op, body, id, base, adapter, transport);
  return transfer(tx, adapter, scope, op, body, id, base);
}

module.exports = { runOperation, PgTransfers };
