'use strict';

// Only called on the authorized, branch-scoped read snapshot. Keep SQL and
// raw rows here. The services project the same public DTOs as SQLite.
const { MAX_PAGE_LIMIT } = require('../bll/pagination');
const { literalSearch } = require('./catalogSearch');
const { assertRule } = require('../bll/errors');
const { rowValues } = require('./pgPosLedger');
const { returnRepositories } = require('./pgReturns');
const { createTransferRepository } = require('./pgStockTransfers');
const { CatalogReads } = require('./catalogReads');
const { formatVnDate, toSafeInt } = require('./pgCodecs');
const { settings, branches } = require('./pgAuthRepository');

function retailReads(tx, { branchId, registerId, user }, { limit = MAX_PAGE_LIMIT, offset = 0 } = {}) {
  function page(sql, args) {
    return query(sql + ' LIMIT $' + (args.length + 1) + ' OFFSET $' + (args.length + 2), [...args, limit, offset]);
  }
  const query = async (sql, args = []) => (await tx.queryMany(sql, args)).map(rowValues);
  const scoped = (sql) => query(sql, [branchId]);
  const cashier = user.role_code === 'CASHIER';
  const docs = returnRepositories(tx, branchId);
  // Only repository constants supply identifiers and SQL expressions. Bind all request values.
  function list(
    sql,
    alias,
    filters = {},
    {
      args = [branchId],
      fields = {},
      search = [],
      dates = false,
      audit = false,
      order = alias + '.created_at DESC,' + alias + '.id DESC',
    } = {},
  ) {
    const clauses = [];
    const bind = (value) => '$' + args.push(value);
    for (const [field, column] of Object.entries({ status: alias + '.status', ...fields })) {
      const value = filters[field]?.trim();
      if (value) clauses.push(column + '=' + bind(value));
    }
    if (dates) {
      for (const name of ['fromDate', 'toDate']) {
        const day = filters[name]?.trim();
        if (!day) continue;
        const instant = new Date(day + 'T00:00:00Z');
        assertRule(
          /^\d{4}-\d\d-\d\d$/.test(day) &&
            !day.startsWith('0000') &&
            Number.isFinite(instant.getTime()) &&
            instant.toISOString().slice(0, 10) === day,
          'Ngày không hợp lệ.',
          400,
        );
        const date = bind(day) + '::date';
        clauses.push(
          alias +
            '.created_at ' +
            (name === 'fromDate' ? '>= ' + date : '< (' + date + '+1)') +
            "::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'",
        );
      }
    }
    if (search.length && filters.search?.trim()) {
      const like = (columns) => literalSearch(columns, filters.search, args, 'postgres');
      const direct = like(search);
      clauses.push(
        audit
          ? `(${direct} OR EXISTS (SELECT 1 FROM stock_audit_items sai
        JOIN products pr ON pr.id=sai.product_id WHERE sai.audit_id=a.id
        AND ${like(['pr.name', 'pr.sku', 'sai.reason'])}))`
          : direct,
      );
    }
    return page([sql, ...clauses].join(' AND ') + ' ORDER BY ' + order, args);
  }

  // Summaries cover the entire authorized scope, independently of list filters.
  async function summary(sql, args = [branchId]) {
    const row = await tx.queryOne(sql, args);
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toSafeInt(v ?? 0)]));
  }
  const campaignSummary = `SELECT count(*) AS total,
    count(*) FILTER(WHERE status='DangDienRa') AS "activeCount",
    count(*) FILTER(WHERE status='TamDung') AS "pausedCount",
    count(*) FILTER(WHERE status IN ('KetThuc','DaHuy')) AS "endedCount"`;
  const paymentCount = '(SELECT count(*) FROM order_payments WHERE order_id=o.id)';
  return {
    settings: () => settings(tx),
    customers: (f) =>
      list(
        `SELECT c.*,
      (SELECT count(*) FROM orders o WHERE o.branch_id=$1 AND o.customer_id=c.id AND o.status<>'DaHuy') AS order_count,
      (SELECT coalesce(sum(total_amount),0) FROM orders o WHERE o.branch_id=$1 AND o.customer_id=c.id AND o.status<>'DaHuy') AS gross_spent,
      (SELECT coalesce(sum(r.refund_amount),0) FROM returns r JOIN orders o ON o.id=r.order_id
       WHERE o.branch_id=$1 AND r.branch_id=$1 AND o.customer_id=c.id AND r.status='DaXacNhan') AS refunded_total
      FROM customers c WHERE true`,
        'c',
        f,
        { search: ['c.id', 'c.name', 'c.phone', 'c.email'], order: 'c.name,c.id' },
      ),
    customerSummary: () =>
      summary(
        `SELECT sum(loyalty_points) AS "totalOutstandingPoints",
      count(*) FILTER(WHERE loyalty_points>0) AS "holdersCount" FROM customers`,
        [],
      ),
    promotions: (f) =>
      list(
        `SELECT p.*,ARRAY(SELECT product_id FROM promotion_products WHERE promotion_id=p.id ORDER BY product_id) AS ids
      FROM promotions p WHERE true`,
        'p',
        f,
        { args: [], search: ['p.id', 'p.code', 'p.name'] },
      ),
    vouchers: (f) =>
      list('SELECT * FROM vouchers v WHERE true', 'v', f, {
        args: [],
        search: ['v.id', 'v.code', 'v.name'],
      }),
    promotionSummary: () =>
      summary(
        campaignSummary +
          `,
      count(*) FILTER(WHERE status='SapDienRa') AS "upcomingCount",
      count(*) FILTER(WHERE scope='NEAR_EXPIRY') AS "nearExpiryCount" FROM promotions`,
        [],
      ),
    voucherSummary: () =>
      summary(
        campaignSummary +
          `,sum(used_count) AS "totalRedeemed",
      (SELECT sum(discount_amount) FROM voucher_redemptions) AS "totalRedeemedAmount" FROM vouchers`,
        [],
      ),
    orderSummary: (shift) =>
      summary(
        `SELECT count(*) AS total,
      count(*) FILTER(WHERE o.status='DaThanhToan') AS paid_count,
      count(*) FILTER(WHERE o.status IN ('TraMotPhan','DaHoanTra')) AS returned_count,
      sum(o.total_amount) FILTER(WHERE o.status<>'DaHuy') AS gross_revenue,
      sum(r.refund) FILTER(WHERE o.status<>'DaHuy') AS refunded_total,
      sum(r.shortfall) FILTER(WHERE o.status<>'DaHuy') AS shortfall_total
      FROM orders o LEFT JOIN (SELECT order_id,sum(refund_amount) AS refund,sum(point_shortfall_deduction) AS shortfall
        FROM returns WHERE branch_id=$1 AND status='DaXacNhan' GROUP BY order_id) r ON r.order_id=o.id
      WHERE o.branch_id=$1 AND ($2::text IS NULL OR o.shift_id=$2)`,
        [branchId, shift?.id ?? null],
      ),
    returnSummary: () =>
      summary(`SELECT count(*) AS total,
      count(*) FILTER(WHERE status='ChoDuyet') AS pending_count,
      count(*) FILTER(WHERE status='DaXacNhan') AS approved_count,
      count(*) FILTER(WHERE status='TuChoi') AS rejected_count,
      sum(refund_amount) FILTER(WHERE status='DaXacNhan') AS total_refunded FROM returns WHERE branch_id=$1`),
    purchaseSummary: () =>
      summary(`SELECT count(*) AS total,
      count(*) FILTER(WHERE status='Draft') AS "draftCount",
      count(*) FILTER(WHERE status='Confirmed') AS "confirmedCount",
      count(*) FILTER(WHERE status='Cancelled') AS "cancelledCount",
      sum(total_amount) FILTER(WHERE status='Confirmed') AS "totalConfirmedAmount" FROM purchases WHERE branch_id=$1`),
    auditSummary: () =>
      summary(`SELECT count(*) AS total,
      count(*) FILTER(WHERE status='DangDem') AS "countingCount",
      count(*) FILTER(WHERE status='ChoDemLai') AS "recountCount",
      count(*) FILTER(WHERE status='ChoDuyet') AS "pendingCount",
      count(*) FILTER(WHERE status='DaDuyet') AS "approvedCount",
      count(*) FILTER(WHERE status='DaHuy') AS "cancelledCount" FROM stock_audits WHERE branch_id=$1`),
    writeoffSummary: () =>
      summary(`SELECT count(*) AS total,
      count(*) FILTER(WHERE status='ChoDuyet') AS "pendingCount",
      count(*) FILTER(WHERE status='DaDuyet') AS "approvedCount",
      count(*) FILTER(WHERE status='DaHuy') AS "cancelledCount",
      sum(total_value) FILTER(WHERE status='DaDuyet') AS "totalApprovedLoss" FROM batch_writeoffs WHERE branch_id=$1`),
    shift: () =>
      tx.queryOne(
        "SELECT id FROM cashier_shifts WHERE branch_id=$1 AND register_id=$2 AND cashier_id=$3 AND status='DangMo'",
        [branchId, registerId, user.id],
      ),
    async orders(shift, id, f) {
      if (cashier && !shift) return [];
      return list(
        `SELECT o.*,${paymentCount} AS payment_count,coalesce(c.name,'Khách lẻ') AS customer_name,c.phone AS customer_phone,
        u.full_name AS cashier_name,u.username AS cashier_username,p.code AS promotion_code,p.name AS promotion_name,
        v.code AS voucher_code,v.name AS voucher_name,
        (SELECT count(*) FROM order_items WHERE order_id=o.id) AS item_count,
        (SELECT sum(qty) FROM order_items WHERE order_id=o.id) AS total_qty,
        coalesce(r.refund,0) AS refunded_amount,coalesce(r.shortfall,0) AS point_shortfall_total
        FROM orders o LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.cashier_id
        LEFT JOIN promotions p ON p.id=o.promotion_id LEFT JOIN vouchers v ON v.id=o.voucher_id
        LEFT JOIN LATERAL (SELECT sum(refund_amount) AS refund,sum(point_shortfall_deduction) AS shortfall
        FROM returns WHERE branch_id=$1 AND order_id=o.id AND status='DaXacNhan') r ON true
        WHERE o.branch_id=$1 AND ($2::text IS NULL OR o.shift_id=$2) AND ($3::text IS NULL OR o.id=$3)`,
        'o',
        id ? {} : f,
        {
          args: [branchId, cashier ? shift.id : null, id ?? null],
          dates: true,
          fields: {
            customerId: 'o.customer_id',
            paymentMethod: `CASE WHEN ${paymentCount}>1 THEN 'SPLIT' ELSE o.payment_method END`,
          },
          search: [
            'o.id',
            "coalesce(c.name,'khach le')",
            'c.phone',
            'u.full_name',
            'o.payment_ref',
            'o.note',
          ],
        },
      );
    },
    async order(row) {
      const data = await docs.orders.findById(row.id);
      data.items = await query(
        `SELECT i.*,p.sku,p.barcode,p.image_url,p.non_returnable,u.name AS unit_name
        FROM order_items i JOIN products p ON p.id=i.product_id JOIN units u ON u.code=p.unit_code
        WHERE i.order_id=$1 ORDER BY i.id`,
        [row.id],
      );
      return { ...data, ...row };
    },
    pending: docs.returns.getPendingQtyMap,
    returned: docs.returns.findById,
    returns: (f) =>
      list(
        `SELECT r.*,o.payment_method AS order_payment_method,o.total_amount AS order_total_amount,
        o.created_at AS order_created_at,coalesce(c.name,'Khách lẻ') AS customer_name,
        a.full_name AS created_by_name,b.full_name AS approved_by_name,
        (SELECT count(*) FROM return_items WHERE return_id=r.id) AS item_count,
        (SELECT sum(qty) FROM return_items WHERE return_id=r.id) AS total_qty
        FROM returns r JOIN orders o ON o.id=r.order_id LEFT JOIN customers c ON c.id=o.customer_id
        LEFT JOIN users a ON a.id=r.created_by LEFT JOIN users b ON b.id=r.approved_by
        WHERE r.branch_id=$1`,
        'r',
        f,
        {
          dates: true,
          fields: { orderId: 'r.order_id' },
          search: ['r.id', 'r.order_id', 'r.reason', "coalesce(c.name,'khach le')", 'a.full_name'],
        },
      ),
    branches: () => branches(tx),
    audits: (f) =>
      list(
        `SELECT a.*,u.full_name AS created_by_name,u.username AS created_by_username,
        b.full_name AS assigned_to_name,c.full_name AS recount_by_name,d.full_name AS approved_by_name,
        i.item_count,i.diff_item_count,i.total_diff_qty,i.total_abs_diff_value
        FROM stock_audits a LEFT JOIN users u ON u.id=a.created_by LEFT JOIN users b ON b.id=a.assigned_to
        LEFT JOIN users c ON c.id=a.recount_by LEFT JOIN users d ON d.id=a.approved_by
        LEFT JOIN LATERAL (SELECT count(*) AS item_count,count(*) FILTER(WHERE diff_qty<>0) AS diff_item_count,
          sum(diff_qty) AS total_diff_qty,sum(abs(diff_qty)*p.cost_price) AS total_abs_diff_value
          FROM stock_audit_items JOIN products p ON p.id=product_id WHERE audit_id=a.id) i ON true
        WHERE a.branch_id=$1`,
        'a',
        f,
        { dates: true, audit: true, search: ['a.id', 'a.note', 'u.full_name'] },
      ),
    writeoffs: (f) =>
      list(
        `SELECT w.*,a.full_name AS created_by_name,b.full_name AS approved_by_name,
        (SELECT count(*) FROM batch_writeoff_items WHERE writeoff_id=w.id) AS item_count
        FROM batch_writeoffs w LEFT JOIN users a ON a.id=w.created_by LEFT JOIN users b ON b.id=w.approved_by
        WHERE w.branch_id=$1`,
        'w',
        f,
        { dates: true, search: ['w.id', 'w.reason', 'a.full_name'] },
      ),
    transfers: (status) =>
      page(
        `SELECT t.*,s.name AS source_name,d.name AS destination_name
        FROM stock_transfers t JOIN branches s ON s.id=t.source_branch_id JOIN branches d ON d.id=t.destination_branch_id
        WHERE $1 IN (t.source_branch_id,t.destination_branch_id) AND ($2='' OR t.status=$2)
        ORDER BY t.created_at DESC,t.id DESC`,
        [branchId, status],
      ),
    async transfer(id) {
      const row = await tx.queryOne(
        'SELECT source_branch_id,destination_branch_id FROM stock_transfers WHERE id=$1 AND $2 IN (source_branch_id,destination_branch_id)',
        [id, branchId],
      );
      return (
        row &&
        createTransferRepository(tx, row.source_branch_id, row.destination_branch_id).find(id)
      );
    },
    purchases: (f) =>
      list(
        `SELECT p.*,s.name AS supplier_name,s.status AS supplier_status,
        a.full_name AS created_by_name,a.username AS created_by_username,b.full_name AS approved_by_name,
        (SELECT count(*) FROM purchase_items WHERE purchase_id=p.id) AS item_count,
        (SELECT sum(qty) FROM purchase_items WHERE purchase_id=p.id) AS total_qty
        FROM purchases p JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN users a ON a.id=p.created_by
        LEFT JOIN users b ON b.id=p.approved_by WHERE p.branch_id=$1`,
        'p',
        f,
        {
          dates: true,
          fields: { supplierId: 'p.supplier_id' },
          search: ['p.id', 's.name', 'p.note', 'a.full_name'],
        },
      ),
    grns: (f) =>
      list(
        `SELECT r.*,s.name AS supplier_name,a.full_name AS received_by_name,b.full_name AS approved_by_name,
        (SELECT sum(received_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_received_qty,
        (SELECT sum(rejected_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_rejected_qty
        FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users a ON a.id=r.received_by
        LEFT JOIN users b ON b.id=r.approved_by WHERE r.branch_id=$1`,
        'r',
        f,
        {
          fields: { supplierId: 'r.supplier_id', purchaseId: 'r.purchase_id' },
          order: 'r.created_at DESC,r.id DESC',
        },
      ),
    supplierReturns: (f) =>
      list(
        `SELECT r.*,s.name AS supplier_name,a.full_name AS created_by_name,b.full_name AS approved_by_name
        FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users a ON a.id=r.created_by
        LEFT JOIN users b ON b.id=r.approved_by WHERE r.branch_id=$1`,
        'r',
        f,
        { fields: { supplierId: 'r.supplier_id' }, order: 'r.created_at DESC,r.id DESC' },
      ),
    payables: (f) =>
      list(
        `SELECT p.*,s.name AS supplier_name,s.phone AS supplier_phone
        FROM supplier_payables p JOIN suppliers s ON s.id=p.supplier_id WHERE p.branch_id=$1`,
        'p',
        f,
        { fields: { supplierId: 'p.supplier_id' }, order: 'p.due_date,p.created_at DESC,p.id DESC' },
      ),
    creditTotal: (supplier) =>
      summary(`SELECT sum(remaining_amount) AS amount FROM supplier_credits
        WHERE branch_id=$1 AND ($2='' OR supplier_id=$2) AND remaining_amount>0`, [branchId, supplier]),
    credits: (supplier) =>
      page(
        `SELECT * FROM supplier_credits WHERE branch_id=$1 AND ($2='' OR supplier_id=$2)
        AND remaining_amount>0 ORDER BY created_at,id`,
        [branchId, supplier],
      ),
    async restock() {
      const catalog = new CatalogReads(tx, branchId);
      const products = await catalog.products(
        { status: 'DangKinhDoanh', stockLevel: 'low' },
        formatVnDate(new Date()),
      );
      const suppliers = await catalog.directory('suppliers', {});
      const pending =
        await scoped(`SELECT pi.product_id,sum(pi.qty) AS n FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id
        WHERE p.branch_id=$1 AND p.status IN ('Draft','GuiNCC','NCCPhanHoi','ThuongLuong','DaThongNhat','DangNhanHang') GROUP BY pi.product_id`);
      const locked =
        await scoped(`SELECT DISTINCT i.product_id FROM stock_audit_items i JOIN stock_audits a ON a.id=i.audit_id
        WHERE a.branch_id=$1 AND (a.status IN ('DangDem','ChoDemLai') OR (a.status='ChoDuyet' AND a.is_blind IS DISTINCT FROM false))`);
      return {
        products: { list: () => products },
        suppliers: { list: () => suppliers },
        purchases: {
          getPendingQtyByProduct: () => new Map(pending.map((r) => [r.product_id, toSafeInt(r.n)])),
        },
        stockAudits: { getBlindLockedProductIds: () => new Set(locked.map((r) => r.product_id)) },
      };
    },
  };
}
module.exports = { retailReads };
