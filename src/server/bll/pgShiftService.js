'use strict';

const {
  toShiftDto,
  closeShiftAmounts,
  parseNonNegativeInt,
  parsePositiveInt,
} = require('./salesService');
const { assertRule, NotFoundException } = require('./errors');
const { nextDocument, rowValues, writeAudit } = require('../dal/pgPosLedger');
const { lockShiftForUpdate } = require('../dal/pgLocks');
const { toSafeInt } = require('../dal/pgCodecs');

async function metrics(tx, shift) {
  const { id, opened_at, cashier_id, branch_id, register_id } = shift;
  const sales = await tx.queryOne(
    `WITH sales AS (SELECT o.total_amount,coalesce(p.amount,
      CASE WHEN o.payment_method='CASH' THEN o.total_amount ELSE 0 END) AS cash
      FROM orders o LEFT JOIN order_payments p ON p.order_id=o.id AND p.method='CASH'
      WHERE o.branch_id=$2 AND o.register_id=$3 AND (o.shift_id=$1 OR
        (o.shift_id IS NULL AND o.cashier_id=$4 AND o.created_at >= $5))
      AND o.status IN ('DaThanhToan','TraMotPhan','DaHoanTra'))
    SELECT count(*) AS "orderCount",coalesce(sum(cash),0) AS "cashSales",
      coalesce(sum(total_amount-cash),0) AS "nonCashSales" FROM sales`,
    [id, branch_id, register_id, cashier_id, opened_at],
  );
  const refunds = await tx.queryOne(
    `SELECT coalesce(sum(coalesce(r.cash_refund_amount,CASE WHEN o.payment_method='CASH'
    THEN r.refund_amount ELSE 0 END)),0) AS "cashRefunds" FROM returns r JOIN orders o ON o.id=r.order_id
    WHERE r.status='DaXacNhan' AND (r.refund_shift_id=$1 OR (r.refund_shift_id IS NULL AND
    coalesce(r.resolved_at,r.created_at)>=$2 AND coalesce(r.approved_by,r.created_by)=$3))`,
    [id, opened_at, cashier_id],
  );
  const movements = await tx.queryOne(
    `SELECT coalesce(sum(amount) FILTER(WHERE type='CASH_DROP'),0) AS "cashDrop",
    coalesce(sum(amount) FILTER(WHERE type='PAID_IN'),0) AS "paidIn",
    coalesce(sum(amount) FILTER(WHERE type='PAID_OUT'),0) AS "paidOut" FROM shift_cash_movements WHERE shift_id=$1`,
    [id],
  );
  return Object.fromEntries(
    Object.entries({ ...sales, ...refunds, ...movements }).map(([k, v]) => [k, toSafeInt(v)]),
  );
}

async function manageShift(tx, scope, operation, body, id, control) {
  const { actor, branchId, registerId } = scope;
  const blind = actor.role_code === 'CASHIER';
  const decorate = async (r) => ({
    ...rowValues(r),
    ...(await tx.queryOne(
      'SELECT full_name AS cashier_name,username AS cashier_username FROM users WHERE id=$1',
      [r.cashier_id],
    )),
  });
  if (operation === 'open') {
    await require('../dal/pgLocks').acquireIdempotencyLock(tx, 'staff-shift', actor.id);
    const current = await tx.queryOne('SELECT token_version FROM users WHERE id=$1', [actor.id]);
    assertRule(current && String(current.token_version) === String(actor.token_version), 'Phạm vi ca đã thay đổi.', 403);
    const opening = parseNonNegativeInt(body?.openingCash ?? 0, 'Tiền đầu ca');
    id = await nextDocument(tx, 'shift_doc_seq', 'CA', 3);
    const row = await tx.queryOne(
      `INSERT INTO cashier_shifts(id,cashier_id,opened_at,opening_cash,expected_cash,branch_id,register_id,note)
      VALUES($1,$2,$7,$3,$3,$4,$5,$6) ON CONFLICT(cashier_id) WHERE status='DangMo' DO NOTHING RETURNING *`,
      [
        id,
        actor.id,
        opening,
        branchId,
        registerId,
        String(body?.note || '')
          .trim()
          .slice(0, 300),
        new Date().toISOString(),
      ],
    );
    assertRule(row, 'Nhân viên đã có ca mở.', 409, 'CONFLICT');
    await writeAudit(tx, {
      actor,
      action: 'SHIFT_OPEN',
      entityType: 'CashierShift',
      entityId: id,
      after: { shiftId: id, openingCash: opening },
    });
    return { item: toShiftDto(await decorate(row), null, { blind }) };
  }
  if (operation === 'list') {
    const cashier = blind ? actor.id : body.cashierId || '';
    const rows = await tx.queryMany(
      `SELECT * FROM cashier_shifts WHERE branch_id=$1 AND ($2='' OR cashier_id=$2)
      AND ($3='' OR status=$3) ORDER BY opened_at DESC,id DESC LIMIT $4 OFFSET $5`,
      [branchId, cashier, body.status || '', body.limit ?? 30, body.offset ?? 0],
    );
    const items = [];
    for (const r of rows) {
      const m = await metrics(tx, r);
      const item = toShiftDto(
        await decorate(r),
        r.status === 'DangMo' ? m : { paidIn: m.paidIn, paidOut: m.paidOut, cashDrop: m.cashDrop },
        { blind },
      );
      if (r.status === 'DaDong')
        item.offlineAdjustments = (
          await tx.queryMany(
            `SELECT a.order_id AS "orderId",
        o.offline_receipt_id AS "receiptId",a.amount,a.approved_by AS "approvedBy",a.reason,a.created_at AS "createdAt"
        FROM shift_offline_adjustments a JOIN orders o ON o.id=a.order_id AND o.shift_id=a.shift_id
        WHERE a.shift_id=$1 ORDER BY a.created_at,a.order_id`,
            [r.id],
          )
        ).map((a) => ({ ...a, amount: toSafeInt(a.amount) }));
      items.push(item);
    }
    return {
      items,
      summary: {
        total: items.length,
        openCount: items.filter((i) => i.status === 'DangMo').length,
        closedCount: items.filter((i) => i.status === 'DaDong').length,
      },
    };
  }
  if (operation === 'current') {
    const row = await tx.queryOne(
      "SELECT * FROM cashier_shifts WHERE branch_id=$1 AND register_id=$2 AND cashier_id=$3 AND status='DangMo'",
      [branchId, registerId, actor.id],
    );
    return {
      shift: row ? toShiftDto(await decorate(row), await metrics(tx, row), { blind }) : null,
    };
  }
  const row = await lockShiftForUpdate(tx, branchId, id);
  if (operation === 'movements') {
    assertRule(
      row?.status === 'DangMo' && row.cashier_id === actor.id && row.register_id === registerId,
      'Cần ca đang mở tại quầy.',
      409,
      'OPEN_SHIFT_REQUIRED',
    );
    const type = String(body.type || '').trim(),
      reason = String(body.reason || '').trim();
    assertRule(
      ['PAID_IN', 'CASH_DROP', 'PAID_OUT'].includes(type),
      'Loại giao dịch két tiền không hợp lệ.',
      400,
    );
    const amount = parsePositiveInt(body.amount, 'Số tiền giao dịch két');
    assertRule(reason.length >= 3 && reason.length <= 300, 'Lý do cần có 3–300 ký tự.', 400);
    const approved =
      type === 'PAID_IN' ? null : await control.consume(actor, type, body.overrideToken);
    const item = rowValues(
      await tx.queryOne(
        'INSERT INTO shift_cash_movements (shift_id,type,amount,reason,created_by,approved_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [id, type, amount, reason, actor.id, approved, new Date().toISOString()],
      ),
    );
    item.id = toSafeInt(item.id);
    await writeAudit(tx, {
      actor,
      action: 'SHIFT_' + type,
      entityType: 'CashierShift',
      entityId: id,
      detail: reason,
      after: { movementId: item.id, amount, approvedBy: approved },
    });
    return { item };
  }
  if (!row) throw new NotFoundException();
  assertRule(row.status === 'DangMo', 'Ca đã chốt.', 409, 'CONFLICT');
  assertRule(
    !blind || (row.cashier_id === actor.id && row.register_id === registerId),
    'Ca thuộc thu ngân hoặc quầy khác.',
    403,
    'FORBIDDEN',
  );
  const actual = parseNonNegativeInt(body.actualCash, 'Tiền mặt thực đếm cuối ca');
  const note = String(body.note || '')
    .trim()
    .slice(0, 300);
  const m = await metrics(tx, row);
  const { expectedCash, variance } = closeShiftAmounts(
    actor,
    toSafeInt(row.opening_cash),
    m,
    actual,
    note,
  );
  const closed = await tx.queryOne(
    `UPDATE cashier_shifts SET closed_at=$10,status='DaDong',expected_cash=$2,
    actual_cash=$3,variance=$4,cash_sales=$5,non_cash_sales=$6,cash_refunds=$7,order_count=$8,note=$9 WHERE id=$1 RETURNING *`,
    [
      id,
      expectedCash,
      actual,
      variance,
      m.cashSales,
      m.nonCashSales,
      m.cashRefunds,
      m.orderCount,
      note || row.note,
      new Date().toISOString(),
    ],
  );
  await writeAudit(tx, {
    actor,
    action: 'SHIFT_CLOSE',
    entityType: 'CashierShift',
    entityId: id,
    after: { shiftId: id, expectedCash, actualCash: actual, variance, ...m, note },
  });
  return {
    item: toShiftDto(await decorate(closed), {
      paidIn: m.paidIn,
      paidOut: m.paidOut,
      cashDrop: m.cashDrop,
    }),
  };
}

module.exports = { manageShift };
