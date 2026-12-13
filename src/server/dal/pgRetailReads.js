'use strict';

// Only called on the authorized, branch-scoped read snapshot. Keep SQL and
// raw rows here. The services project the same public DTOs as SQLite.
const { rowValues } = require('./pgPosLedger');
const { returnRepositories } = require('./pgReturns');
const { createTransferRepository } = require('./pgStockTransfers');
const { CatalogReads } = require('./catalogReads');
const { formatVnDate, toSafeInt } = require('./pgCodecs');
const { settings, branches } = require('./pgAuthRepository');

function retailReads(tx, { branchId, registerId, user }) {
  const query = async (sql, args = []) => (await tx.queryMany(sql, args)).map(rowValues);
  const scoped = (sql) => query(sql, [branchId]);
  const cashier = user.role_code === 'CASHIER';
  const docs = returnRepositories(tx, branchId);
  return {
    settings: () => settings(tx),
    customers: () => query('SELECT * FROM customers ORDER BY name,id'),
    promotions: () =>
      query(`SELECT p.*,ARRAY(SELECT product_id FROM promotion_products WHERE promotion_id=p.id ORDER BY product_id) AS ids
      FROM promotions p ORDER BY created_at DESC,id DESC`),
    vouchers: () => query('SELECT * FROM vouchers ORDER BY created_at DESC,id DESC'),
    redeemed: async () =>
      toSafeInt(
        (
          await tx.queryOne(
            'SELECT coalesce(sum(discount_amount),0) AS total FROM voucher_redemptions',
          )
        ).total,
      ),
    shift: () =>
      tx.queryOne(
        "SELECT id FROM cashier_shifts WHERE branch_id=$1 AND register_id=$2 AND cashier_id=$3 AND status='DangMo'",
        [branchId, registerId, user.id],
      ),
    async orders(shift, id) {
      if (cashier && !shift) return [];
      return query(
        `SELECT o.*,coalesce(c.name,'Khách lẻ') AS customer_name,c.phone AS customer_phone,
        u.full_name AS cashier_name,u.username AS cashier_username,p.code AS promotion_code,p.name AS promotion_name,
        v.code AS voucher_code,v.name AS voucher_name,
        (SELECT count(*) FROM order_items WHERE order_id=o.id) AS item_count,
        (SELECT sum(qty) FROM order_items WHERE order_id=o.id) AS total_qty,
        coalesce(r.refund,0) AS refunded_amount,coalesce(r.shortfall,0) AS point_shortfall_total
        FROM orders o LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.cashier_id
        LEFT JOIN promotions p ON p.id=o.promotion_id LEFT JOIN vouchers v ON v.id=o.voucher_id
        LEFT JOIN (SELECT order_id,sum(refund_amount) AS refund,sum(point_shortfall_deduction) AS shortfall
        FROM returns WHERE branch_id=$1 AND status='DaXacNhan' GROUP BY order_id) r ON r.order_id=o.id
        WHERE o.branch_id=$1 AND ($2::text IS NULL OR o.shift_id=$2) AND ($3::text IS NULL OR o.id=$3)
        ORDER BY o.created_at DESC,o.id DESC`,
        [branchId, cashier ? shift.id : null, id ?? null],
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
    returns: () =>
      scoped(`SELECT r.*,o.payment_method AS order_payment_method,o.total_amount AS order_total_amount,
        o.created_at AS order_created_at,coalesce(c.name,'Khách lẻ') AS customer_name,
        a.full_name AS created_by_name,b.full_name AS approved_by_name,
        (SELECT count(*) FROM return_items WHERE return_id=r.id) AS item_count,
        (SELECT sum(qty) FROM return_items WHERE return_id=r.id) AS total_qty
        FROM returns r JOIN orders o ON o.id=r.order_id LEFT JOIN customers c ON c.id=o.customer_id
        LEFT JOIN users a ON a.id=r.created_by LEFT JOIN users b ON b.id=r.approved_by
        WHERE r.branch_id=$1 ORDER BY r.created_at DESC,r.id DESC`),
    branches: () => branches(tx),
    audits: () =>
      scoped(`SELECT a.*,u.full_name AS created_by_name,u.username AS created_by_username,
        b.full_name AS assigned_to_name,c.full_name AS recount_by_name,d.full_name AS approved_by_name,
        i.item_count,i.diff_item_count,i.total_diff_qty,i.total_abs_diff_value
        FROM stock_audits a LEFT JOIN users u ON u.id=a.created_by LEFT JOIN users b ON b.id=a.assigned_to
        LEFT JOIN users c ON c.id=a.recount_by LEFT JOIN users d ON d.id=a.approved_by
        LEFT JOIN (SELECT audit_id,count(*) AS item_count,count(*) FILTER(WHERE diff_qty<>0) AS diff_item_count,
          sum(diff_qty) AS total_diff_qty,sum(abs(diff_qty)*p.cost_price) AS total_abs_diff_value
          FROM stock_audit_items JOIN products p ON p.id=product_id GROUP BY audit_id) i ON i.audit_id=a.id
        WHERE a.branch_id=$1 ORDER BY a.created_at DESC,a.id DESC`),
    writeoffs: () =>
      scoped(`SELECT w.*,a.full_name AS created_by_name,b.full_name AS approved_by_name,
        (SELECT count(*) FROM batch_writeoff_items WHERE writeoff_id=w.id) AS item_count
        FROM batch_writeoffs w LEFT JOIN users a ON a.id=w.created_by LEFT JOIN users b ON b.id=w.approved_by
        WHERE w.branch_id=$1 ORDER BY w.created_at DESC,w.id DESC`),
    transfers: (status) =>
      query(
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
    purchases: () =>
      scoped(`SELECT p.*,s.name AS supplier_name,s.status AS supplier_status,
        a.full_name AS created_by_name,a.username AS created_by_username,b.full_name AS approved_by_name,
        (SELECT count(*) FROM purchase_items WHERE purchase_id=p.id) AS item_count,
        (SELECT sum(qty) FROM purchase_items WHERE purchase_id=p.id) AS total_qty
        FROM purchases p JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN users a ON a.id=p.created_by
        LEFT JOIN users b ON b.id=p.approved_by WHERE p.branch_id=$1 ORDER BY p.created_at DESC,p.id DESC`),
    grns: () =>
      scoped(`SELECT r.*,s.name AS supplier_name,a.full_name AS received_by_name,b.full_name AS approved_by_name,
        (SELECT sum(received_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_received_qty,
        (SELECT sum(rejected_qty) FROM purchase_receipt_items WHERE receipt_id=r.id) AS total_rejected_qty
        FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users a ON a.id=r.received_by
        LEFT JOIN users b ON b.id=r.approved_by WHERE r.branch_id=$1 ORDER BY r.created_at DESC`),
    supplierReturns: () =>
      scoped(`SELECT r.*,s.name AS supplier_name,a.full_name AS created_by_name,b.full_name AS approved_by_name
        FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users a ON a.id=r.created_by
        LEFT JOIN users b ON b.id=r.approved_by WHERE r.branch_id=$1 ORDER BY r.created_at DESC`),
    payables: () =>
      scoped(`SELECT p.*,s.name AS supplier_name,s.phone AS supplier_phone
        FROM supplier_payables p JOIN suppliers s ON s.id=p.supplier_id WHERE p.branch_id=$1 ORDER BY p.due_date,p.created_at DESC`),
    credits: (supplier) =>
      query(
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
