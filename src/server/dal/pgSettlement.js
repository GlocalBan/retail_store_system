'use strict';

const { randomUUID } = require('node:crypto');
const { rowValues, writeAudit } = require('./pgPosLedger');
const { toSafeInt } = require('./pgCodecs');
const { acquireIdempotencyLock } = require('./pgLocks');
const { assertRule } = require('../bll/errors');

function settlementRepositories(tx, branchId) {
  const header = `SELECT sp.*,s.name AS supplier_name,s.phone AS supplier_phone
    FROM supplier_payables sp JOIN suppliers s ON s.id=sp.supplier_id WHERE sp.branch_id=$1`;
  const many = (sql, args) => tx.queryMany(sql, args).then(rows => rows.map(rowValues));
  async function findPayableById(id, lock = false) {
    const row = rowValues(await tx.queryOne(header + ' AND sp.id=$2' + (lock ? ' FOR UPDATE OF sp' : ''), [branchId, id]));
    if (!row) return null;
    for (const key of ['paid_amount', 'total_amount', 'balance_amount', 'credit_amount']) row[key] = toSafeInt(row[key]);
    row.payments = await many(`SELECT p.*, u.full_name AS actor_name FROM supplier_payments p
      LEFT JOIN users u ON u.id=p.created_by WHERE p.payable_id=$1 ORDER BY p.paid_at DESC,p.id DESC`, [id]);
    return row;
  }
  const supplierOps = {
    findPayableById,
    async findPaymentByRef(ref) {
      await acquireIdempotencyLock(tx, 'payment-ref', ref.toLowerCase());
      return tx.queryOne('SELECT id,payable_id FROM supplier_payments WHERE lower(trim(payment_ref))=lower($1) LIMIT 1', [ref]);
    },
    async recordPayment({ payableId, amount, paymentMethod, paymentRef, createdBy, note }) {
      const row = await tx.queryOne(`UPDATE supplier_payables SET paid_amount=paid_amount+$3,
        balance_amount=balance_amount-$3,updated_at=now(),
        status=CASE WHEN balance_amount=$3 THEN 'DaThanhToanNCC' ELSE 'ThanhToanMotPhan' END
        WHERE id=$1 AND branch_id=$2 AND balance_amount >= $3 RETURNING id`, [payableId, branchId, amount]);
      assertRule(row, 'Số dư công nợ đã thay đổi.', 409);
      await tx.execute(`INSERT INTO supplier_payments
        (id,payable_id,amount,payment_method,payment_ref,created_by,note,paid_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now())`, ['PAYNCC' + randomUUID(), payableId, amount, paymentMethod, paymentRef, createdBy, note]);
      return findPayableById(payableId);
    },
  };
  return { supplierOps, auditLogs: { append: entry => writeAudit(tx, entry) } };
}

function assignmentRepositories(tx) {
  return {
    users: {
      async findById(id) {
        await acquireIdempotencyLock(tx, 'staff-shift', id);
        await tx.queryOne("SELECT set_config('app.assignment_target',$1,true)", [id]);
        return tx.queryOne('SELECT id,role_code,is_hq,branch_id FROM users WHERE id=$1 FOR UPDATE', [id]);
      },
    },
    branches: {
      findActive: id => tx.queryOne("SELECT id FROM branches WHERE id=$1 AND status='HoatDong' FOR SHARE", [id]),
      async assignUser(id, branch, hq) {
        const row = await tx.queryOne(`UPDATE users SET branch_id=$2,is_hq=$3,token_version=token_version+1,
          updated_at=now() WHERE id=$1 RETURNING id`, [id, branch, hq]);
        assertRule(row, 'Không tìm thấy nhân viên.', 404);
        await tx.queryOne("SELECT set_config('app.assignment_target','',true)");
      },
    },
    shifts: {
      findOpenAnywhere: id => tx.queryOne("SELECT id FROM cashier_shifts WHERE cashier_id=$1 AND status='DangMo' LIMIT 1", [id]),
    },
    auditLogs: { append: entry => writeAudit(tx, entry) },
  };
}

module.exports = { settlementRepositories, assignmentRepositories };
