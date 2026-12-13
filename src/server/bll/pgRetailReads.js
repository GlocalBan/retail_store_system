'use strict';
const { retailReads } = require('../dal/pgRetailReads');
const { formatVnDate, toBool01 } = require('../dal/pgCodecs');
const { transferResponse } = require('../dal/pgStockTransfers');
const { PgTransfers } = require('./pgOperationsService');
const { SystemService } = require('./systemService');
const { SalesService } = require('./salesService');
const { WarehouseService } = require('./warehouseService');
const { getAvailableProductImages } = require('./catalogService');
const { assertRule } = require('./errors');

const permissions = new Map(
  Object.entries({
    'stock-audits': 'INVENTORY_VIEW',
    writeoffs: 'INVENTORY_VIEW',
    customers: 'CUSTOMER_MANAGE',
    orders: 'ORDER_VIEW',
    returns: 'RETURN_CREATE',
    promotions: 'PROMOTION_MANAGE',
    vouchers: 'VOUCHER_MANAGE',
    'stock-transfers': 'INVENTORY_VIEW',
    'product-images': 'PRODUCT_VIEW',
    purchases: 'PURCHASE_CREATE',
    'restock-suggestions': 'PURCHASE_CREATE',
    grns: 'PURCHASE_CREATE',
    'supplier-returns': 'PURCHASE_CREATE',
    payables: 'PAYABLE_MANAGE',
  }),
);

function retailRoute(url) {
  const match = /^\/api\/([a-z-]+)(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return;
  const [, kind, id] = match;
  if (!permissions.has(kind) || (id && !['orders', 'returns', 'stock-transfers'].includes(kind)))
    return;
  const activeOnly =
    ['promotions', 'vouchers'].includes(kind) && url.searchParams.get('activeOnly') === 'true';
  return [
    kind,
    activeOnly ? null : permissions.get(kind),
    { id: id && decodeURIComponent(id), activeOnly },
  ];
}

function select(rows, f) {
  const q = f.search?.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.status && r.status !== f.status) return false;
    for (const [name, column] of Object.entries({
      supplierId: 'supplier_id',
      purchaseId: 'purchase_id',
      customerId: 'customer_id',
      paymentMethod: 'payment_method',
      orderId: 'order_id',
    }))
      if (f[name] && r[column] !== f[name]) return false;
    if (f.fromDate && formatVnDate(r.created_at) < f.fromDate) return false;
    if (f.toDate && formatVnDate(r.created_at) > f.toDate) return false;
    return (
      !q ||
      [
        r.id,
        r.name,
        r.code,
        r.phone,
        r.email,
        r.customer_name,
        r.customer_phone,
        r.order_id,
        r.supplier_name,
        r.cashier_name,
        r.created_by_name,
        r.note,
      ].some((v) => v?.toLowerCase().includes(q))
    );
  });
}
const total = (rows, key) => rows.reduce((n, r) => n + Number(r[key] ?? 0), 0);
const count = (rows, ...statuses) => rows.filter((r) => statuses.includes(r.status)).length;

// Hydrate once per snapshot, then reuse the synchronous domain projections.
// No database calls may escape the transaction.
async function readRetail(tx, [kind, , { id, activeOnly }], ctx, params) {
  const { user, branchId } = ctx;
  if (activeOnly)
    assertRule(
      ctx.permissions.includes('POS_SELL') || ctx.permissions.includes(permissions.get(kind)),
      'Không đủ quyền bán hàng.',
      403,
    );
  const db = retailReads(tx, ctx);
  const f = Object.fromEntries(
    [
      'search',
      'status',
      'supplierId',
      'purchaseId',
      'customerId',
      'paymentMethod',
      'orderId',
      'fromDate',
      'toDate',
    ].map((k) => [k, params.get(k) || '']),
  );
  const repos = {};
  const sales = new SalesService(tx, repos);
  const warehouse = new WarehouseService(tx, repos);
  if (kind === 'product-images') return { items: getAvailableProductImages() };
  if (kind === 'stock-audits') {
    const rows = await db.audits();
    for (const r of rows) if (r.is_blind != null) r.is_blind = toBool01(r.is_blind);
    repos.stockAudits = { list: (filters) => select(rows, filters) };
    return warehouse.listStockAudits(f, user);
  }
  if (kind === 'writeoffs') {
    const rows = await db.writeoffs();
    repos.writeoffs = { list: (filters) => select(rows, filters) };
    return warehouse.listWriteOffs(f);
  }
  if (kind === 'stock-transfers') {
    const transfers = new PgTransfers(tx, { transfers: { find: db.transfer } });
    transfers.branchId = branchId;
    if (id) return { item: transferResponse(await transfers.get(user, id)) };
    await transfers.checkRole(user);
    assertRule(
      ['', 'Draft', 'InTransit', 'Received', 'ReceivedWithDiscrepancy'].includes(f.status),
      'Trạng thái điều chuyển không hợp lệ.',
      400,
    );
    return { items: await db.transfers(f.status), branches: await db.branches() };
  }
  if (kind === 'promotions' || kind === 'vouchers') {
    const rows = await db[kind]();
    const summary = {
      total: rows.length,
      activeCount: count(rows, 'DangDienRa'),
      pausedCount: count(rows, 'TamDung'),
      endedCount: count(rows, 'KetThuc', 'DaHuy'),
    };
    repos[kind] = { list: (filters) => select(rows, filters), getSummary: () => summary };
    if (kind === 'promotions') {
      const ids = new Map(rows.map((r) => [r.id, r.ids]));
      repos.promotions.getProductIds = (key) => ids.get(key);
      summary.upcomingCount = count(rows, 'SapDienRa');
      summary.nearExpiryCount = rows.filter((r) => r.scope === 'NEAR_EXPIRY').length;
      return sales.listPromotions(f, { activeOnly });
    }
    summary.totalRedeemed = total(rows, 'used_count');
    summary.totalRedeemedAmount = await db.redeemed();
    return sales.listVouchers(f, { activeOnly });
  }
  if (kind === 'customers' || (kind === 'orders' && id)) {
    const config = new SystemService(tx, {}).pgStoreConfig({ thamSo: await db.settings() });
    sales.systemService = { getPublicStoreConfig: () => config };
  }
  if (kind === 'customers') {
    const rows = await db.customers();
    repos.customers = {
      list: (filters) => select(rows, filters),
      getLoyaltyLiabilitySummary: () => ({
        totalOutstandingPoints: total(rows, 'loyalty_points'),
        holdersCount: rows.filter((r) => r.loyalty_points > 0).length,
      }),
    };
    return sales.listCustomers(f);
  }
  if (kind === 'orders') {
    const shift = user.role_code === 'CASHIER' ? await db.shift() : null;
    const rows = await db.orders(shift, id);
    if (id) {
      const order = rows.length ? await db.order(rows[0]) : null;
      const pending = order && (await db.pending(id));
      repos.orders = { findById: () => order };
      repos.returns = { getPendingQtyMap: () => pending };
      return {
        item: sales.getOrder(id, { canViewCost: ctx.permissions.includes('PRODUCT_COST_VIEW') }),
      };
    }
    const valid = rows.filter((r) => r.status !== 'DaHuy');
    repos.shifts = { findOpenByCashier: () => shift };
    repos.orders = {
      list: (filters) => select(rows, filters),
      getSummary: () => ({
        total: rows.length,
        paid_count: count(rows, 'DaThanhToan'),
        returned_count: count(rows, 'TraMotPhan', 'DaHoanTra'),
        gross_revenue: total(valid, 'total_amount'),
        refunded_total: total(valid, 'refunded_amount'),
        shortfall_total: total(valid, 'point_shortfall_total'),
      }),
    };
    return sales.listOrders(f, { actor: user });
  }
  if (kind === 'returns') {
    if (id) {
      const item = await db.returned(id);
      repos.returns = { findById: () => item };
      return { item: sales.getReturn(id) };
    }
    const rows = await db.returns();
    repos.returns = {
      list: (filters) => select(rows, filters),
      getSummary: () => ({
        total: rows.length,
        pending_count: count(rows, 'ChoDuyet'),
        approved_count: count(rows, 'DaXacNhan'),
        rejected_count: count(rows, 'TuChoi'),
        total_refunded: total(
          rows.filter((r) => r.status === 'DaXacNhan'),
          'refund_amount',
        ),
      }),
    };
    return sales.listReturns(f);
  }
  if (kind === 'purchases') {
    const rows = await db.purchases();
    repos.purchases = { list: (filters) => select(rows, filters) };
    return warehouse.listPurchases(f);
  }
  if (kind === 'restock-suggestions') {
    Object.assign(repos, await db.restock());
    return warehouse.getRestockSuggestions({ actor: user });
  }
  if (kind === 'grns') {
    const rows = await db.grns();
    repos.supplierOps = { listGrns: (filters) => select(rows, filters) };
    return warehouse.listGoodsReceipts(f);
  }
  if (kind === 'supplier-returns') {
    const rows = await db.supplierReturns();
    repos.supplierOps = { listSupplierReturns: (filters) => select(rows, filters) };
    return warehouse.listSupplierReturns(f);
  }
  assertRule(kind === 'payables', 'Không tìm thấy chức năng.', 404);
  const rows = await db.payables(),
    credits = await db.credits(f.supplierId);
  repos.supplierOps = {
    listPayables: (filters) => select(rows, filters),
    listSupplierCredits: () => credits,
    sumSupplierCredits: () => total(credits, 'remaining_amount'),
  };
  return warehouse.listPayables(f);
}
module.exports = { retailRoute, readRetail };
