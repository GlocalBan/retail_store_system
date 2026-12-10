'use strict';

const { CatalogReads, decode } = require('../dal/catalogReads');
const { toSafeInt, formatVnDate } = require('../dal/pgCodecs');
const { NotFoundException } = require('./errors');
const {
  CatalogService,
  DOC_TYPE_LABELS,
  toCategoryDto,
  toSupplierDto,
  toProductDto,
  toUnitDto,
  toMovementDto,
  addBadgeBatches,
  addBadgePromos,
  validateProductFilters,
} = require('./catalogService');
const { WarehouseService } = require('./warehouseService');

function exactValue(quantity, cost) {
  const [whole, fraction = ''] = String(cost).split('.');
  return BigInt(whole + fraction.padEnd(4, '0')) * BigInt(quantity);
}
function jsonValue(scaled) {
  if (scaled % 10000n === 0n) return toSafeInt(scaled / 10000n);
  return (scaled / 10000n).toString() + '.' + (scaled % 10000n).toString().padStart(4, '0');
}

class CatalogReadService {
  constructor(adapter, branchId) {
    this.reads = new CatalogReads(adapter, branchId);
    this.catalog = new CatalogService();
    this.warehouse = new WarehouseService();
  }

  async read(kind, filters, auth, tx) {
    const options = { tx };
    if (['categories', 'units', 'suppliers', 'supplierHistory'].includes(kind)) {
      const history = kind === 'supplierHistory';
      const rows = await this.reads.directory(history ? 'suppliers' : kind, filters, options);
      if (history) {
        if (!rows.length) throw new NotFoundException();
        const purchases = await tx.queryMany(
          `SELECT p.id,p.total_amount,p.status,p.note,p.created_at,p.confirmed_at,
          u.full_name AS created_by_name FROM purchases p LEFT JOIN users u ON u.id=p.created_by
          WHERE p.supplier_id=$1 ORDER BY p.created_at DESC`,
          [filters.id],
        );
        return { supplier: toSupplierDto(rows[0]), purchases: purchases.map(decode) };
      }
      const dto = { categories: toCategoryDto, units: toUnitDto, suppliers: toSupplierDto }[kind];
      return { items: rows.map(dto) };
    }

    const locked = new Set();
    if (auth.user.role_code === 'WAREHOUSE') {
      const locks =
        await tx.queryMany(`SELECT DISTINCT i.product_id FROM stock_audit_items i JOIN stock_audits a ON a.id=i.audit_id
        WHERE a.status IN ('DangDem','ChoDemLai') OR (a.status='ChoDuyet' AND a.is_blind IS DISTINCT FROM false)`);
      for (const row of locks) locked.add(row.product_id);
    }
    if (kind === 'movements') {
      const result = await this.reads.movements(filters, options);
      const items = result.items.map((row) => {
        const dto = toMovementDto(row);
        return locked.has(dto.productId)
          ? { ...dto, stockBefore: null, delta: null, stockAfter: null, isBlindAuditLocked: true }
          : dto;
      });
      return { ...result, items, docTypeLabels: DOC_TYPE_LABELS };
    }
    const today = formatVnDate(new Date());
    const setting = await tx.queryOne(
      "SELECT gia_tri FROM tham_so WHERE ma_tham_so='SoNgayCanhBaoCanDate'",
    );
    const warn = Number(setting?.gia_tri) >= 1 ? Math.round(Number(setting.gia_tri)) : 14;
    if (kind === 'batches' || kind === 'nearExpiry') {
      const rows = await this.reads.batches(filters, options);
      if (kind === 'batches') {
        const result = this.warehouse.batchListResult(rows, locked, warn, today);
        for (const [index, item] of result.items.entries()) {
          item.unitCost = rows[index].unit_cost;
          if (!item.isBlindAuditLocked)
            item.atRiskCostValue = jsonValue(exactValue(item.qtyRemaining, item.unitCost));
        }
        return result;
      }
      const max = filters.days
        ? Math.max(0, Math.min(365, Math.round(Number(filters.days) || warn)))
        : warn;
      const cutoff = new Date(today + 'T00:00:00Z');
      cutoff.setUTCDate(cutoff.getUTCDate() + (max || 14));
      const end = cutoff.toISOString().slice(0, 10);
      const near = rows
        .filter(
          (r) =>
            r.expiry_date &&
            r.expiry_date <= end &&
            !['DaHuy', 'DaHet'].includes(r.status) &&
            (filters.includeExpired !== 'false' || r.expiry_date > today),
        )
        .sort(
          (a, b) =>
            a.expiry_date.localeCompare(b.expiry_date) || a.product_id.localeCompare(b.product_id),
        );
      const result = this.warehouse.nearExpiryResult(near, locked, max, today);
      let expired = 0n,
        upcoming = 0n;
      for (const [index, item] of result.items.entries()) {
        item.unitCost = near[index].unit_cost;
        if (item.isBlindAuditLocked) continue;
        const value = exactValue(item.qtyRemaining, item.unitCost);
        item.atRiskCostValue = jsonValue(value);
        if (item.isExpired) expired += value;
        else upcoming += value;
      }
      result.summary.expiredCostValue = jsonValue(expired);
      result.summary.nearExpiryCostValue = jsonValue(upcoming);
      result.summary.atRiskCostValue = jsonValue(expired + upcoming);
      return result;
    }
    validateProductFilters(filters);
    const canViewCost = auth.permissions.includes('PRODUCT_COST_VIEW');
    const products = await this.reads.products(filters, today, options);
    if (kind === 'product') {
      const row = products[0];
      if (!row) throw new NotFoundException();
      const item = toProductDto(row, { canViewCost });
      if (canViewCost) item.inventoryValue = jsonValue(exactValue(row.stock_qty, row.cost_price));
      const blind = locked.has(row.id);
      if (blind)
        Object.assign(
          item,
          { stockQty: null, damagedStockQty: null, isBlindAuditLocked: true },
          canViewCost ? { inventoryValue: null } : {},
        );
      const result = { item };
      if (auth.permissions.includes('INVENTORY_VIEW')) {
        const rows = blind
          ? []
          : await tx.queryMany(
              `SELECT m.*, p.sku,p.name AS product_name,p.image_url,u.name AS unit_name
          FROM stock_movements m JOIN products p ON p.id=m.product_id JOIN units u ON u.code=p.unit_code
          WHERE m.product_id=$1 ORDER BY m.created_at DESC,m.id DESC LIMIT 20`,
              [row.id],
            );
        result.recentMovements = rows.map((r) => toMovementDto(decode(r)));
      }
      return result;
    }

    const summaryRows = Object.values(filters).some(Boolean)
      ? await this.reads.products({}, today, options)
      : products;
    const summary = {
      total: summaryRows.length,
      active_count: 0,
      inactive_count: 0,
      low_stock_count: 0,
      out_of_stock_count: 0,
      total_stock_qty: 0,
    };
    let value = 0n;
    for (const row of summaryRows) {
      const active = row.status === 'DangKinhDoanh';
      summary.active_count += Number(active);
      summary.inactive_count += Number(row.status === 'NgungKinhDoanh');
      summary.low_stock_count += Number(active && row.stock_qty <= row.min_stock);
      summary.out_of_stock_count += Number(active && row.stock_qty === 0);
      summary.total_stock_qty = toSafeInt(summary.total_stock_qty + row.stock_qty);
      value += exactValue(row.stock_qty, row.cost_price);
    }
    const batchMap = new Map(),
      activePromos = [];
    // Optional badges have their own rollback boundary. A failed enrichment must
    // neither abort the scoped read nor hide a failure in core stock or pricing.
    const badgeRows = await tx
      .transaction(
        (inner) =>
          inner.queryMany(`SELECT product_id, CAST(expiry_date AS text) AS expiry_date,
      qty_remaining,status FROM product_batches WHERE qty_remaining>0 AND status NOT IN ('DaHuy','DaHet')`),
        { savepoint: true },
      )
      .catch((err) => {
        if (err.code === '42P01') return [];
        throw err;
      });
    addBadgeBatches(batchMap, badgeRows.map(decode), today);
    const promo = await tx
      .transaction(
        async (inner) => {
          const rows = await inner.queryMany(
            `SELECT id,code,name,discount_type,discount_value,scope,category_code,near_expiry_days
        FROM promotions WHERE status='DangDienRa' AND start_date <= $1 AND end_date >= $1 AND used_count < usage_limit`,
            [today],
          );
          return [
            rows.map(decode),
            await inner.queryMany('SELECT promotion_id,product_id FROM promotion_products'),
          ];
        },
        { savepoint: true },
      )
      .catch((err) => {
        if (err.code === '42P01') return [[], []];
        throw err;
      });
    addBadgePromos(activePromos, ...promo);
    const visible = products.filter((r) => !filters.stockLevel || !locked.has(r.id));
    const result = this.catalog.productListResult(
      visible,
      summary,
      canViewCost,
      locked,
      { batchMap, activePromos, defaultNearDays: warn },
      today,
    );
    if (canViewCost) {
      if (!locked.size) result.summary.totalInventoryValue = jsonValue(value);
      for (const item of result.items)
        if (!locked.has(item.id))
          item.inventoryValue = jsonValue(exactValue(item.stockQty, item.costPrice));
    }
    return result;
  }
}

module.exports = { CatalogReadService };
