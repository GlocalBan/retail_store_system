'use strict';
const { readPage } = require('./pagination');
const { retailReads } = require('../dal/pgRetailReads');
const { toBool01 } = require('../dal/pgCodecs');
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
  const db = retailReads(tx, ctx, readPage(params));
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
    const rows = await db.audits(f);
    for (const r of rows) if (r.is_blind != null) r.is_blind = toBool01(r.is_blind);
    const summary = await db.auditSummary();
    repos.stockAudits = { list: () => rows, getSummary: () => summary };
    return warehouse.listStockAudits(f, user);
  }
  if (kind === 'writeoffs') {
    const rows = await db.writeoffs(f);
    const summary = await db.writeoffSummary();
    repos.writeoffs = { list: () => rows, getSummary: () => summary };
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
    const rows = await db[kind](activeOnly ? { ...f, status: 'DangDienRa' } : f);
    const summary = await (kind === 'promotions' ? db.promotionSummary() : db.voucherSummary());
    repos[kind] = { list: () => rows, getSummary: () => summary };
    if (kind === 'promotions') {
      const ids = new Map(rows.map((r) => [r.id, r.ids]));
      repos.promotions.getProductIds = (key) => ids.get(key);
      return sales.listPromotions(f, { activeOnly });
    }
    return sales.listVouchers(f, { activeOnly });
  }
  if (kind === 'customers' || (kind === 'orders' && id)) {
    const config = new SystemService(tx, {}).pgStoreConfig({ thamSo: await db.settings() });
    sales.systemService = { getPublicStoreConfig: () => config };
  }
  if (kind === 'customers') {
    const rows = await db.customers(f);
    const summary = await db.customerSummary();
    repos.customers = { list: () => rows, getLoyaltyLiabilitySummary: () => summary };
    return sales.listCustomers(f);
  }
  if (kind === 'orders') {
    const shift = user.role_code === 'CASHIER' ? await db.shift() : null;
    const rows = await db.orders(shift, id, f);
    if (id) {
      const order = rows.length ? await db.order(rows[0]) : null;
      const pending = order && (await db.pending(id));
      repos.orders = { findById: () => order };
      repos.returns = { getPendingQtyMap: () => pending };
      return {
        item: sales.getOrder(id, { canViewCost: ctx.permissions.includes('PRODUCT_COST_VIEW') }),
      };
    }
    const summary = user.role_code === 'CASHIER' && !shift ? null : await db.orderSummary(shift);
    repos.shifts = { findOpenByCashier: () => shift };
    repos.orders = { list: () => rows, getSummary: () => summary };
    return sales.listOrders(f, { actor: user });
  }
  if (kind === 'returns') {
    if (id) {
      const item = await db.returned(id);
      repos.returns = { findById: () => item };
      return { item: sales.getReturn(id) };
    }
    const rows = await db.returns(f);
    const summary = await db.returnSummary();
    repos.returns = { list: () => rows, getSummary: () => summary };
    return sales.listReturns(f);
  }
  if (kind === 'purchases') {
    const rows = await db.purchases(f);
    const summary = await db.purchaseSummary();
    repos.purchases = { list: () => rows, getSummary: () => summary };
    return warehouse.listPurchases(f);
  }
  if (kind === 'restock-suggestions') {
    Object.assign(repos, await db.restock());
    return warehouse.getRestockSuggestions({ actor: user });
  }
  if (kind === 'grns') {
    const rows = await db.grns(f);
    repos.supplierOps = { listGrns: () => rows };
    return warehouse.listGoodsReceipts(f);
  }
  if (kind === 'supplier-returns') {
    const rows = await db.supplierReturns(f);
    repos.supplierOps = { listSupplierReturns: () => rows };
    return warehouse.listSupplierReturns(f);
  }
  assertRule(kind === 'payables', 'Không tìm thấy chức năng.', 404);
  const rows = await db.payables(f),
    credits = await db.credits(f.supplierId);
  const creditTotal = await db.creditTotal(f.supplierId);
  repos.supplierOps = {
    listPayables: () => rows,
    listSupplierCredits: () => credits,
    sumSupplierCredits: () => creditTotal.amount,
  };
  return warehouse.listPayables(f);
}
module.exports = { retailRoute, readRetail };
