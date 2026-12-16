'use strict';

const { createLedger, rowValues, writeAudit } = require('./pgPosLedger');
const {
  acquireStockAdvisoryLocks,
  lockFefoBatches,
  lockDiscountAndLoyalty,
  sortStockLockKeys,
} = require('./pgLocks');
const { formatVnDate } = require('./pgCodecs');

async function loadCheckoutState(tx, scope, body, shift, preview = false) {
  const { branchId, registerId } = scope;
  const ledger = createLedger(tx, branchId, registerId);
  const day = formatVnDate(new Date());
  const keys = sortStockLockKeys(
    (Array.isArray(body.items) ? body.items : [])
      .map((i) => ({
        branchId,
        productId: String(i?.productId || i?.product_id || i?.id || '').trim(),
      }))
      .filter((k) => k.productId),
  );
  const voucherKey = String(body.voucherCode || body.voucherId || '').trim();
  const promoKey = String(body.promotionCode || body.promotionId || '').trim();
  const customerId = String(body.customerId || '').trim();
  async function lookup(table, key) {
    if (!key) return null;
    return rowValues(
      await tx.queryOne(
        'SELECT * FROM ' +
          table +
          ' WHERE upper(code)=upper($1) OR id=$1 ORDER BY (upper(code)=upper($1)) DESC LIMIT 1',
        [key],
      ),
    );
  }
  const v = await lookup('vouchers', voucherKey),
    p = await lookup('promotions', promoKey);
  if (!preview) {
    await lockDiscountAndLoyalty(tx, {
      voucherIds: v ? [v.id] : [],
      promotionIds: p ? [p.id] : [],
      customerIds: customerId ? [customerId] : [],
    });
    await acquireStockAdvisoryLocks(tx, keys);
  }
  const voucher = v && rowValues(await tx.queryOne('SELECT * FROM vouchers WHERE id=$1', [v.id]));
  const promo = p && rowValues(await tx.queryOne('SELECT * FROM promotions WHERE id=$1', [p.id]));
  const products = new Map(),
    salable = new Map(),
    expired = new Map();
  for (const key of keys) {
    const id = key.productId;
    const row = rowValues(
      await tx.queryOne(
        `SELECT p.*,
      CASE WHEN $1='CN01' THEN p.stock_qty ELSE coalesce(b.stock_qty,0) END AS stock_qty,
      CASE WHEN $1='CN01' THEN p.cost_price ELSE coalesce(b.cost_price,0) END AS cost_price
      FROM products p LEFT JOIN branch_inventory b ON b.branch_id=$1 AND b.product_id=p.id WHERE p.id=$2`,
        [branchId, id],
      ),
    );
    if (!row) continue;
    products.set(id, row);
    const args = [branchId, id, day];
    const old = (
      await tx.queryMany(
        `SELECT batch_code,qty_remaining FROM product_batches
      WHERE branch_id=$1 AND product_id=$2 AND expiry_date <= $3 AND qty_remaining>0 AND status NOT IN ('DaHet','DaHuy')
      ORDER BY expiry_date,created_at,id`,
        args,
      )
    ).map(rowValues);
    expired.set(id, old);
    if (!preview && old.length)
      await tx.execute(
        `UPDATE product_batches SET status='HetHan'
      WHERE branch_id=$1 AND product_id=$2 AND expiry_date <= $3 AND qty_remaining>0 AND status IN ('CanDate','ConHan')`,
        args,
      );
    const lots = (
      preview
        ? await tx.queryMany(
            `SELECT * FROM product_batches WHERE branch_id=$1 AND product_id=$2
      AND qty_remaining>0 AND status IN ('CanDate','ConHan') AND (expiry_date IS NULL OR expiry_date>$3)
      ORDER BY expiry_date NULLS LAST,created_at,id`,
            args,
          )
        : await lockFefoBatches(tx, key, day)
    ).map(rowValues);
    salable.set(id, lots);
    if (!preview && old.length) {
      const after = lots.reduce((s, b) => s + b.qty_remaining, 0);
      if (row.stock_qty !== after) {
        await ledger.setStock(id, after);
        await ledger.movement({
          productId: id,
          stockBefore: row.stock_qty,
          delta: after - row.stock_qty,
          stockAfter: after,
          docType: 'HET_HAN_KHOA_LO',
          docId: 'SWEEP-' + day,
          batchCode: old
            .slice(0, 3)
            .map((b) => b.batch_code)
            .join(', '),
          actorName: 'Hệ thống FEFO',
        });
        row.stock_qty = after;
      }
    }
  }
  const units = (
    await tx.queryMany('SELECT * FROM product_units WHERE product_id=ANY($1::text[]) AND active', [
      keys.map((k) => k.productId),
    ])
  ).map(rowValues);
  const settings = await tx.queryMany('SELECT * FROM tham_so');
  const cust =
    customerId && rowValues(await tx.queryOne('SELECT * FROM customers WHERE id=$1', [customerId]));
  const productIds = promo
    ? (
        await tx.queryMany('SELECT product_id FROM promotion_products WHERE promotion_id=$1', [
          promo.id,
        ])
      ).map((r) => r.product_id)
    : [];
  return {
    branches: { activeSince: () => scope.branch.created_at, listRegisters: () => scope.registers },
    shifts: {
      findOpenByCashier: () => (shift?.status === 'DangMo' ? shift : null),
      findById: (id) => (shift?.id === id ? shift : null),
    },
    thamSo: {
      findByCode: (code) => settings.find((r) => r.ma_tham_so === code),
      findAll: () => settings,
    },
    products: {
      findById: (id) => products.get(id),
      findUnit: (id, code) => units.find((u) => u.product_id === id && u.unit_code === code),
      updateStock: ledger.setStock,
    },
    batches: {
      findSalableFefo: (id) => salable.get(id) || [],
      findExpiredByProduct: (id) => expired.get(id) || [],
      updateQtyAndStatus: (id, qty, status) =>
        tx.execute(
          'UPDATE product_batches SET qty_remaining=$2,status=$3 WHERE id=$1 AND branch_id=$4',
          [id, qty, status, branchId],
        ),
    },
    orders: {
      create: ledger.createOrder,
      attachOfflineReceipt: ledger.attach,
      recordItemBatches: ledger.allocate,
      findByPaymentRef: (ref, reader) =>
        reader.queryOne(
          `SELECT o.id,o.branch_id FROM orders o LEFT JOIN order_payments p ON o.id=p.order_id
        WHERE o.status<>'DaHuy' AND (lower(trim(p.payment_ref))=lower($1) OR lower(trim(o.payment_ref))=lower($1)) LIMIT 1`,
          [ref],
        ),
    },
    customers: {
      findById: () => cust,
      updatePoints: (id, points) =>
        tx.execute('UPDATE customers SET loyalty_points=$2 WHERE id=$1', [id, points]),
    },
    promotions: {
      findByCode: () => promo,
      findById: () => promo,
      getProductIds: () => productIds,
      incrementUsedCount: (id) =>
        tx.execute('UPDATE promotions SET used_count=used_count+1 WHERE id=$1', [id]),
    },
    vouchers: {
      findByCode: () => voucher,
      findById: () => voucher,
      recordRedemption: ledger.redeem,
    },
    auditLogs: { append: (event) => writeAudit(tx, event) },
    customerPoints: { append: ledger.points },
    stockMovements: { append: ledger.movement },
    posControl: { addOfflineAdjustment: ledger.adjustment },
  };
}

module.exports = { loadCheckoutState };
