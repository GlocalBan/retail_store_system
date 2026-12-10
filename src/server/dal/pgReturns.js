'use strict';

const { rowValues, insertRow, nextDocument } = require('./pgPosLedger');
const { toSafeInt } = require('./pgCodecs');

function returnRepositories(tx, branchId) {
  const one = async (sql, params) => rowValues(await tx.queryOne(sql, params));
  function many(sql, params) {
    return tx.queryMany(sql, params).then((rows) =>
      rows.map((row) => {
        const decoded = rowValues(row);
        for (const key of [
          'refund_amount',
          'cash_refund_amount',
          'refund_line_amount',
          'id',
          'paid_line_total',
        ]) {
          if (decoded[key] != null && (key !== 'id' || /^\d+$/.test(decoded.id)))
            decoded[key] = toSafeInt(decoded[key]);
        }
        return decoded;
      }),
    );
  }
  async function findReturn(id) {
    const header = await one(
      `SELECT r.*, o.payment_method AS order_payment_method,o.total_amount AS order_total_amount,
      o.created_at AS order_created_at,c.name AS customer_name,uc.full_name AS created_by_name,ua.full_name AS approved_by_name
      FROM returns r JOIN orders o ON o.id=r.order_id AND o.branch_id=r.branch_id LEFT JOIN customers c ON c.id=o.customer_id
      LEFT JOIN users uc ON uc.id=r.created_by LEFT JOIN users ua ON ua.id=r.approved_by
      WHERE r.id=$1 AND r.branch_id=$2`,
      [id, branchId],
    );
    if (!header) return null;
    if (header.cash_refund_amount !== null)
      header.cash_refund_amount = toSafeInt(header.cash_refund_amount);
    header.items = await many(
      `SELECT ri.*,p.sku,p.name AS product_name,p.image_url,u.name AS unit_name,
      oi.unit_price_snapshot,oi.qty AS purchased_qty,oi.returned_qty AS order_returned_qty
      FROM return_items ri JOIN products p ON p.id=ri.product_id JOIN units u ON u.code=p.unit_code
      LEFT JOIN order_items oi ON oi.order_id=$2 AND oi.product_id=ri.product_id WHERE ri.return_id=$1 ORDER BY ri.id`,
      [id, header.order_id],
    );
    return header;
  }
  const returned = (order, states) =>
    many(
      `SELECT r.* FROM returns r WHERE r.order_id=$1 AND r.branch_id=$2
    AND r.status=ANY($3) ORDER BY r.id`,
      [order, branchId, states],
    );
  const map = async (id, states, column) =>
    new Map(
      (
        await tx.queryMany(
          `SELECT i.product_id,sum(i.${column}) AS n
    FROM return_items i JOIN returns r ON r.id=i.return_id WHERE r.order_id=$1 AND r.branch_id=$2
    AND r.status=ANY($3) GROUP BY i.product_id`,
          [id, branchId, states],
        )
      ).map((r) => [r.product_id, toSafeInt(r.n)]),
    );
  return {
    orders: {
      async findById(id) {
        const header = await one('SELECT * FROM orders WHERE id=$1 AND branch_id=$2', [
          id,
          branchId,
        ]);
        if (!header) return null;
        header.total_amount = toSafeInt(header.total_amount);
        header.items = await many(
          `SELECT i.*,p.non_returnable FROM order_items i JOIN products p ON p.id=i.product_id
          WHERE i.order_id=$1 ORDER BY i.id`,
          [id],
        );
        header.returns = await returned(id, ['DaXacNhan']);
        header.payments = await many('SELECT * FROM order_payments WHERE order_id=$1 ORDER BY id', [
          id,
        ]);
        return header;
      },
      findItemBatches: (id, product) =>
        many('SELECT * FROM order_item_batches WHERE order_id=$1 AND product_id=$2 ORDER BY id', [
          id,
          product,
        ]),
      incrementItemReturnedQty: (id, product, qty) =>
        tx.execute(
          'UPDATE order_items SET returned_qty=returned_qty+$3 WHERE order_id=$1 AND product_id=$2',
          [id, product, qty],
        ),
      async incrementItemBatchReturnedQty(id, qty) {
        const result = await tx.execute(
          'UPDATE order_item_batches SET returned_qty=returned_qty+$2 WHERE id=$1 AND returned_qty+$2<=qty',
          [id, qty],
        );
        return result.rowCount;
      },
      updateStatus: (id, status) =>
        tx.execute('UPDATE orders SET status=$3 WHERE id=$1 AND branch_id=$2', [
          id,
          branchId,
          status,
        ]),
    },
    returns: {
      findById: findReturn,
      getPendingQtyMap: (id) => map(id, ['ChoDuyet'], 'qty'),
      getRefundedLineAmountMap: (id, { includePending }) =>
        map(id, includePending ? ['ChoDuyet', 'DaXacNhan'] : ['DaXacNhan'], 'refund_line_amount'),
      async create(header, items) {
        const id = await nextDocument(tx, 'return_doc_seq', 'TH', 4);
        await insertRow(tx, 'returns', {
          ...header,
          id,
          created_at: header.created_at ?? new Date().toISOString(),
          branch_id: branchId,
        });
        for (const item of items) await insertRow(tx, 'return_items', { ...item, return_id: id });
        return findReturn(id);
      },
      async updateStatus(id, status, changes) {
        const entries = Object.entries(changes);
        await tx.execute(
          'UPDATE returns SET status=$3,' +
            entries.map(([k], i) => k + '=$' + (4 + i)).join(',') +
            ' WHERE id=$1 AND branch_id=$2',
          [id, branchId, status, ...entries.map(([, v]) => v)],
        );
        return findReturn(id);
      },
      setItemRestockedQuantity: (id, qty) =>
        tx.execute('UPDATE return_items SET restocked_qty=$2 WHERE id=$1', [id, qty]),
      setItemTaxSnapshot: (id, t) =>
        tx.execute(
          'UPDATE return_items SET tax_rate=$2,tax_category=$3,taxable_amount=$4,tax_amount=$5 WHERE id=$1',
          [id, t.taxRate, t.taxCategory, t.taxableAmount, t.taxAmount],
        ),
      async getApprovedPointReturnTotals(id) {
        const row = await tx.queryOne(
          `SELECT coalesce(sum(points_restored),0) AS "restoredTotal",
          coalesce(sum(points_clawback),0) AS "clawedTotal", coalesce(sum(point_shortfall_deduction),0) AS "shortfallTotal",
          coalesce(sum(refund_amount+point_shortfall_deduction),0) AS "grossRefundTotal"
          FROM returns WHERE order_id=$1 AND branch_id=$2 AND status='DaXacNhan'`,
          [id, branchId],
        );
        return Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key, toSafeInt(value)]),
        );
      },
    },
    customers: {
      findById: (id) => one('SELECT * FROM customers WHERE id=$1', [id]),
      updatePoints: (id, pts) =>
        tx.execute('UPDATE customers SET loyalty_points=$2 WHERE id=$1', [id, pts]),
    },
    promotions: {
      decrementUsedCount: (id) =>
        tx.execute('UPDATE promotions SET used_count=greatest(0,used_count-1) WHERE id=$1', [id]),
    },
    vouchers: {
      async rollbackRedemptionForOrder(id, order) {
        const result = await tx.execute(
          'DELETE FROM voucher_redemptions WHERE order_id=$1 AND voucher_id=$2',
          [order, id],
        );
        if (result.rowCount)
          await tx.execute('UPDATE vouchers SET used_count=greatest(0,used_count-$2) WHERE id=$1', [
            id,
            result.rowCount,
          ]);
      },
    },
  };
}

module.exports = { returnRepositories };
