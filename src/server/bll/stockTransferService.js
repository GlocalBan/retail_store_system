'use strict';
const { computeWeightedCostFromValue } = require('../../domain/inventoryCost');
const { runSqliteSteps } = require('../dal/transactionSteps');

const { randomUUID } = require('node:crypto');
const { currentBranch } = require('../dal/branchScope.js');
const { assertRule } = require('./errors.js');
const { resolveProductQuantity } = require('./productQuantities.js');

const STATUSES = new Set(['Draft', 'InTransit', 'Received', 'ReceivedWithDiscrepancy']);

function wholeQuantity(value, minimum) {
  const quantity = Number(value);
  assertRule(value !== '' && value != null && Number.isSafeInteger(quantity) && quantity >= minimum && quantity <= 1000000,
    'Số lượng điều chuyển phải là số nguyên hợp lệ.', 400);
  return quantity;
}

function vnToday() {
  return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
}

class StockTransferService {
  runOpsTransaction(steps) { return runSqliteSteps(this.db, steps); }

  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
  }

  list(actor, status, pagination) {
    this.checkRole(actor);
    assertRule(!status || STATUSES.has(status), 'Trạng thái điều chuyển không hợp lệ.', 400);
    return { items: this.repos.transfers.list(currentBranch(), status, pagination), branches: this.repos.branches.listActive() };
  }

  get(actor, id) {
    this.checkRole(actor);
    const transfer = this.repos.transfers.find(id, currentBranch());
    assertRule(transfer, 'Không tìm thấy phiếu điều chuyển tại chi nhánh này.', 404);
    return transfer;
  }

  nextTransferId() { return `STO-${randomUUID()}`; }

  create(actor, input) {
    const destination = String(input?.destinationBranchId || '').trim();
    const source = currentBranch();
    const note = String(input?.note || '').trim().slice(0, 300);
    const lines = input?.items;
    assertRule(Array.isArray(lines) && lines.length >= 1 && lines.length <= 100, 'Phiếu điều chuyển cần từ 1 đến 100 dòng.', 400);
    return this.runOpsTransaction(function* () {
      yield this.checkRole(actor);
      assertRule(destination !== source && (yield this.repos.branches.findActive(destination)), 'Chi nhánh nhận không hợp lệ.', 400);
      const seen = new Set();
      const items = [];
      for (const line of lines) {
        const productId = String(line?.productId || '').trim();
        assertRule(!seen.has(productId) && (yield this.repos.products.findById(productId)), 'Sản phẩm không tồn tại hoặc bị trùng.', 400);
        seen.add(productId);
        const requested = wholeQuantity(line?.quantity, 1);
        const unitCode = String(line?.unitCode || '').trim().toUpperCase();
        const unit = unitCode ? (yield this.repos.products.findUnit(productId, unitCode)) : null;
        const { baseQuantity } = resolveProductQuantity({ findUnit: () => unit }, productId, requested, line?.unitCode);
        items.push({ productId, quantity: wholeQuantity(baseQuantity, 1) });
      }
      const id = yield this.nextTransferId();
      yield this.repos.transfers.create({ id, source, destination, actorId: actor.id, note, createdAt: new Date().toISOString(), items });
      yield this.log(actor, id, 'STOCK_TRANSFER_CREATE', { source, destination });
      return (yield this.get(actor, id));
    }.bind(this));
  }

  dispatch(actor, id) {
    return this.runOpsTransaction(function* () {
      const transfer = yield this.get(actor, id);
      assertRule(transfer.source_branch_id === currentBranch(), 'Chỉ chi nhánh xuất được phép giao hàng.', 403);
      assertRule(transfer.status === 'Draft', 'Phiếu đã được xuất khỏi kho.', 409);
      const today = vnToday();
      for (const item of transfer.items) {
        yield this.repos.batches.sweepExpiredBatches(today, item.product_id);
        const product = yield this.repos.products.findById(item.product_id);
        assertRule(product.stock_qty >= item.quantity, `Tồn khả dụng của ${item.product_name} không đủ để điều chuyển.`, 409, 'INSUFFICIENT_STOCK');
        const allocations = [];
        let remaining = item.quantity;
        let totalLotCost = 0;
        for (const batch of (yield this.repos.batches.findSalableFefo(item.product_id, today))) {
          if (remaining === 0) break;
          const qty = Math.min(remaining, batch.qty_remaining);
          yield this.repos.batches.updateQtyAndStatus(batch.id, batch.qty_remaining - qty, batch.qty_remaining === qty ? 'DaHet' : batch.status);
          allocations.push({ batch, qty });
          remaining -= qty;
          totalLotCost += qty * batch.unit_cost;
        }
        assertRule(!remaining, `Số lượng lô khả dụng của ${item.product_name} không đủ.`, 409, 'INSUFFICIENT_STOCK');
        yield this.repos.transfers.saveDispatchLine(item.id, Math.round(totalLotCost / item.quantity), product.cost_price, allocations);
        yield this.repos.products.updateStock(product.id, product.stock_qty - item.quantity);
        yield this.movement(actor, transfer, product, -item.quantity, 'CHUYEN_KHO_XUAT');
      }
      yield this.repos.transfers.dispatch(id, actor.id, new Date().toISOString());
      yield this.log(actor, id, 'STOCK_TRANSFER_DISPATCH', { branchId: currentBranch() });
      return (yield this.get(actor, id));
    }.bind(this));
  }

  receive(actor, id, input) {
    return this.runOpsTransaction(function* () {
      const transfer = yield this.get(actor, id);
      assertRule(transfer.destination_branch_id === currentBranch(), 'Chỉ chi nhánh nhận được phép xác nhận nhận hàng.', 403);
      assertRule(transfer.status === 'InTransit', 'Phiếu chưa xuất kho hoặc đã nhận.', 409);
      assertRule(actor.id !== transfer.dispatched_by, 'Người xuất và người nhận phải là hai nhân viên khác nhau.', 403, 'STO_SEPARATION_OF_DUTIES');
      const supplied = input?.items;
      assertRule(Array.isArray(supplied) && supplied.length === transfer.items.length, 'Cần kiểm đếm toàn bộ các dòng điều chuyển.', 400);
      const counts = new Map(supplied.map((item) => [String(item?.productId || ''), item]));
      const quantities = transfer.items.map((item) => wholeQuantity(counts.get(item.product_id)?.quantity, 0));
      const hasVariance = transfer.items.some((item, index) => item.quantity !== quantities[index]);
      const reason = String(input?.varianceReason || '').trim();
      assertRule(!hasVariance || (reason.length >= 3 && reason.length <= 300), 'Chênh lệch nhận hàng cần lý do dài 3–300 ký tự.', 400);
      const today = vnToday();
      for (const [index, item] of transfer.items.entries()) {
        yield this.repos.batches.sweepExpiredBatches(today, item.product_id);
        const product = yield this.repos.products.findById(item.product_id);
        const qtyReceived = quantities[index];
        let remaining = qtyReceived;
        let salableQty = 0;
        let salableValue = 0;
        let quarantined = 0;
        for (const allocation of item.batches) {
          const qty = Math.min(remaining, allocation.quantity);
          yield this.repos.transfers.saveReceivedBatch(allocation.id, qty);
          if (!qty) continue;
          const expired = allocation.expiry_date && allocation.expiry_date <= today;
          (yield this.repos.batches.create({ productId: product.id, batchCode: allocation.batch_code, initialQty: qty,
            expiryDate: allocation.expiry_date, mfgDate: allocation.mfg_date, unitCost: allocation.unit_cost,
            status: expired ? 'HetHan' : 'ConHan' }));
          if (expired) quarantined += qty;
          else {
            salableQty += qty;
            // Old dispatches only recorded lot cost. New dispatches also freeze the source WAC.
            salableValue += qty * (item.carrying_unit_cost ?? allocation.unit_cost);
          }
          remaining -= qty;
        }
        if (remaining > 0) {
          const expiryDate = String(counts.get(item.product_id).surplusExpiryDate || '').trim();
          const parsed = Date.parse(expiryDate + 'T00:00:00Z');
          assertRule(!product.has_expiry || (/^\d{4}-\d{2}-\d{2}$/.test(expiryDate) && expiryDate > today &&
            Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === expiryDate),
          'Hàng dư có hạn sử dụng cần ghi nhận hạn còn hiệu lực.', 400);
          const surplusUnitCost = item.carrying_unit_cost ?? item.unit_cost;
          (yield this.repos.batches.create({ productId: product.id, batchCode: `${id}-${item.id}-DU`, initialQty: remaining,
            expiryDate: product.has_expiry ? expiryDate : '', unitCost: surplusUnitCost }));
          salableQty += remaining;
          salableValue += remaining * surplusUnitCost;
        }
        if (quarantined) (yield this.repos.products.addDamagedStock(product.id, quarantined));
        if (salableQty) {
          const newStock = product.stock_qty + salableQty;
          yield this.repos.products.updateStock(product.id, newStock);
          yield this.repos.products.update(product.id, { cost_price: computeWeightedCostFromValue(product.stock_qty, product.cost_price, salableQty, salableValue) });
        }
        yield this.repos.transfers.saveReceivedLine(item, qtyReceived);
        yield this.movement(actor, transfer, product, salableQty, 'CHUYEN_KHO_NHAP', `Đếm ${qtyReceived}, cách ly ${quarantined}`);
      }
      const status = hasVariance ? 'ReceivedWithDiscrepancy' : 'Received';
      yield this.repos.transfers.receive(id, status, actor.id, reason.slice(0, 300), new Date().toISOString());
      yield this.log(actor, id, 'STOCK_TRANSFER_RECEIVE', { branchId: currentBranch(), status, reason });
      return (yield this.get(actor, id));
    }.bind(this));
  }

  checkRole(actor) {
    assertRule(['MANAGER', 'WAREHOUSE'].includes(actor.role_code), 'Bạn không có quyền điều chuyển tồn kho.', 403);
    assertRule(actor.role_code !== 'WAREHOUSE' || this.repos.stockAudits.getBlindLockedProductIds().size === 0,
      'Đang kiểm kê mù tại chi nhánh này.', 409);
  }

  movement(actor, transfer, product, delta, docType, note = '') {
    return this.repos.stockMovements.append({ productId: product.id, stockBefore: product.stock_qty, delta,
      stockAfter: product.stock_qty + delta, docType, docId: transfer.id, actorId: actor.id, actorName: actor.full_name, note });
  }

  log(actor, id, action, after) {
    return this.repos.auditLogs.append({ actor, action, entityType: 'StockTransfer', entityId: id, after });
  }
}

module.exports = { StockTransferService };
