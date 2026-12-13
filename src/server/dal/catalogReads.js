'use strict';

const { literalSearch } = require('./catalogSearch');
const { vnSqlDate } = require('./dbAdapter');
const { assertRule } = require('../bll/errors');
const { formatIsoTimestamp, toSafeInt, toDecimalString } = require('./pgCodecs');

const integerFields = new Set(
  (
    'sale_price stock_qty min_stock expiry_warn_days units_per_case damaged_stock_qty ' +
    'payment_terms_days product_count purchase_count initial_qty qty_remaining conversion_factor discount_value near_expiry_days ' +
    'stock_before stock_after delta total_amount'
  ).split(' '),
);

function amount(value) {
  const text = toDecimalString(value);
  const [whole, fraction] = text.split('.');
  return !fraction || /^0+$/.test(fraction) ? toSafeInt(whole) : text;
}

function decode(row) {
  for (const [key, value] of Object.entries(row)) {
    if (value == null) continue;
    if (integerFields.has(key)) row[key] = toSafeInt(value);
    else if (['unit_cost', 'cost_price'].includes(key)) row[key] = amount(value);
    else if (key.endsWith('_at')) row[key] = formatIsoTimestamp(value);
  }
  return row;
}

function bind(engine, args, value) {
  args.push(value);
  return engine === 'postgres' ? '$' + args.length : '?';
}

class CatalogReads {
  constructor(adapter, branch) {
    this.adapter = adapter;
    this.branch = branch;
  }

  async directory(kind, filters, { tx = this.adapter } = {}) {
    const specs = {
      categories: ['code', 'category_code', ['code', 'name', 'description']],
      units: ['code', 'unit_code', ['code', 'name']],
      suppliers: ['id', 'supplier_id', ['id', 'name', 'phone', 'category_group', 'areas']],
    };
    const [key, fk, fields] = specs[kind];
    const args = [],
      where = [];
    const param = (v) => bind(tx.engine, args, v);
    const purchaseCount =
      kind === 'suppliers'
        ? ', (SELECT COUNT(*) FROM purchases s WHERE s.supplier_id=d.id AND s.branch_id=' +
          param(this.branch) +
          ') AS purchase_count'
        : '';
    if (filters.search?.trim())
      where.push(
        literalSearch(
          fields.map((f) => 'd.' + f),
          filters.search,
          args,
          tx.engine,
        ),
      );
    if (filters.status) where.push('d.status=' + param(filters.status));
    if (filters.id) where.push('d.' + key + '=' + param(filters.id));
    const rows = await tx.queryMany(
      `SELECT d.*, (SELECT count(*) FROM products p WHERE p.${fk}=d.${key}) AS product_count
      ${purchaseCount} FROM ${kind} d ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY d.${key}`,
      args,
    );
    return rows.map(decode);
  }

  async products(filters, today, { tx = this.adapter } = {}) {
    const args = [],
      where = [];
    const param = (v) => bind(tx.engine, args, v);
    const refDate = param(today);
    // SQLite's product GET reconciles expired batches before reading. Compute the same
    // salable balance in this projection without posting a stock movement on a PG read.
    const projected = `WITH lot AS (SELECT product_id,
        SUM(CASE WHEN status NOT IN ('HetHan','DaHuy','DaHet') AND (NULLIF(CAST(expiry_date AS text),'') IS NULL OR expiry_date > ${refDate}) THEN qty_remaining ELSE 0 END) AS salable,
        MAX(CASE WHEN status NOT IN ('DaHuy','DaHet') AND NULLIF(CAST(expiry_date AS text),'') IS NOT NULL AND expiry_date <= ${param(today)} THEN 1 ELSE 0 END) AS expired,
        MIN(CASE WHEN status NOT IN ('HetHan','DaHuy','DaHet') AND qty_remaining>0 AND expiry_date > ${param(today)} THEN expiry_date END) AS earliest
        FROM product_batches WHERE branch_id=${param(this.branch)} GROUP BY product_id)
      SELECT p.*, c.name AS category_name, u.name AS unit_name, s.name AS supplier_name,
        CASE WHEN l.expired=1 THEN l.salable WHEN b.branch_id IS NOT NULL AND b.branch_id <> 'CN01' THEN b.stock_qty ELSE p.stock_qty END AS available_qty,
        CASE WHEN b.branch_id IS NOT NULL THEN b.cost_price ELSE p.cost_price END AS available_cost,
        CASE WHEN b.branch_id IS NOT NULL THEN b.damaged_stock_qty ELSE p.damaged_stock_qty END AS available_damaged,
        CAST(l.earliest AS text) AS earliest_expiry_date, b.branch_id AS balance_branch, l.expired AS has_expired
      FROM products p JOIN categories c ON c.code=p.category_code JOIN units u ON u.code=p.unit_code
      JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN lot l ON l.product_id=p.id
      LEFT JOIN branch_inventory b ON b.product_id=p.id AND b.branch_id=${param(this.branch)}`;
    if (filters.search?.trim())
      where.push(
        literalSearch(
          ['p.sku', 'p.id', 'p.name', 'p.barcode', 'p.brand'],
          filters.search,
          args,
          tx.engine,
        ),
      );
    for (const [f, col] of [
      ['id', 'id'],
      ['categoryCode', 'category_code'],
      ['supplierId', 'supplier_id'],
      ['status', 'status'],
    ]) {
      if (filters[f]) where.push('p.' + col + '=' + param(filters[f]));
    }
    for (const [f, op] of [
      ['minPrice', '>='],
      ['maxPrice', '<='],
    ]) {
      if (filters[f] && Number.isFinite(Number(filters[f])))
        where.push('p.sale_price' + op + param(Number(filters[f])));
    }
    const rows = await tx.queryMany(
      projected + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY p.id',
      args,
    );
    const units = await tx.queryMany('SELECT * FROM product_units ORDER BY product_id, unit_code');
    const packs = new Map();
    for (const unit of units) {
      if (!packs.has(unit.product_id)) packs.set(unit.product_id, []);
      packs
        .get(unit.product_id)
        .push({
          unitCode: unit.unit_code,
          unitName: unit.unit_name,
          conversionFactor: toSafeInt(unit.conversion_factor),
          barcode: unit.barcode,
          salePrice: unit.sale_price == null ? null : toSafeInt(unit.sale_price),
          isBase: !!unit.is_base,
          active: !!unit.active,
        });
    }
    return rows
      .map((row) => {
        row.product_units_json = JSON.stringify(packs.get(row.id) ?? []);
        if (this.branch !== 'CN01') {
          row.stock_qty =
            row.balance_branch || Number(row.has_expired) === 1 ? row.available_qty : 0;
          row.cost_price = row.balance_branch ? row.available_cost : 0;
          row.damaged_stock_qty = row.balance_branch ? row.available_damaged : 0;
        } else {
          row.stock_qty = row.available_qty;
        }
        return decode(row);
      })
      .filter((row) => {
        if (filters.stockLevel === 'low') return row.stock_qty <= row.min_stock;
        if (filters.stockLevel === 'out') return row.stock_qty === 0;
        if (filters.stockLevel === 'ok') return row.stock_qty > row.min_stock;
        return true;
      });
  }

  async movements(filters, { tx = this.adapter } = {}) {
    const args = [],
      param = (v) => bind(tx.engine, args, v);
    const where = ['m.branch_id=' + param(this.branch)];
    const day =
      tx.engine === 'postgres'
        ? "(m.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date"
        : vnSqlDate('m.created_at');
    if (filters.fromDate && filters.toDate)
      assertRule(
        filters.fromDate <= filters.toDate,
        'Khoảng ngày không hợp lệ.',
        400,
        'INVALID_DATE_RANGE',
      );
    if (filters.fromDate) where.push(day + '>=' + param(filters.fromDate));
    if (filters.toDate) where.push(day + '<=' + param(filters.toDate));
    if (filters.productId) where.push('m.product_id=' + param(filters.productId));
    if (filters.docType) where.push('m.doc_type=' + param(filters.docType));
    if (filters.search?.trim())
      where.push(
        literalSearch(
          ['p.sku', 'p.name', 'm.doc_id', 'm.note', 'm.actor_name'],
          filters.search,
          args,
          tx.engine,
        ),
      );
    const from =
      ' FROM stock_movements m JOIN products p ON p.id=m.product_id JOIN units u ON u.code=p.unit_code WHERE ' +
      where.join(' AND ');
    const total = toSafeInt((await tx.queryOne('SELECT count(*) AS n' + from, args)).n);
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters.limit) || 15));
    const rows = await tx.queryMany(
      'SELECT m.*,p.sku,p.name AS product_name,p.image_url,u.name AS unit_name' +
        from +
        ' ORDER BY m.created_at DESC,m.id DESC LIMIT ' +
        param(limit) +
        ' OFFSET ' +
        param(filters.offset ?? (page - 1) * limit),
      args,
    );
    const types = await tx.queryMany(
      'SELECT DISTINCT doc_type FROM stock_movements WHERE branch_id=' +
        (tx.engine === 'postgres' ? '$1' : '?') +
        ' ORDER BY doc_type',
      [this.branch],
    );
    return {
      items: rows.map(decode),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      docTypes: types.map((r) => r.doc_type),
    };
  }

  async batches(filters, { tx = this.adapter } = {}) {
    const args = [],
      param = (v) => bind(tx.engine, args, v);
    const where = ['b.branch_id=' + param(this.branch)];
    for (const [f, col] of [
      ['productId', 'b.product_id'],
      ['categoryCode', 'p.category_code'],
      ['status', 'b.status'],
    ]) {
      if (filters[f]) where.push(col + '=' + param(filters[f]));
    }
    if (filters.includeEmpty !== 'true') where.push('b.qty_remaining>0');
    if (filters.search?.trim())
      where.push(
        literalSearch(['b.batch_code', 'p.sku', 'p.name'], filters.search, args, tx.engine),
      );
    const rows = await tx.queryMany(
      `SELECT b.*, CAST(b.expiry_date AS text) AS expiry_text, CAST(b.mfg_date AS text) AS mfg_text,
      p.sku, p.name AS product_name, p.image_url, p.thumb_url, p.category_code, c.name AS category_name,
      u.name AS unit_name, p.sale_price FROM product_batches b JOIN products p ON p.id=b.product_id
      JOIN categories c ON c.code=p.category_code JOIN units u ON u.code=p.unit_code
      WHERE ${where.join(' AND ')} ORDER BY CASE WHEN NULLIF(CAST(b.expiry_date AS text),'') IS NULL THEN 1 ELSE 0 END,
      b.expiry_date, b.created_at, b.id`,
      args,
    );
    return rows.map((row) =>
      decode({ ...row, expiry_date: row.expiry_text, mfg_date: row.mfg_text }),
    );
  }
}

module.exports = { CatalogReads, decode, amount };
