'use strict';

const { randomUUID } = require('node:crypto');
const { toSafeInt } = require('../dal/pgCodecs');
const { rowValues, insertRow, writeAudit } = require('../dal/pgPosLedger');
const { withBranchScope } = require('../dal/pgBranchScope');
const { acquireIdempotencyLock } = require('../dal/pgLocks');
const { createOperationsStock } = require('../dal/pgOperationsStock');
const { receivingRepositories } = require('../dal/pgReceiving');

const integers = new Set(
  (
    'payment_terms_days lead_time_days min_shelf_life_pct b2b_price_tolerance_pct b2b_qty_tolerance_pct ' +
    'revision verified_revision payment_days price_tolerance_pct qty_tolerance_pct quantity shipped_qty ' +
    'line_no qty unit_cost unitCost min_order_qty minOrderQty subtotal vat_amount total_amount credit_amount ' +
    'balance_amount paid_amount total_received_qty total_rejected_qty total_received_amount'
  ).split(' '),
);

function decode(input) {
  const row = rowValues(input);
  if (!row) return null;
  for (const [key, value] of Object.entries(row)) {
    if (value != null && integers.has(key))
      row[key] = toSafeInt(String(value).replace(/\.0+$/, ''));
  }
  return row;
}

// Only the fixed statements shared with ErpB2bRepository and ErpB2bService.
// All operations stay on the transaction handle, including INSERT ... RETURNING.
function pgStatements(tx) {
  function prepare(sql) {
    let n = 0;
    const text = sql.replaceAll('?', () => '$' + ++n);
    return {
      get: (...values) => tx.queryOne(text, values).then(decode),
      all: (...values) => tx.queryMany(text, values).then((rows) => rows.map(decode)),
      run: (...values) => tx.execute(text, values),
    };
  }
  return { engine: 'postgres', tx, prepare };
}

async function lockPurchase(tx, branch, id) {
  await acquireIdempotencyLock(tx, 'grn-purchase', id);
  await tx.queryOne('SELECT id FROM purchases WHERE id=$1 AND branch_id=$2 FOR UPDATE', [
    id,
    branch,
  ]);
}

function pgTradeRepositories(adapter, tx, branch) {
  const repos = {
    ...createOperationsStock(tx, branch),
    ...receivingRepositories(tx, branch),
    auditLogs: { append: (event) => writeAudit(tx, event) },
  };
  const one = (sql, args) => tx.queryOne(sql, args).then(decode);
  const many = (sql, args) => tx.queryMany(sql, args).then((rows) => rows.map(decode));
  repos.suppliers.findById = (id) => one('SELECT * FROM suppliers WHERE id=$1', [id]);
  // Only after the signed event, partner, branch and PO have been matched.
  // Supplier representatives and credit references are shared across stores.
  repos.supplierActor = (supplierId) =>
    withBranchScope(adapter, { tx, global: true }, (scoped) =>
      scoped.queryOne(
        `SELECT id,username,full_name,supplier_id,role_code FROM users
      WHERE supplier_id=$1 AND role_code='SUPPLIER' AND status='ACTIVE' ORDER BY id LIMIT 1`,
        [supplierId],
      ),
    );
  repos.creditUsed = async (reference) => {
    await acquireIdempotencyLock(tx, 'supplier-credit', reference);
    return withBranchScope(adapter, { tx, global: true }, (scoped) =>
      scoped.queryOne(
        "SELECT 1 FROM debit_notes WHERE credit_ref=$1 AND status='CREDIT_ACCEPTED'",
        [reference],
      ),
    );
  };

  async function writeItems(id, items) {
    for (const item of items) {
      await insertRow(tx, 'purchase_items', {
        purchase_id: id,
        product_id: item.product_id,
        qty: item.qty,
        unit_cost: item.unit_cost,
        batch_code: item.batch_code,
        mfg_date: item.mfg_date || null,
        expiry_date: item.expiry_date || null,
      });
    }
  }
  Object.assign(repos.purchases, {
    async findById(id) {
      const po = await one(
        `SELECT p.*, s.name AS supplier_name,s.phone AS supplier_phone,s.status AS supplier_status,
        u.full_name AS created_by_name,a.full_name AS approved_by_name FROM purchases p
        JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN users u ON u.id=p.created_by
        LEFT JOIN users a ON a.id=p.approved_by WHERE p.id=$1 AND p.branch_id=$2`,
        [id, branch],
      );
      if (!po) return null;
      po.items = await many(
        `SELECT i.*,p.name AS product_name,p.sku,p.image_url,p.has_expiry,
        p.status AS product_status,u.name AS unit_name,
        CASE WHEN $2='CN01' THEN p.stock_qty ELSE coalesce(b.stock_qty,0) END AS current_stock_qty,
        CASE WHEN $2='CN01' THEN p.cost_price ELSE coalesce(b.cost_price,0) END AS current_cost_price
        FROM purchase_items i JOIN products p ON p.id=i.product_id JOIN units u ON u.code=p.unit_code
        LEFT JOIN branch_inventory b ON b.product_id=p.id AND b.branch_id=$2
        WHERE i.purchase_id=$1 ORDER BY i.id`,
        [id, branch],
      );
      for (const line of po.items) line.id = toSafeInt(line.id);
      return po;
    },
    async create(header, items) {
      // PN is a global legacy key. Serialize allocation, including across branches.
      await acquireIdempotencyLock(tx, 'purchase-number', 'PN');
      const { n } = await withBranchScope(adapter, { tx, global: true }, (scoped) =>
        scoped.queryOne(
          `SELECT coalesce(max(substring(id from '^PN([0-9]+)$')::numeric),0)+1 AS n FROM purchases`,
        ),
      );
      const id = 'PN' + n.padStart(3, '0');
      await insertRow(tx, 'purchases', {
        ...header,
        id,
        branch_id: branch,
        created_at: new Date(),
        expected_delivery_date: header.expected_delivery_date || null,
      });
      await writeItems(id, items);
      return this.findById(id);
    },
    async updateStatus(id, status, fields) {
      await tx.execute(
        'UPDATE purchases SET status=$3,approved_by=$4,confirmed_at=$5,note=coalesce($6,note) WHERE id=$1 AND branch_id=$2',
        [id, branch, status, fields.approved_by, fields.confirmed_at, fields.note],
      );
      return this.findById(id);
    },
    async updateNegotiationTerms(id, fields, items) {
      await tx.execute(
        `UPDATE purchases SET status=$3,total_amount=coalesce($4,total_amount),
        note=coalesce($5,note),expected_delivery_date=CASE WHEN $6 THEN $7 ELSE expected_delivery_date END
        WHERE id=$1 AND branch_id=$2`,
        [
          id,
          branch,
          fields.status,
          fields.total_amount,
          fields.note,
          Object.hasOwn(fields, 'expected_delivery_date'),
          fields.expected_delivery_date || null,
        ],
      );
      if (items) {
        await tx.execute('DELETE FROM purchase_items WHERE purchase_id=$1', [id]);
        await writeItems(id, items);
      }
      return this.findById(id);
    },
  });

  Object.assign(repos.supplierOps, {
    addNegotiation: (n) =>
      insertRow(tx, 'purchase_negotiations', {
        id: 'NEG-' + randomUUID(),
        purchase_id: n.purchaseId,
        round_no: n.roundNo,
        actor_id: n.actorId,
        actor_role: n.actorRole,
        actor_name: n.actorName,
        action: n.action,
        proposed_items_json: n.proposedItemsJson,
        expected_delivery_date: n.expectedDeliveryDate || null,
        note: n.note,
        created_at: new Date(),
      }),
    listNegotiations: (id) =>
      many(
        'SELECT * FROM purchase_negotiations WHERE purchase_id=$1 ORDER BY round_no,created_at',
        [id],
      ),
    listGrns: ({ purchaseId }) =>
      many(
        `SELECT r.*,s.name AS supplier_name,u.full_name AS received_by_name,
      a.full_name AS approved_by_name,(SELECT sum(received_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_received_qty,
      (SELECT sum(rejected_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_rejected_qty
      FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users u ON u.id=r.received_by
      LEFT JOIN users a ON a.id=r.approved_by WHERE r.purchase_id=$1 AND r.branch_id=$2 ORDER BY r.created_at DESC`,
        [purchaseId, branch],
      ),
    findPayableByPurchase: (id) =>
      one(
        'SELECT * FROM supplier_payables WHERE purchase_id=$1 AND branch_id=$2 ORDER BY created_at DESC LIMIT 1',
        [id, branch],
      ),
    findPayableByReceipt: (id) =>
      one('SELECT * FROM supplier_payables WHERE receipt_id=$1 AND branch_id=$2 FOR UPDATE', [
        id,
        branch,
      ]),
    createSupplierCredit: (data) =>
      insertRow(tx, 'supplier_credits', {
        id: 'CRNCC-' + randomUUID(),
        supplier_id: data.supplierId,
        branch_id: branch,
        supplier_return_id: data.supplierReturnId,
        payable_id: data.payableId,
        amount: data.amount,
        remaining_amount: data.amount,
        note: data.note,
        created_at: new Date(),
      }),
    async reducePayableForReturn(id, amount, { supplierReturnId, note }) {
      const pay = await one(
        'SELECT * FROM supplier_payables WHERE id=$1 AND branch_id=$2 FOR UPDATE',
        [id, branch],
      );
      const total = Math.max(0, pay.total_amount - amount);
      const balance = Math.max(0, total - pay.paid_amount);
      const prior = Math.max(pay.credit_amount, pay.paid_amount - pay.total_amount);
      const credit =
        Math.max(prior, pay.paid_amount - total) + Math.max(0, amount - pay.total_amount);
      const status = !balance
        ? 'DaThanhToanNCC'
        : pay.paid_amount
          ? 'ThanhToanMotPhan'
          : 'ChuaThanhToan';
      await tx.execute(
        `UPDATE supplier_payables SET total_amount=$2,balance_amount=$3,credit_amount=$4,
        status=$5,updated_at=now() WHERE id=$1 AND branch_id=$6`,
        [id, total, balance, credit, status, branch],
      );
      if (credit > prior)
        await this.createSupplierCredit({
          supplierId: pay.supplier_id,
          supplierReturnId,
          payableId: id,
          amount: credit - prior,
          note,
        });
    },
  });
  return repos;
}

module.exports = { pgStatements, pgTradeRepositories, lockPurchase };
