'use strict';

const ORDER_TENDER_SQL = `(CASE WHEN (SELECT COUNT(*) FROM order_payments op WHERE op.order_id = o.id) > 1
  THEN 'SPLIT' ELSE o.payment_method END) AS payment_method`;

const PAID_ORDER_STATUSES_SQL = "('DaThanhToan', 'TraMotPhan', 'DaHoanTra')";
const SOLD_AT_SQL = 'COALESCE(o.offline_sold_at, o.created_at)';

const { vnSqlDate: vnDateExpr } = require('./dbAdapter.js');

class ReportRepository {
  constructor(db) {
    this.db = db;
  }

  getPaidOrdersInRange({ fromDate = '', toDate = '' } = {}) {
    const clauses = [`o.status IN ${PAID_ORDER_STATUSES_SQL}`];
    const params = [];
    const dateExpr = vnDateExpr(SOLD_AT_SQL);
    if (fromDate) {
      clauses.push(`${dateExpr} >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push(`${dateExpr} <= ?`);
      params.push(toDate);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return this.db
      .prepare(
        `SELECT o.id, o.customer_id, o.cashier_id, o.promotion_id,
                o.subtotal, o.invoice_discount, o.points_redeemed, o.points_discount, o.points_earned,
                o.tax_rate, o.tax_amount, o.total_amount,
                ${ORDER_TENDER_SQL}, o.status, o.created_at, ${SOLD_AT_SQL} AS sold_at,
                COALESCE(c.name, 'Khách lẻ') AS customer_name,
                u.full_name AS cashier_name,
                (SELECT COALESCE(SUM(r.refund_amount), 0)
                   FROM returns r
                  WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS refunded_amount
         FROM orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         JOIN users u ON u.id = o.cashier_id
         ${where}
         ORDER BY sold_at DESC, o.id DESC`,
      )
      .all(...params);
  }

  getPaidOrderItemsInRange({ fromDate = '', toDate = '' } = {}) {
    const clauses = [`o.status IN ${PAID_ORDER_STATUSES_SQL}`];
    const params = [];
    const dateExpr = vnDateExpr(SOLD_AT_SQL);
    if (fromDate) {
      clauses.push(`${dateExpr} >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push(`${dateExpr} <= ?`);
      params.push(toDate);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return this.db
      .prepare(
        `SELECT oi.id, oi.order_id, oi.product_id, oi.product_name_snapshot,
                oi.unit_price_snapshot, oi.unit_cost_snapshot, oi.qty, oi.line_discount,
                COALESCE(oi.sale_unit_qty * oi.sale_unit_price, oi.qty * oi.unit_price_snapshot) AS line_gross,
                oi.promo_discount, oi.pre_tax_line_total, oi.paid_line_total, oi.returned_qty,
                oi.tax_rate, oi.tax_category, oi.taxable_amount, oi.tax_amount,
                ${SOLD_AT_SQL} AS order_created_at,
                ${ORDER_TENDER_SQL},
                o.subtotal AS order_subtotal,
                o.invoice_discount AS order_invoice_discount,
                o.points_discount AS order_points_discount,
                o.tax_amount AS order_tax_amount,
                o.tax_rate AS order_tax_rate,
                o.total_amount AS order_total_amount,
                o.status AS order_status,
                p.sku, p.category_code,
                c.name AS category_name,
                u.name AS unit_name
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN products p ON p.id = oi.product_id
         JOIN categories c ON c.code = p.category_code
         JOIN units u ON u.code = p.unit_code
         ${where}
         ORDER BY oi.order_id ASC, oi.id ASC`,
      )
      .all(...params);
  }

  getApprovedReturnsInRange({ fromDate = '', toDate = '' } = {}) {
    const clauses = ["r.status = 'DaXacNhan'"];
    const params = [];
    const dateExpr = vnDateExpr('COALESCE(r.resolved_at, r.created_at)');
    if (fromDate) {
      clauses.push(`${dateExpr} >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push(`${dateExpr} <= ?`);
      params.push(toDate);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return this.db
      .prepare(
        `SELECT r.id, r.order_id, r.refund_amount, r.point_shortfall_deduction,
                r.points_restored, r.points_clawback, r.restock, r.status,
                r.created_at, r.resolved_at,
                COALESCE(r.resolved_at, r.created_at) AS effective_at,
                ${ORDER_TENDER_SQL},
                o.created_at AS order_created_at,
                o.subtotal AS order_subtotal,
                o.invoice_discount AS order_invoice_discount,
                o.points_discount AS order_points_discount,
                o.tax_amount AS order_tax_amount,
                o.total_amount AS order_total_amount
         FROM returns r
         JOIN orders o ON o.id = r.order_id
         ${where}
         ORDER BY COALESCE(r.resolved_at, r.created_at) DESC, r.id DESC`,
      )
      .all(...params);
  }

  getApprovedReturnItemsInRange({ fromDate = '', toDate = '' } = {}) {
    const clauses = ["r.status = 'DaXacNhan'"];
    const params = [];
    const dateExpr = vnDateExpr('COALESCE(r.resolved_at, r.created_at)');
    if (fromDate) {
      clauses.push(`${dateExpr} >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push(`${dateExpr} <= ?`);
      params.push(toDate);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return this.db
      .prepare(
        `SELECT ri.id, ri.return_id, ri.product_id, ri.qty, ri.refund_line_amount,
                ri.tax_rate, ri.tax_category, ri.taxable_amount, ri.tax_amount,
                COALESCE(ri.restocked_qty, (
                  SELECT SUM(CASE WHEN sm.doc_type = 'TRA_HANG' THEN sm.delta ELSE 0 END)
                    FROM stock_movements sm
                   WHERE sm.doc_id = ri.return_id AND sm.product_id = ri.product_id
                     AND sm.branch_id = r.branch_id
                     AND sm.doc_type IN ('TRA_HANG', 'TRA_HANG_HET_HAN', 'TRA_HANG_KHONG_RO_HSD')
                )) AS restocked_qty,
                r.order_id, r.restock, r.status, r.point_shortfall_deduction,
                COALESCE(r.resolved_at, r.created_at) AS effective_at,
                ${ORDER_TENDER_SQL},
                o.subtotal AS order_subtotal,
                o.invoice_discount AS order_invoice_discount,
                o.points_discount AS order_points_discount,
                o.tax_amount AS order_tax_amount,
                o.tax_rate AS order_tax_rate,
                o.total_amount AS order_total_amount,
                oi.unit_cost_snapshot, oi.unit_price_snapshot, oi.product_name_snapshot,
                p.sku, p.category_code,
                c.name AS category_name,
                u.name AS unit_name
         FROM return_items ri
         JOIN returns r ON r.id = ri.return_id
         JOIN orders o ON o.id = r.order_id
         JOIN order_items oi ON oi.order_id = r.order_id AND oi.product_id = ri.product_id
         JOIN products p ON p.id = ri.product_id
         JOIN categories c ON c.code = p.category_code
         JOIN units u ON u.code = p.unit_code
         ${where}
         ORDER BY COALESCE(r.resolved_at, r.created_at) DESC, ri.id ASC`,
      )
      .all(...params);
  }

  getInventorySnapshot({ categoryCode = '' } = {}) {
    const clauses = [];
    const params = [];
    if (categoryCode && categoryCode.trim()) {
      clauses.push('p.category_code = ?');
      params.push(categoryCode.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT p.id, p.sku, p.barcode, p.name, p.brand, p.pack_size,
                p.category_code, c.name AS category_name,
                p.unit_code, u.name AS unit_name,
                p.supplier_id, s.name AS supplier_name,
                p.sale_price, p.cost_price, p.stock_qty, p.min_stock, p.status, p.image_url
         FROM products p
         JOIN categories c ON c.code = p.category_code
         JOIN units u ON u.code = p.unit_code
         JOIN suppliers s ON s.id = p.supplier_id
         ${where}
         ORDER BY p.stock_qty ASC, p.name ASC`,
      )
      .all(...params);
  }

  getOperationalQueues() {
    const draftPurchases = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM purchases WHERE status = 'Draft'")
      .get().cnt;
    const pendingAudits = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM stock_audits WHERE status = 'ChoDuyet'")
      .get().cnt;
    const pendingReturns = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM returns WHERE status = 'ChoDuyet'")
      .get().cnt;
    const activeProducts = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM products WHERE status = 'DangKinhDoanh'")
      .get().cnt;
    const lowStockCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM products WHERE status = 'DangKinhDoanh' AND stock_qty <= min_stock")
      .get().cnt;
    const outOfStockCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM products WHERE status = 'DangKinhDoanh' AND stock_qty <= 0")
      .get().cnt;
    const lowStockProducts = this.db
      .prepare(
        `SELECT p.id, p.sku, p.name, p.stock_qty, p.min_stock, u.name AS unit_name, c.name AS category_name
         FROM products p
         JOIN units u ON u.code = p.unit_code
         JOIN categories c ON c.code = p.category_code
         WHERE p.status = 'DangKinhDoanh' AND p.stock_qty <= p.min_stock
         ORDER BY p.stock_qty ASC, p.name ASC
         LIMIT 8`,
      )
      .all();

    return {
      draftPurchases,
      pendingAudits,
      pendingReturns,
      activeProducts,
      lowStockCount,
      outOfStockCount,
      lowStockProducts,
    };
  }

  getRecentPaidOrders(limit = 6) {
    return this.db
      .prepare(
        `SELECT o.id, o.customer_id, o.total_amount, ${ORDER_TENDER_SQL}, o.status, o.created_at,
                COALESCE(c.name, 'Khách lẻ') AS customer_name,
                COALESCE(c.phone, '') AS customer_phone,
                u.full_name AS cashier_name,
                (SELECT COALESCE(SUM(r.refund_amount), 0)
                   FROM returns r
                  WHERE r.order_id = o.id AND r.status = 'DaXacNhan') AS refunded_amount
         FROM orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         JOIN users u ON u.id = o.cashier_id
         WHERE o.status IN ${PAID_ORDER_STATUSES_SQL}
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT ?`,
      )
      .all(limit);
  }

  /**
   * F-09B: Tổng hợp hao hụt âm (thiếu hàng) từ các phiếu kiểm kê kho đã duyệt (DaDuyet).
   */
  sumApprovedAuditShrinkage({ fromDate = '', toDate = '', categoryCode = '' } = {}) {
    const clauses = ["a.status = 'DaDuyet'", 'COALESCE(ai.applied_delta, ai.diff_qty) < 0'];
    const params = [];
    const dateExpr = vnDateExpr('COALESCE(a.approved_at, a.created_at)');
    if (fromDate) {
      clauses.push(`${dateExpr} >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      clauses.push(`${dateExpr} <= ?`);
      params.push(toDate);
    }
    if (categoryCode && String(categoryCode).trim()) {
      clauses.push('p.category_code = ?');
      params.push(String(categoryCode).trim());
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT a.id) AS doc_count,
                COALESCE(SUM(ABS(COALESCE(ai.applied_delta, ai.diff_qty))), 0) AS total_qty,
                COALESCE(SUM(ABS(COALESCE(ai.applied_delta, ai.diff_qty)) * COALESCE(ai.unit_cost_snapshot, p.cost_price)), 0) AS total_value
         FROM stock_audit_items ai
         JOIN stock_audits a ON a.id = ai.audit_id
         JOIN products p ON p.id = ai.product_id
         WHERE ${clauses.join(' AND ')}`,
      )
      .get(...params);
    return {
      docCount: Number(row?.doc_count) || 0,
      totalQty: Number(row?.total_qty) || 0,
      totalValue: Number(row?.total_value) || 0,
    };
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

module.exports = { ReportRepository, vnDateExpr };
