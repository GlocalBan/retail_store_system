'use strict';

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function sortStockLockKeys(keys) {
  const sorted = keys.map(({ branchId, productId }) => {
    if (typeof branchId !== 'string' || !branchId || typeof productId !== 'string' || !productId)
      throw new TypeError('Invalid stock key');
    return { branchId, productId };
  }).sort((a, b) => compare(a.branchId, b.branchId) || compare(a.productId, b.productId));
  return sorted.filter((key, i) => i === 0 ||
    key.branchId !== sorted[i - 1].branchId || key.productId !== sorted[i - 1].productId);
}

async function acquireIdempotencyLock(tx, scope, key) {
  if (key) await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended('idem:' || $1::text || ':' || $2::text,0))", [scope, key]);
}

function lockShiftForUpdate(tx, branchId, shiftId) {
  return tx.queryOne('SELECT * FROM cashier_shifts WHERE branch_id=$1 AND id=$2 FOR UPDATE', [branchId, shiftId]);
}

async function lockDiscountAndLoyalty(tx, { voucherIds = [], promotionIds = [], customerIds = [] }) {
  for (const [table, ids] of [['vouchers', voucherIds], ['promotions', promotionIds], ['customers', customerIds]]) {
    for (const id of [...new Set(ids)].sort(compare)) {
      await tx.queryOne('SELECT id FROM ' + table + ' WHERE id=$1 FOR UPDATE', [id]);
    }
  }
}

async function acquireStockAdvisoryLocks(tx, keys) {
  const sorted = sortStockLockKeys(keys);
  for (const { branchId, productId } of sorted) {
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended('stock:' || $1::text || ':' || $2::text,0))", [branchId, productId]);
  }
  return sorted;
}

function lockFefoBatches(tx, { branchId, productId }, day) {
  return tx.queryMany(`SELECT * FROM product_batches WHERE branch_id=$1 AND product_id=$2
    AND qty_remaining>0 AND status IN ('ConHan','CanDate') AND (expiry_date IS NULL OR expiry_date > $3::date)
    ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC FOR UPDATE`, [branchId, productId, day]);
}

module.exports = { acquireIdempotencyLock, lockShiftForUpdate, lockDiscountAndLoyalty,
  sortStockLockKeys, acquireStockAdvisoryLocks, lockFefoBatches };
