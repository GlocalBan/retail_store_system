'use strict';
const { vnSqlDate } = require('./dbAdapter.js');
const { globalStatement, currentBranch } = require('./branchScope.js');

class PromotionRepository {
  constructor(db) {
    this.db = db;
  }

  nextId() {
    const rows = this.db.prepare(`SELECT id FROM promotions WHERE id LIKE 'KM%'`).all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^KM(\d+)$/.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `KM${String(maxNum + 1).padStart(3, '0')}`;
  }

  getSummary() {
    return this.db.prepare(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN status = 'DangDienRa' THEN 1 END) AS activeCount,
              COUNT(CASE WHEN status = 'SapDienRa' THEN 1 END) AS upcomingCount,
              COUNT(CASE WHEN status = 'TamDung' THEN 1 END) AS pausedCount,
              COUNT(CASE WHEN status IN ('KetThuc', 'DaHuy') THEN 1 END) AS endedCount,
              COUNT(CASE WHEN scope = 'NEAR_EXPIRY' THEN 1 END) AS nearExpiryCount
       FROM promotions`,
    ).get();
  }

  list({ pagination, search = '', status = '' } = {}) {
    const clauses = [];
    const params = [];
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push('(lower(code) LIKE ? OR lower(name) LIKE ? OR lower(id) LIKE ?)');
      params.push(q, q, q);
    }
    if (status && status.trim()) {
      clauses.push('status = ?');
      params.push(status.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM promotions ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, pagination?.limit ?? -1, pagination?.offset ?? 0);
  }

  findById(id) {
    return this.db.prepare('SELECT * FROM promotions WHERE id = ?').get(id) || null;
  }

  findByCode(code) {
    return this.db.prepare('SELECT * FROM promotions WHERE lower(code) = lower(?)').get(String(code || '').trim()) || null;
  }

  create(data) {
    const nowIso = new Date().toISOString();
    const id = data.id || this.nextId();
    this.db
      .prepare(
        `INSERT INTO promotions (
           id, code, name, discount_type, discount_value, min_order_amount,
           max_discount, start_date, end_date, usage_limit, used_count,
           scope, category_code, near_expiry_days, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.code,
        data.name,
        data.discount_type,
        data.discount_value,
        data.min_order_amount ?? 0,
        data.max_discount ?? 0,
        data.start_date,
        data.end_date,
        data.usage_limit ?? 1000,
        data.scope || 'INVOICE',
        data.category_code || '',
        data.near_expiry_days ?? 14,
        data.status || 'DangDienRa',
        nowIso,
      );
    if (Array.isArray(data.product_ids)) {
      this.setProducts(id, data.product_ids);
    }
    return this.findById(id);
  }

  update(id, fields) {
    const allowed = [
      'code',
      'name',
      'discount_type',
      'discount_value',
      'min_order_amount',
      'max_discount',
      'start_date',
      'end_date',
      'usage_limit',
      'scope',
      'category_code',
      'near_expiry_days',
      'status',
    ];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`);
        params.push(fields[key]);
      }
    }
    if (sets.length) {
      params.push(id);
      this.db.prepare(`UPDATE promotions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    if (Array.isArray(fields.product_ids)) {
      this.setProducts(id, fields.product_ids);
    }
    return this.findById(id);
  }

  setProducts(promoId, productIds = []) {
    this.db.prepare('DELETE FROM promotion_products WHERE promotion_id = ?').run(promoId);
    const ins = this.db.prepare('INSERT OR IGNORE INTO promotion_products (promotion_id, product_id) VALUES (?, ?)');
    for (const pid of productIds) {
      if (pid) ins.run(promoId, String(pid).trim());
    }
  }

  getProductIds(promoId) {
    return this.db
      .prepare('SELECT product_id FROM promotion_products WHERE promotion_id = ? ORDER BY product_id ASC')
      .all(promoId)
      .map((r) => r.product_id);
  }

  incrementUsedCount(id) {
    this.db.prepare('UPDATE promotions SET used_count = used_count + 1 WHERE id = ?').run(id);
    return this.findById(id);
  }

  decrementUsedCount(id) {
    this.db
      .prepare('UPDATE promotions SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END WHERE id = ?')
      .run(id);
    return this.findById(id);
  }
}

class CustomerRepository {
  constructor(db) {
    this.db = db;
  }

  nextId() {
    const rows = this.db.prepare(`SELECT id FROM customers WHERE id LIKE 'KH%'`).all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^KH(\d+)$/.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `KH${String(maxNum + 1).padStart(3, '0')}`;
  }

  list({ pagination, search = '', status = '' } = {}) {
    const clauses = [];
    const params = [];
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push('(lower(c.id) LIKE ? OR lower(c.name) LIKE ? OR lower(c.phone) LIKE ? OR lower(c.email) LIKE ?)');
      params.push(q, q, q, q);
    }
    if (status && status.trim()) {
      clauses.push('c.status = ?');
      params.push(status.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id AND o.status != 'DaHuy') AS order_count,
                (SELECT COALESCE(SUM(o.total_amount), 0) FROM orders o WHERE o.customer_id = c.id AND o.status != 'DaHuy') AS gross_spent,
                (SELECT COALESCE(SUM(r.refund_amount), 0)
                   FROM returns r
                   JOIN orders o2 ON o2.id = r.order_id
                  WHERE o2.customer_id = c.id AND r.status = 'DaXacNhan') AS refunded_total
         FROM customers c
         ${where}
         ORDER BY c.id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, pagination?.limit ?? -1, pagination?.offset ?? 0);
  }

  findById(id) {
    return this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id) || null;
  }

  findByPhone(phone) {
    return this.db.prepare('SELECT * FROM customers WHERE phone = ?').get(String(phone || '').trim()) || null;
  }

  create(data) {
    const nowIso = new Date().toISOString();
    const id = data.id || this.nextId();
    this.db
      .prepare(
        `INSERT INTO customers (id, name, phone, email, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, data.name, data.phone, data.email || '', data.status || 'HoatDong', nowIso);
    return this.findById(id);
  }

  update(id, fields) {
    const allowed = ['name', 'phone', 'email', 'status'];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`);
        params.push(fields[key]);
      }
    }
    if (!sets.length) return this.findById(id);
    params.push(id);
    this.db.prepare(`UPDATE customers SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.findById(id);
  }

  updatePoints(id, nextBalance) {
    this.db.prepare('UPDATE customers SET loyalty_points = ? WHERE id = ?').run(Number(nextBalance) || 0, id);
    return this.findById(id);
  }

  getLoyaltyLiabilitySummary() {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(loyalty_points), 0) AS total_points,
                COUNT(CASE WHEN loyalty_points > 0 THEN 1 END) AS holders_count
         FROM customers`,
      )
      .get();
    return {
      totalOutstandingPoints: Number(row?.total_points) || 0,
      holdersCount: Number(row?.holders_count) || 0,
    };
  }
}

class CustomerPointRepository {
  constructor(db) {
    this.db = db;
  }

  nextId() {
    const rows = this.db.prepare(`SELECT id FROM customer_point_transactions WHERE id LIKE 'PT%'`).all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^PT(\d+)$/.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `PT${String(maxNum + 1).padStart(5, '0')}`;
  }

  findByIdempotencyKey(key) {
    const clean = String(key || '').trim();
    if (!clean) return null;
    return (
      this.db
        .prepare('SELECT * FROM customer_point_transactions WHERE idempotency_key = ? LIMIT 1')
        .get(clean) || null
    );
  }

  append(entry) {
    const id = entry.id || this.nextId();
    const createdAt = entry.createdAt || entry.created_at || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO customer_point_transactions (
           id, customer_id, type, delta_points, balance_after, order_id, return_id,
           actor_id, actor_name, idempotency_key, note, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.customerId || entry.customer_id,
        entry.type,
        Number(entry.deltaPoints ?? entry.delta_points),
        Number(entry.balanceAfter ?? entry.balance_after),
        entry.orderId || entry.order_id || null,
        entry.returnId || entry.return_id || null,
        entry.actorId || entry.actor_id || null,
        entry.actorName || entry.actor_name || 'Hệ thống',
        entry.idempotencyKey || entry.idempotency_key || null,
        entry.note || '',
        createdAt,
      );
    return this.db.prepare('SELECT * FROM customer_point_transactions WHERE id = ?').get(id);
  }

  listByCustomer(customerId, { type = '', limit = 50 } = {}) {
    const clauses = ['customer_id = ?'];
    const params = [customerId];
    if (type && String(type).trim()) {
      clauses.push('type = ?');
      params.push(String(type).trim());
    }
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    params.push(safeLimit);
    return this.db
      .prepare(
        `SELECT * FROM customer_point_transactions
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params);
  }

  getSummaryByCustomer(customerId) {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'EARN' THEN delta_points ELSE 0 END), 0) AS total_earned,
           COALESCE(SUM(CASE WHEN type = 'REDEEM' THEN ABS(delta_points) ELSE 0 END), 0) AS total_redeemed,
           COALESCE(SUM(CASE WHEN type = 'RETURN_RESTORE' THEN delta_points ELSE 0 END), 0) AS total_restored,
           COALESCE(SUM(CASE WHEN type = 'RETURN_CLAWBACK' THEN ABS(delta_points) ELSE 0 END), 0) AS total_clawed_back,
           COALESCE(SUM(CASE WHEN type = 'ADJUST' THEN delta_points ELSE 0 END), 0) AS total_adjusted
         FROM customer_point_transactions
         WHERE customer_id = ?`,
      )
      .get(customerId);
    return {
      totalEarned: Number(row?.total_earned) || 0,
      totalRedeemed: Number(row?.total_redeemed) || 0,
      totalRestored: Number(row?.total_restored) || 0,
      totalClawedBack: Number(row?.total_clawed_back) || 0,
      totalAdjusted: Number(row?.total_adjusted) || 0,
    };
  }
}

class OrderRepository {
  constructor(db) {
    this.db = db;
  }

  nextId() {
    const rows = globalStatement(this.db, `SELECT id FROM orders WHERE id LIKE 'HD%'`).all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^HD(\d+)$/.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `HD${String(maxNum + 1).padStart(4, '0')}`;
  }

  list({ pagination,
    search = '',
    status = '',
    paymentMethod = '',
    customerId = '',
    shiftId = '',
    fromDate = '',
    toDate = '',
  } = {}) {
    const clauses = [];
    const params = [];
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push(
        '(lower(o.id) LIKE ? OR lower(COALESCE(c.name, \'khach le\')) LIKE ? OR lower(COALESCE(c.phone, \'\')) LIKE ? OR lower(u.full_name) LIKE ? OR lower(o.payment_ref) LIKE ? OR lower(o.note) LIKE ?)',
      );
      params.push(q, q, q, q, q, q);
    }
    if (status && status.trim()) {
      clauses.push('o.status = ?');
      params.push(status.trim());
    }
    if (paymentMethod && paymentMethod.trim()) {
      clauses.push(`CASE WHEN (SELECT COUNT(*) FROM order_payments op WHERE op.order_id = o.id) > 1
        THEN 'SPLIT' ELSE o.payment_method END = ?`);
      params.push(paymentMethod.trim());
    }
    if (customerId && customerId.trim()) {
      clauses.push('o.customer_id = ?');
      params.push(customerId.trim());
    }
    if (shiftId && shiftId.trim()) {
      clauses.push('o.shift_id = ?');
      params.push(shiftId.trim());
    }
    if (fromDate && fromDate.trim()) {
      clauses.push(
        `${vnSqlDate('o.created_at')} >= ?`,
      );
      params.push(fromDate.trim());
    }
    if (toDate && toDate.trim()) {
      clauses.push(
        `${vnSqlDate('o.created_at')} <= ?`,
      );
      params.push(toDate.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT o.*,
                (SELECT COUNT(*) FROM order_payments op WHERE op.order_id = o.id) AS payment_count,
                COALESCE(c.name, 'Khách lẻ') AS customer_name,
                COALESCE(c.phone, '') AS customer_phone,
                u.full_name AS cashier_name,
                u.username AS cashier_username,
                pr.code AS promotion_code,
                pr.name AS promotion_name,
                v.code AS voucher_code,
                v.name AS voucher_name,
                (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
                (SELECT COALESCE(SUM(oi.qty), 0) FROM order_items oi WHERE oi.order_id = o.id) AS total_qty,
                (SELECT COALESCE(SUM(r.refund_amount), 0) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS refunded_amount,
                (SELECT COALESCE(SUM(r.point_shortfall_deduction), 0) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS point_shortfall_total
         FROM orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         JOIN users u ON u.id = o.cashier_id
         LEFT JOIN promotions pr ON pr.id = o.promotion_id
         LEFT JOIN vouchers v ON v.id = o.voucher_id
         ${where}
         ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pagination?.limit ?? -1, pagination?.offset ?? 0);
  }

  getSummary({ shiftId = '' } = {}) {
    const cleanShift = String(shiftId || '').trim();
    const where = cleanShift ? 'WHERE o.shift_id = ?' : '';
    const params = cleanShift ? [cleanShift] : [];
    return (
      this.db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN o.status = 'DaThanhToan' THEN 1 ELSE 0 END), 0) AS paid_count,
             COALESCE(SUM(CASE WHEN o.status IN ('TraMotPhan', 'DaHoanTra') THEN 1 ELSE 0 END), 0) AS returned_count,
             COALESCE(SUM(CASE WHEN o.status != 'DaHuy' THEN o.total_amount ELSE 0 END), 0) AS gross_revenue,
             COALESCE(SUM(CASE WHEN o.status != 'DaHuy' THEN COALESCE((SELECT SUM(r.refund_amount) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan'), 0) ELSE 0 END), 0) AS refunded_total,
             COALESCE(SUM(CASE WHEN o.status != 'DaHuy' THEN COALESCE((SELECT SUM(r.point_shortfall_deduction) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan'), 0) ELSE 0 END), 0) AS shortfall_total
           FROM orders o
           ${where}`,
        )
        .get(...params) || {
        total: 0,
        paid_count: 0,
        returned_count: 0,
        gross_revenue: 0,
        refunded_total: 0,
        shortfall_total: 0,
      }
    );
  }

  findById(id) {
    const header =
      this.db
        .prepare(
          `SELECT o.*,
                  COALESCE(c.name, 'Khách lẻ') AS customer_name,
                  COALESCE(c.phone, '') AS customer_phone,
                  u.full_name AS cashier_name,
                  u.username AS cashier_username,
                  pr.code AS promotion_code,
                  pr.name AS promotion_name,
                  v.code AS voucher_code,
                  v.name AS voucher_name,
                  (SELECT COALESCE(SUM(r.refund_amount), 0) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS refunded_amount,
                  (SELECT COALESCE(SUM(r.point_shortfall_deduction), 0) FROM returns r WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS point_shortfall_total
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           JOIN users u ON u.id = o.cashier_id
           LEFT JOIN promotions pr ON pr.id = o.promotion_id
           LEFT JOIN vouchers v ON v.id = o.voucher_id
           WHERE o.id = ?`,
        )
        .get(id) || null;
    if (!header) return null;

    const items = this.db
      .prepare(
        `SELECT oi.*, p.sku, p.barcode, p.image_url, p.non_returnable, un.name AS unit_name
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         JOIN units un ON un.code = p.unit_code
         WHERE oi.order_id = ?
         ORDER BY oi.id ASC`,
      )
      .all(id);

    const returns = this.db
      .prepare(
        `SELECT r.*, uc.full_name AS created_by_name, ua.full_name AS approved_by_name
         FROM returns r
         JOIN users uc ON uc.id = r.created_by
         LEFT JOIN users ua ON ua.id = r.approved_by
         WHERE r.order_id = ?
         ORDER BY r.created_at DESC, r.id DESC`,
      )
      .all(id);

    const payments = this.db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id').all(id);
    return { ...header, items, returns, payments };
  }

  findByIdempotencyKey(key) {
    const clean = String(key || '').trim();
    if (!clean) return null;
    const row = globalStatement(this.db, 'SELECT id, branch_id FROM orders WHERE idempotency_key = ?').get(clean);
    if (!row) return null;
    return row.branch_id !== currentBranch() ? { inaccessible: true } : this.findById(row.id);
  }

  findByPaymentRef(paymentRef) {
    const clean = String(paymentRef || '').trim();
    if (!clean) return null;
    return (
      globalStatement(this.db,
          `SELECT o.id, o.branch_id FROM orders o
           WHERE o.status != 'DaHuy' AND (
             (o.payment_ref != '' AND lower(trim(o.payment_ref)) = lower(?)) OR EXISTS (
               SELECT 1 FROM order_payments p WHERE p.order_id = o.id AND p.payment_ref != '' AND lower(p.payment_ref) = lower(?)
             ))
           LIMIT 1`,
        ).get(clean, clean) || null
    );
  }

  attachOfflineReceipt(orderId, receiptId) {
    const existing = globalStatement(this.db, 'SELECT id FROM orders WHERE offline_receipt_id = ?').get(receiptId);
    if (existing && existing.id !== orderId) return false;
    this.db.prepare('UPDATE orders SET offline_receipt_id = ? WHERE id = ? AND (offline_receipt_id IS NULL OR offline_receipt_id = ?)')
      .run(receiptId, orderId, receiptId);
    return this.findById(orderId)?.offline_receipt_id === receiptId;
  }

  create(header, items, payments = []) {
    const nowIso = header.created_at || new Date().toISOString();
    const id = header.id || this.nextId();
    this.db
      .prepare(
        `INSERT INTO orders (
           id, customer_id, cashier_id, shift_id, discount_mode, promotion_id, voucher_id,
           subtotal, invoice_discount, points_redeemed, points_discount, points_earned, point_value_snapshot,
           tax_rate, tax_amount, total_amount,
           payment_method, cash_received, cash_change, payment_ref, idempotency_key,
           status, note, offline_sold_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        header.customer_id || null,
        header.cashier_id,
        header.shift_id || null,
        header.discount_mode || 'NONE',
        header.promotion_id || null,
        header.voucher_id || null,
        header.subtotal,
        header.invoice_discount || 0,
        header.points_redeemed || 0,
        header.points_discount || 0,
        header.points_earned || 0,
        header.point_value_snapshot || 0,
        header.tax_rate || 0,
        header.tax_amount || 0,
        header.total_amount,
        header.payment_method,
        header.cash_received || 0,
        header.cash_change || 0,
        header.payment_ref || '',
        header.idempotency_key || null,
        header.status || 'DaThanhToan',
        header.note || '',
        header.offline_sold_at ?? null,
        nowIso,
      );

    if ((header.status || 'DaThanhToan') === 'DaThanhToan') {
      const year = new Date(Date.parse(nowIso) + 7 * 3_600_000).getUTCFullYear();
      this.db.prepare(`UPDATE orders
        SET einvoice_series = ?, einvoice_number = ?, einvoice_lookup_code = ?, einvoice_status = 'PENDING_ISSUE'
        WHERE id = ?`).run(`RF${year}`, id, `RF-${id}`, id);
    }
    const insertItem = this.db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name_snapshot,
        unit_price_snapshot, unit_cost_snapshot,
        qty, line_discount, promo_discount, pre_tax_line_total, paid_line_total,
        tax_rate, tax_category, taxable_amount, tax_amount,
        sale_unit_code, sale_unit_name, sale_unit_qty, sale_unit_factor, sale_unit_price, returned_qty
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    for (const item of items) {
      insertItem.run(
        id,
        item.product_id,
        item.product_name_snapshot,
        item.unit_price_snapshot,
        item.unit_cost_snapshot,
        item.qty,
        item.line_discount || 0,
        item.promo_discount || 0,
        item.pre_tax_line_total !== undefined ? item.pre_tax_line_total : null,
        item.paid_line_total !== undefined ? item.paid_line_total : null,
        item.tax_rate ?? null,
        item.tax_category ?? null,
        item.taxable_amount ?? null,
        item.tax_amount ?? null,
        item.sale_unit?.code ?? null,
        item.sale_unit?.name ?? null,
        item.sale_unit?.qty ?? null,
        item.sale_unit?.factor ?? null,
        item.sale_unit?.price ?? null,
      );
    }
    const insertPayment = this.db.prepare(`INSERT INTO order_payments
      (order_id, method, amount, payment_ref, received_amount, change_amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const payment of payments) {
      insertPayment.run(id, payment.method, payment.amount, payment.paymentRef, payment.receivedAmount, payment.changeAmount, nowIso);
    }
    return this.findById(id);
  }

  updateStatus(id, status) {
    this.db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, id);
    return this.findById(id);
  }

  incrementItemReturnedQty(orderId, productId, addQty) {
    this.db
      .prepare(
        `UPDATE order_items
         SET returned_qty = returned_qty + ?
         WHERE order_id = ? AND product_id = ?`,
      )
      .run(addQty, orderId, productId);
  }

  recordItemBatches(orderId, allocations) {
    if (!Array.isArray(allocations) || allocations.length === 0) return;
    const nowIso = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO order_item_batches (
        order_id, order_item_id, product_id, batch_id, batch_code,
        expiry_date, qty, returned_qty, cost_price, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `);
    for (const a of allocations) {
      stmt.run(
        orderId,
        a.orderItemId || null,
        a.productId,
        a.batchId,
        a.batchCode || '',
        a.expiryDate || '',
        Number(a.qty),
        Math.max(0, Math.round(Number(a.costPrice) || 0)),
        a.createdAt || nowIso,
      );
    }
  }

  findItemBatches(orderId, productId) {
    return this.db
      .prepare(
        `SELECT *
         FROM order_item_batches
         WHERE order_id = ? AND product_id = ?
         ORDER BY id ASC`,
      )
      .all(orderId, productId);
  }

  incrementItemBatchReturnedQty(allocationId, addQty) {
    const res = this.db
      .prepare(
        `UPDATE order_item_batches
         SET returned_qty = returned_qty + ?
         WHERE id = ? AND returned_qty + ? <= qty`,
      )
      .run(addQty, allocationId, addQty);
    return Number(res?.changes || 0);
  }
}

class ReturnRepository {
  constructor(db) {
    this.db = db;
  }

  nextId() {
    const rows = globalStatement(this.db, `SELECT id FROM returns WHERE id LIKE 'TH%'`).all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^TH(\d+)$/.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `TH${String(maxNum + 1).padStart(4, '0')}`;
  }

  list({ pagination, search = '', status = '', orderId = '', fromDate = '', toDate = '' } = {}) {
    const clauses = [];
    const params = [];
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push(
        '(lower(r.id) LIKE ? OR lower(r.order_id) LIKE ? OR lower(r.reason) LIKE ? OR lower(COALESCE(c.name, \'khach le\')) LIKE ? OR lower(uc.full_name) LIKE ?)',
      );
      params.push(q, q, q, q, q);
    }
    if (status && status.trim()) {
      clauses.push('r.status = ?');
      params.push(status.trim());
    }
    if (orderId && orderId.trim()) {
      clauses.push('r.order_id = ?');
      params.push(orderId.trim());
    }
    if (fromDate && fromDate.trim()) {
      clauses.push(
        `${vnSqlDate('r.created_at')} >= ?`,
      );
      params.push(fromDate.trim());
    }
    if (toDate && toDate.trim()) {
      clauses.push(
        `${vnSqlDate('r.created_at')} <= ?`,
      );
      params.push(toDate.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT r.*,
                o.payment_method AS order_payment_method,
                o.total_amount AS order_total_amount,
                o.created_at AS order_created_at,
                COALESCE(c.name, 'Khách lẻ') AS customer_name,
                uc.full_name AS created_by_name,
                ua.full_name AS approved_by_name,
                (SELECT COUNT(*) FROM return_items ri WHERE ri.return_id = r.id) AS item_count,
                (SELECT COALESCE(SUM(ri.qty), 0) FROM return_items ri WHERE ri.return_id = r.id) AS total_qty
         FROM returns r
         JOIN orders o ON o.id = r.order_id
         LEFT JOIN customers c ON c.id = o.customer_id
         JOIN users uc ON uc.id = r.created_by
         LEFT JOIN users ua ON ua.id = r.approved_by
         ${where}
         ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pagination?.limit ?? -1, pagination?.offset ?? 0);
  }

  getSummary() {
    return (
      this.db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'ChoDuyet' THEN 1 ELSE 0 END), 0) AS pending_count,
             COALESCE(SUM(CASE WHEN status = 'DaXacNhan' THEN 1 ELSE 0 END), 0) AS approved_count,
             COALESCE(SUM(CASE WHEN status = 'TuChoi' THEN 1 ELSE 0 END), 0) AS rejected_count,
             COALESCE(SUM(CASE WHEN status = 'DaXacNhan' THEN refund_amount ELSE 0 END), 0) AS total_refunded
           FROM returns`,
        )
        .get() || {
        total: 0,
        pending_count: 0,
        approved_count: 0,
        rejected_count: 0,
        total_refunded: 0,
      }
    );
  }

  findById(id) {
    const header =
      this.db
        .prepare(
          `SELECT r.*,
                  o.payment_method AS order_payment_method,
                  o.total_amount AS order_total_amount,
                  o.created_at AS order_created_at,
                  COALESCE(c.name, 'Khách lẻ') AS customer_name,
                  uc.full_name AS created_by_name,
                  ua.full_name AS approved_by_name
           FROM returns r
           JOIN orders o ON o.id = r.order_id
           LEFT JOIN customers c ON c.id = o.customer_id
           JOIN users uc ON uc.id = r.created_by
           LEFT JOIN users ua ON ua.id = r.approved_by
           WHERE r.id = ?`,
        )
        .get(id) || null;
    if (!header) return null;

    const items = this.db
      .prepare(
        `SELECT ri.*, p.sku, p.name AS product_name, p.image_url, un.name AS unit_name,
                oi.unit_price_snapshot, oi.qty AS purchased_qty, oi.returned_qty AS order_returned_qty
         FROM return_items ri
         JOIN products p ON p.id = ri.product_id
         JOIN units un ON un.code = p.unit_code
         LEFT JOIN order_items oi ON oi.order_id = ? AND oi.product_id = ri.product_id
         WHERE ri.return_id = ?
         ORDER BY ri.id ASC`,
      )
      .all(header.order_id, id);

    return { ...header, items };
  }

  getPendingQtyMap(orderId, excludeReturnId = '') {
    const rows = this.db
      .prepare(
        `SELECT ri.product_id, COALESCE(SUM(ri.qty), 0) AS pending_qty
         FROM return_items ri
         JOIN returns r ON r.id = ri.return_id
         WHERE r.order_id = ? AND r.status = 'ChoDuyet' AND r.id != ?
         GROUP BY ri.product_id`,
      )
      .all(orderId, excludeReturnId || '');
    const map = new Map();
    for (const row of rows) {
      map.set(row.product_id, Number(row.pending_qty) || 0);
    }
    return map;
  }

  setItemTaxSnapshot(returnItemId, { taxRate, taxCategory, taxableAmount, taxAmount }) {
    this.db.prepare(`UPDATE return_items SET tax_rate = ?, tax_category = ?, taxable_amount = ?, tax_amount = ?
      WHERE id = ?`).run(taxRate, taxCategory, taxableAmount, taxAmount, returnItemId);
  }

  setItemRestockedQuantity(returnItemId, quantity) {
    this.db.prepare('UPDATE return_items SET restocked_qty = ? WHERE id = ?').run(quantity, returnItemId);
  }

  getRefundedLineAmountMap(orderId, { includePending = true, excludeReturnId = '' } = {}) {
    const statusClause = includePending ? "r.status IN ('DaXacNhan', 'ChoDuyet')" : "r.status = 'DaXacNhan'";
    const rows = this.db
      .prepare(
        `SELECT ri.product_id, COALESCE(SUM(ri.refund_line_amount), 0) AS refunded_amt
         FROM return_items ri
         JOIN returns r ON r.id = ri.return_id
         WHERE r.order_id = ? AND ${statusClause} AND r.id != ?
         GROUP BY ri.product_id`,
      )
      .all(orderId, excludeReturnId || '');
    const map = new Map();
    for (const row of rows) {
      map.set(row.product_id, Number(row.refunded_amt) || 0);
    }
    return map;
  }

  create(header, items) {
    const nowIso = header.created_at || new Date().toISOString();
    const id = header.id || this.nextId();
    this.db
      .prepare(
        `INSERT INTO returns (
           id, order_id, created_by, approved_by, reason, restock, refund_amount, status, created_at, resolved_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'ChoDuyet', ?, NULL)`,
      )
      .run(
        id,
        header.order_id,
        header.created_by,
        header.reason,
        header.restock ? 1 : 0,
        header.refund_amount,
        nowIso,
      );

    const insertItem = this.db.prepare(`
      INSERT INTO return_items (return_id, product_id, qty, refund_line_amount)
      VALUES (?, ?, ?, ?)
    `);
    for (const item of items) {
      insertItem.run(id, item.product_id, item.qty, item.refund_line_amount);
    }
    return this.findById(id);
  }

  updateStatus(id, status, extra = {}) {
    const sets = ['status = ?'];
    const params = [status];
    if (extra.cash_refund_amount !== undefined) {
      sets.push('cash_refund_amount = ?');
      params.push(extra.cash_refund_amount);
    }
    if (extra.approved_by !== undefined) {
      sets.push('approved_by = ?');
      params.push(extra.approved_by);
    }
    if (extra.resolved_at !== undefined) {
      sets.push('resolved_at = ?');
      params.push(extra.resolved_at);
    }
    if (extra.reason !== undefined) {
      sets.push('reason = ?');
      params.push(extra.reason);
    }
    if (extra.refund_shift_id !== undefined) {
      sets.push('refund_shift_id = ?');
      params.push(extra.refund_shift_id);
    }
    if (extra.adjustment_einvoice_code !== undefined) {
      sets.push('adjustment_einvoice_code = ?');
      params.push(extra.adjustment_einvoice_code);
    }
    if (extra.refund_amount !== undefined) {
      sets.push('refund_amount = ?');
      params.push(Number(extra.refund_amount) || 0);
    }
    if (extra.points_restored !== undefined) {
      sets.push('points_restored = ?');
      params.push(Number(extra.points_restored) || 0);
    }
    if (extra.points_clawback !== undefined) {
      sets.push('points_clawback = ?');
      params.push(Number(extra.points_clawback) || 0);
    }
    if (extra.point_shortfall_deduction !== undefined) {
      sets.push('point_shortfall_deduction = ?');
      params.push(Number(extra.point_shortfall_deduction) || 0);
    }
    params.push(id);
    this.db.prepare(`UPDATE returns SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.findById(id);
  }

  getApprovedPointReturnTotals(orderId) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(points_restored), 0) AS restored_total,
                COALESCE(SUM(points_clawback), 0) AS clawed_total,
                COALESCE(SUM(point_shortfall_deduction), 0) AS shortfall_total,
                COALESCE(SUM(refund_amount + point_shortfall_deduction), 0) AS gross_refund_total
         FROM returns
         WHERE order_id = ? AND status = 'DaXacNhan'`,
      )
      .get(orderId);
    return {
      restoredTotal: Number(row?.restored_total) || 0,
      clawedTotal: Number(row?.clawed_total) || 0,
      shortfallTotal: Number(row?.shortfall_total) || 0,
      grossRefundTotal: Number(row?.gross_refund_total) || 0,
    };
  }
}

module.exports = {
  PromotionRepository,
  CustomerRepository,
  CustomerPointRepository,
  OrderRepository,
  ReturnRepository,
};
