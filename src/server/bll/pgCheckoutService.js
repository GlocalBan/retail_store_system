'use strict';

const { createHash } = require('node:crypto');
const { SalesService } = require('./salesService');
const { SystemService } = require('./systemService');
const { assertRule } = require('./errors');
const { loadCheckoutState } = require('../dal/pgCheckoutState');
const { rowValues, writeAudit } = require('../dal/pgPosLedger');
const { acquireIdempotencyLock, lockShiftForUpdate } = require('../dal/pgLocks');
const { withBranchScope } = require('../dal/pgBranchScope');
const { toSafeInt } = require('../dal/pgCodecs');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
function digest(body) {
  const { idempotencyKey, ...fields } = body;
  return createHash('sha256')
    .update(JSON.stringify(canonical(fields)))
    .digest('hex');
}

class PgSales extends SalesService {
  async runCheckoutWrite(write, project) {
    const steps = write();
    let step = steps.next();
    while (!step.done) step = steps.next(await step.value);
    return project(step.value);
  }
  consumeLineDiscountApproval(actor, token) {
    return this.control.consume(actor, 'LINE_DISCOUNT', token);
  }
  _logSecurityBlock(actor, entityType, entityId, detail) {
    this.denial = { actor, action: 'SECURITY_BLOCKED', entityType, entityId, detail };
  }
}

async function checkout(
  tx,
  adapter,
  scope,
  operation,
  { body, key, approval: approvalInput },
  control,
) {
  const { branchId, registerId, actor } = scope;
  const preview = operation === 'promotion' || operation === 'voucher';
  const globalRead = (fn) => withBranchScope(adapter, { tx, global: true }, fn);
  const refs = (
    Array.isArray(body.payments) ? body.payments.map((p) => p?.paymentRef) : [body.paymentRef]
  )
    .map((v) =>
      String(v || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
  if (!preview) {
    await acquireIdempotencyLock(tx, 'checkout', key);
    await acquireIdempotencyLock(tx, 'offline', String(body.offlineReceiptId || '').trim());
    for (const ref of [...new Set(refs)].sort()) await acquireIdempotencyLock(tx, 'payment', ref);
  }
  const match =
    key &&
    (await globalRead((t) =>
      t.queryOne(
        'SELECT id,branch_id,register_id,cashier_id FROM orders WHERE idempotency_key=$1',
        [key],
      ),
    ));
  if (match)
    assertRule(
      match.branch_id === branchId &&
        match.register_id === registerId &&
        match.cashier_id === actor.id,
      'Khóa đã sử dụng ở giao dịch khác.',
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
    );
  let replay;
  if (match) {
    await tx.queryOne("SELECT set_config('app.legacy_receipts',$1,true)", [JSON.stringify([match.id])]);
    const saved = await tx.queryOne(
      "SELECT after_json FROM audit_logs WHERE action='POS_IDEMPOTENT_RESPONSE' AND entity_id=$1",
      [match.id],
    );
    const receipt = saved && JSON.parse(saved.after_json);
    assertRule(
      receipt?.hash === digest(body),
      'Nội dung khác giao dịch gốc.',
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
    );
    replay = receipt.item;
  }
  let approved;
  if (operation === 'reconcile') {
    try {
      approved = await control.authorizeOfflineReconciliation(actor, approvalInput);
    } catch (e) {
      if (e.code === 'SUPERVISOR_PIN_INVALID') return { denial: e };
      throw e;
    }
  }
  if (replay) return { item: replay, idempotentReplay: true };
  let shift = null;
  let closedShiftReview = false;
  if (!preview) {
    if (body.offlineReceiptId) {
      const prior = await globalRead((t) =>
        t.queryOne('SELECT 1 FROM orders WHERE offline_receipt_id=$1', [body.offlineReceiptId]),
      );
      assertRule(!prior, 'Mã phiếu đã được sử dụng.', 409, 'OFFLINE_RECEIPT_CONFLICT');
    }
    const id = approved
      ? body.offlineQuote?.shiftId
      : (
          await tx.queryOne(
            "SELECT id FROM cashier_shifts WHERE branch_id=$1 AND register_id=$2 AND cashier_id=$3 AND status='DangMo'",
            [branchId, registerId, actor.id],
          )
        )?.id;
    const originalId = key && body.offlineReceiptId && body.offlineQuote?.shiftId;
    const shiftId = id || (typeof originalId === 'string' && originalId);
    shift = shiftId && rowValues(await lockShiftForUpdate(tx, branchId, shiftId));
    // Without approval, validate the receipt but stop before posting to a closed shift.
    closedShiftReview =
      !approved &&
      shift?.status === 'DaDong' &&
      shift.id === originalId &&
      typeof body.offlineSoldAt === 'string' &&
      shift.opened_at <= body.offlineSoldAt &&
      body.offlineSoldAt <= shift.closed_at;
    assertRule(
      shift &&
        (closedShiftReview || shift.status === (approved ? 'DaDong' : 'DangMo')) &&
        shift.register_id === registerId &&
        shift.cashier_id === actor.id,
      'Ca không phù hợp với giao dịch.',
      409,
      approved ? 'INVALID_OFFLINE_RECONCILIATION_SHIFT' : 'OPEN_SHIFT_REQUIRED',
    );
  }
  if (preview) {
    body = {
      ...body,
      [operation === 'promotion' ? 'promotionCode' : 'voucherCode']:
        body.code || (operation === 'promotion' ? body.promotionId : body.voucherId),
    };
  }
  const repos = await loadCheckoutState(tx, scope, body, shift, preview);
  if (body.customerId && (body.voucherCode || body.voucherId)) {
    const v = repos.vouchers.findByCode();
    if (v) {
      const uses = await globalRead((t) =>
        t.queryOne(
          'SELECT count(*) AS n FROM voucher_redemptions WHERE voucher_id=$1 AND customer_id=$2',
          [v.id, String(body.customerId).trim()],
        ),
      );
      repos.vouchers.countCustomerUses = () => toSafeInt(uses.n);
    }
  }
  const run = new PgSales(tx, repos, new SystemService(tx, repos));
  run.control = control;
  if (preview) {
    if (operation === 'voucher') {
      const { voucherRow, ...dto } = run.validateVoucher(
        body.voucherCode,
        body.subtotal,
        body.customerId,
      );
      return dto;
    }
    const { promoRow, productIds, ...dto } = run.validatePromotionForSubtotal(
      body.promotionCode,
      body.subtotal,
      new Date(),
      { items: body.items },
    );
    return dto;
  }
  const lookup = repos.orders.findByPaymentRef;
  // The parent transaction is suspended inside the global read's savepoint.
  repos.orders.findByPaymentRef = (ref) => globalRead((reader) => lookup(ref, reader));
  try {
    const item = await run.checkout(
      actor,
      { ...body, idempotencyKey: key },
      {
        idempotencyKey: key,
        offlineReconciliation: approved,
        closedShiftReview,
      },
    );
    if (key)
      await writeAudit(tx, {
        actor,
        action: 'POS_IDEMPOTENT_RESPONSE',
        entityType: 'Order',
        entityId: item.id,
        after: { hash: digest(body), item },
      });
    return { item };
  } catch (err) {
    if (run.denial) err.auditDenial = run.denial;
    throw err;
  }
}

module.exports = { checkout };
