'use strict';

const { randomUUID } = require('node:crypto');
const { createLedger, insertRow, rowValues } = require('./pgPosLedger');
const { lockFefoBatches } = require('./pgLocks');
const { formatVnDate, toBool01, toSafeInt } = require('./pgCodecs');

function createOperationsStock(tx, branchId) {
  const ledger = createLedger(tx, branchId);
  async function findProduct(id) {
    const row = rowValues(
      await tx.queryOne(
        `SELECT p.*,
      CASE WHEN $1='CN01' THEN p.stock_qty ELSE coalesce(b.stock_qty,0) END AS stock_qty,
      CASE WHEN $1='CN01' THEN p.cost_price ELSE coalesce(b.cost_price,0) END AS cost_price
      FROM products p LEFT JOIN branch_inventory b ON b.branch_id=$1 AND b.product_id=p.id WHERE p.id=$2`,
        [branchId, id],
      ),
    );
    if (row) {
      row.has_expiry = toBool01(row.has_expiry);
      row.non_returnable = toBool01(row.non_returnable);
    }
    return row;
  }
  async function stockField(id, column, value, increment = false) {
    if (branchId === 'CN01') {
      const expression = increment ? column + '+$2' : '$2';
      return tx.execute(
        'UPDATE products SET ' + column + '=' + expression + ', updated_at=now() WHERE id=$1',
        [id, value],
      );
    }
    const expression = increment
      ? 'branch_inventory.' + column + '+excluded.' + column
      : 'excluded.' + column;
    return tx.execute(
      `INSERT INTO branch_inventory (branch_id,product_id,${column}) VALUES($1,$2,$3)
      ON CONFLICT (branch_id,product_id) DO UPDATE SET ${column}=${expression}`,
      [branchId, id, value],
    );
  }
  async function findLots(id, day) {
    return (await lockFefoBatches(tx, { branchId, productId: id }, day)).map(rowValues);
  }
  async function syncProductSalableStock(id, day) {
    const { quantity } = await tx.queryOne(
      `SELECT coalesce(sum(qty_remaining),0) AS quantity FROM product_batches
      WHERE branch_id=$1 AND product_id=$2 AND status IN ('ConHan','CanDate') AND (expiry_date IS NULL OR expiry_date>$3)`,
      [branchId, id, day],
    );
    const qty = toSafeInt(quantity);
    await ledger.setStock(id, qty);
    return qty;
  }
  async function sweep(id, day) {
    const changed = await tx.queryMany(
      `UPDATE product_batches SET status='HetHan' WHERE branch_id=$1 AND product_id=$2
      AND status IN ('ConHan','CanDate') AND qty_remaining>0 AND expiry_date<=$3 RETURNING batch_code`,
      [branchId, id, day],
    );
    if (!changed.length) return;
    const before = (await findProduct(id)).stock_qty;
    const after = await syncProductSalableStock(id, day);
    if (before !== after)
      await ledger.movement({
        productId: id,
        stockBefore: before,
        delta: after - before,
        stockAfter: after,
        docType: 'HET_HAN_KHOA_LO',
        docId: 'SWEEP-' + day,
        batchCode: changed
          .map((r) => r.batch_code)
          .sort()
          .slice(0, 3)
          .join(', '),
        actorName: 'Hệ thống FEFO',
      });
  }
  return {
    products: {
      findById: findProduct,
      findUnit: async (id, code) =>
        rowValues(
          await tx.queryOne(
            'SELECT * FROM product_units WHERE product_id=$1 AND unit_code=$2 AND active',
            [id, code],
          ),
        ),
      updateStock: ledger.setStock,
      update: (id, { cost_price }) => stockField(id, 'cost_price', cost_price),
      addDamagedStock: (id, qty) => stockField(id, 'damaged_stock_qty', qty, true),
    },
    batches: {
      sweepExpiredBatches: (day, id) => sweep(id, day),
      findSalableFefo: findLots,
      findById: async (id) =>
        rowValues(
          await tx.queryOne(
            'SELECT * FROM product_batches WHERE id=$1 AND branch_id=$2 FOR UPDATE',
            [id, branchId],
          ),
        ),
      updateQtyAndStatus: (id, qty, status) =>
        tx.execute(
          'UPDATE product_batches SET qty_remaining=$2,status=$3 WHERE id=$1 AND branch_id=$4',
          [id, qty, status, branchId],
        ),
      syncProductSalableStock,
      async create(batch) {
        await insertRow(tx, 'product_batches', {
          id: randomUUID(),
          branch_id: branchId,
          product_id: batch.productId,
          batch_code: batch.batchCode,
          mfg_date: batch.mfgDate ? formatVnDate(batch.mfgDate) : null,
          expiry_date: batch.expiryDate ? formatVnDate(batch.expiryDate) : null,
          initial_qty: batch.initialQty,
          qty_remaining: batch.qtyRemaining ?? batch.initialQty,
          unit_cost: batch.unitCost,
          purchase_id: batch.purchaseId ?? null,
          status: batch.status ?? 'ConHan',
          created_at: batch.createdAt ?? new Date().toISOString(),
        });
        return { batch_code: batch.batchCode };
      },
    },
    stockMovements: { append: ledger.movement },
    customerPoints: { append: ledger.points },
  };
}

module.exports = { createOperationsStock };
