'use strict';

const { randomUUID } = require('node:crypto');
const { formatIsoTimestamp, formatVnDate, toSafeInt, toDecimalString } = require('./pgCodecs');

const integers = new Set(
  (
    'qty stock_qty loyalty_points amount received_amount change_amount qty_remaining conversion_factor ' +
    'sale_price tax_vat_rate tax_rate sale_unit_qty sale_unit_price sale_unit_factor taxable_amount tax_amount ' +
    'returned_qty opening_cash expected_cash actual_cash variance cash_sales non_cash_sales cash_refunds order_count'
  ).split(' '),
);
function rowValues(row) {
  if (!row) return null;
  const output = {};
  for (const [key, value] of Object.entries(row)) {
    if (value == null) output[key] = null;
    // pg decodes DATE as midnight in the process timezone. Recover the SQL
    // calendar date before applying any instant/offset conversion.
    else if (key.endsWith('_date'))
      output[key] = formatVnDate(
        value instanceof Date
          ? [
              value.getFullYear(),
              String(value.getMonth() + 1).padStart(2, '0'),
              String(value.getDate()).padStart(2, '0'),
            ].join('-')
          : value,
      );
    else if (value instanceof Date) output[key] = formatIsoTimestamp(value);
    else if (key === 'tax_rate' && Object.hasOwn(row, 'sku') && !Object.hasOwn(row, 'order_id'))
      output[key] = value;
    else if (key === 'tax_rate' && Object.hasOwn(row, 'subtotal'))
      output[key] = Number(toDecimalString(value));
    else if (integers.has(key)) output[key] = toSafeInt(String(value).replace(/\.0+$/, ''));
    else output[key] = value;
  }
  return output;
}

// Tables and column names come exclusively from the repository methods below.
function insertRow(tx, table, fields) {
  const keys = Object.keys(fields);
  return tx.execute(
    'INSERT INTO ' +
      table +
      ' (' +
      keys.join(',') +
      ') VALUES (' +
      keys.map((_, i) => '$' + (i + 1)).join(',') +
      ')',
    Object.values(fields),
  );
}

function writeAudit(tx, { actor, action, entityType, entityId, detail, before, after }) {
  return insertRow(tx, 'audit_logs', {
    id: randomUUID(),
    actor_id: actor.id,
    actor_role: actor.role_code,
    actor_name: actor.full_name,
    actor_username: actor.username,
    action,
    entity_type: entityType,
    entity_id: entityId,
    detail: detail ?? '',
    before_json: before ? JSON.stringify(before) : null,
    after_json: after ? JSON.stringify(after) : null,
    created_at: new Date(),
  });
}

async function nextDocument(tx, sequence, prefix, width) {
  const { n } = await tx.queryOne('SELECT nextval($1::regclass)::text AS n', [sequence]);
  return prefix + n.padStart(width, '0');
}

function createLedger(tx, branchId, registerId) {
  async function setStock(productId, qty) {
    if (branchId === 'CN01')
      return tx.execute('UPDATE products SET stock_qty=$2,updated_at=now() WHERE id=$1', [
        productId,
        qty,
      ]);
    return tx.execute(
      `INSERT INTO branch_inventory(branch_id,product_id,stock_qty) VALUES($1,$2,$3)
      ON CONFLICT(branch_id,product_id) DO UPDATE SET stock_qty=excluded.stock_qty`,
      [branchId, productId, qty],
    );
  }
  function movement(m) {
    return insertRow(tx, 'stock_movements', {
      id: randomUUID(),
      branch_id: branchId,
      product_id: m.productId,
      stock_before: m.stockBefore,
      delta: m.delta,
      stock_after: m.stockAfter,
      doc_type: m.docType,
      doc_id: m.docId,
      batch_code: m.batchCode || '',
      actor_id: m.actorId,
      actor_name: m.actorName,
      note: m.note || '',
      created_at: new Date(),
    });
  }
  async function createOrder(header, items, payments) {
    const id = await nextDocument(tx, 'order_doc_seq', 'HD', 4);
    const created = header.created_at || new Date().toISOString();
    await insertRow(tx, 'orders', {
      ...header,
      id,
      created_at: created,
      idempotency_key: header.idempotency_key || null,
      branch_id: branchId,
      register_id: registerId,
      einvoice_series: 'RF' + formatVnDate(created).slice(0, 4),
      einvoice_number: id,
      einvoice_lookup_code: 'RF-' + id,
      einvoice_status: 'PENDING_ISSUE',
    });
    for (const { sale_unit: unit, ...item } of items) {
      await insertRow(tx, 'order_items', {
        order_id: id,
        ...item,
        sale_unit_code: unit?.code,
        sale_unit_name: unit?.name,
        sale_unit_qty: unit?.qty,
        sale_unit_factor: unit?.factor,
        sale_unit_price: unit?.price,
      });
    }
    for (const p of payments) {
      await insertRow(tx, 'order_payments', {
        order_id: id,
        method: p.method,
        amount: p.amount,
        received_amount: p.receivedAmount,
        change_amount: p.changeAmount,
        payment_ref: p.paymentRef,
        created_at: created,
      });
    }
    const row = rowValues(
      await tx.queryOne(
        `SELECT o.*, coalesce(c.name,'Khách lẻ') AS customer_name,
      coalesce(c.phone,'') AS customer_phone, u.full_name AS cashier_name, u.username AS cashier_username,
      p.code AS promotion_code,p.name AS promotion_name,v.code AS voucher_code,v.name AS voucher_name
      FROM orders o JOIN users u ON u.id=o.cashier_id LEFT JOIN customers c ON c.id=o.customer_id
      LEFT JOIN promotions p ON p.id=o.promotion_id LEFT JOIN vouchers v ON v.id=o.voucher_id WHERE o.id=$1`,
        [id],
      ),
    );
    row.items = (
      await tx.queryMany(
        `SELECT i.*,p.sku,p.barcode,p.image_url,p.non_returnable,u.name AS unit_name
      FROM order_items i JOIN products p ON p.id=i.product_id JOIN units u ON u.code=p.unit_code
      WHERE order_id=$1 ORDER BY i.id`,
        [id],
      )
    ).map((i) => ({ ...rowValues(i), id: toSafeInt(i.id) }));
    row.returns = [];
    row.payments = (
      await tx.queryMany('SELECT * FROM order_payments WHERE order_id=$1 ORDER BY id', [id])
    ).map(rowValues);
    return row;
  }
  return {
    setStock,
    movement,
    createOrder,
    async attach(id, receipt) {
      const r = await tx.execute(
        'UPDATE orders SET offline_receipt_id=$2 WHERE id=$1 AND (offline_receipt_id IS NULL OR offline_receipt_id=$2)',
        [id, receipt],
      );
      return r.rowCount === 1;
    },
    async allocate(id, allocations) {
      for (const a of allocations)
        await insertRow(tx, 'order_item_batches', {
          order_id: id,
          order_item_id: a.orderItemId,
          product_id: a.productId,
          batch_id: a.batchId,
          batch_code: a.batchCode,
          expiry_date: a.expiryDate || null,
          qty: a.qty,
          cost_price: toDecimalString(String(a.costPrice)),
          created_at: a.createdAt,
        });
    },
    async redeem(v) {
      await tx.execute('UPDATE vouchers SET used_count=used_count+1 WHERE id=$1', [v.voucherId]);
      return insertRow(tx, 'voucher_redemptions', {
        id: randomUUID(),
        voucher_id: v.voucherId,
        order_id: v.orderId,
        customer_id: v.customerId,
        discount_amount: v.discountAmount,
        redeemed_at: new Date(),
      });
    },
    points(p) {
      return insertRow(tx, 'customer_point_transactions', {
        id: randomUUID(),
        customer_id: p.customerId,
        type: p.type,
        delta_points: p.deltaPoints,
        balance_after: p.balanceAfter,
        order_id: p.orderId,
        return_id: p.returnId ?? null,
        actor_id: p.actorId,
        actor_name: p.actorName,
        note: p.note,
        created_at: new Date(),
      });
    },
    adjustment(a) {
      return insertRow(tx, 'shift_offline_adjustments', {
        order_id: a.orderId,
        shift_id: a.shiftId,
        amount: a.amount,
        approved_by: a.approvedBy,
        reason: a.reason,
        created_at: a.createdAt,
      });
    },
  };
}

module.exports = { rowValues, insertRow, nextDocument, writeAudit, createLedger };
