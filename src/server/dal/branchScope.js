'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { tableColumns } = require('./dbAdapter.js');

const DEFAULT_BRANCH = 'CN01';
const DEFAULT_REGISTER = 'POS-01';
const branchContext = new AsyncLocalStorage();

const BRANCH_TABLES = new Set([
  'product_batches', 'stock_movements', 'cashier_shifts', 'orders', 'returns', 'purchases', 'purchase_receipts',
  'stock_audits', 'supplier_payables', 'batch_writeoffs', 'supplier_returns', 'supplier_credits',
  'pos_exception_logs', 'supervisor_overrides',
]);
const REGISTER_TABLES = new Set(['cashier_shifts', 'orders']);
const CHILD_TABLES = {
  order_items: ['orders', 'order_id'],
  order_item_batches: ['orders', 'order_id'],
  order_payments: ['orders', 'order_id'],
  voucher_redemptions: ['orders', 'order_id'],
  return_items: ['returns', 'return_id'],
  purchase_items: ['purchases', 'purchase_id'],
  purchase_negotiations: ['purchases', 'purchase_id'],
  purchase_receipt_items: ['purchase_receipts', 'receipt_id'],
  stock_audit_items: ['stock_audits', 'audit_id'],
  stock_audit_rounds: ['stock_audits', 'audit_id'],
  batch_writeoff_items: ['batch_writeoffs', 'writeoff_id'],
  supplier_payments: ['supplier_payables', 'payable_id'],
  supplier_return_items: ['supplier_returns', 'return_id'],
  shift_cash_movements: ['cashier_shifts', 'shift_id'],
  shift_offline_adjustments: ['cashier_shifts', 'shift_id'],
};

// Parent rows have an explicit owner. Detail rows inherit the owner's branch from their parent.
function belongsToBranch(table, alias) {
  const parent = CHILD_TABLES[table];
  if (!parent) return `${alias}.branch_id = rf_branch()`;
  const [parentTable, key] = parent;
  return `EXISTS (SELECT 1 FROM main.${parentTable} parent WHERE parent.id = ${alias}.${key} AND parent.branch_id = rf_branch())`;
}

function currentBranch() {
  return branchContext.getStore()?.branchId ?? DEFAULT_BRANCH;
}

function currentRegister() {
  return branchContext.getStore()?.registerId ?? DEFAULT_REGISTER;
}

function withBranchScope(scope, operation) {
  return branchContext.run(scope, operation);
}

function installWriteGuards(db) {
  db.function('rf_branch', () => branchContext.getStore()?.branchId ?? null);
  db.function('rf_register', () => branchContext.getStore()?.registerId ?? null);
  for (const table of [...BRANCH_TABLES, ...Object.keys(CHILD_TABLES)]) {
    for (const [operation, aliases] of [['INSERT', ['NEW']], ['UPDATE', ['OLD', 'NEW']], ['DELETE', ['OLD']]]) {
      const conditions = aliases.map((alias) => `COALESCE((${belongsToBranch(table, alias)}), 0) = 0`);
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS rf_branch_${table}_${operation.toLowerCase()}
        BEFORE ${operation} ON main.${table} WHEN rf_branch() IS NOT NULL AND (${conditions.join(' OR ')})
        BEGIN SELECT RAISE(ABORT, 'RetailFlow branch ownership mismatch'); END;`);
    }
  }
}

// The application supplies static SQL and binds user values as parameters. Strip literals and comments
// before finding table sources, then bind matching names to scoped CTEs without changing query joins.
function scopedStatement(sql, productProjection) {
  let query = sql.replace(/^(\s*INSERT(?:\s+OR\s+\w+)?\s+INTO\s+)(\w+)(\s*\()([^)]*)(\)\s*VALUES\s*\()/i,
    (statement, prefix, table, open, columns, values) => {
      if (!BRANCH_TABLES.has(table)) return statement;
      const registerColumn = REGISTER_TABLES.has(table) ? 'register_id, ' : '';
      const registerValue = REGISTER_TABLES.has(table) ? 'rf_register(), ' : '';
      return `${prefix}main.${table}${open}branch_id, ${registerColumn}${columns}${values}rf_branch(), ${registerValue}`;
    });
  const sources = query.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  const ctes = new Map();
  for (const match of sources.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z_0-9]*)(?![a-z_0-9.]|\s*\.)/gi)) {
    const table = match[1].toLowerCase();
    if (BRANCH_TABLES.has(table) || Object.hasOwn(CHILD_TABLES, table)) {
      ctes.set(table, `SELECT row.* FROM main.${table} row WHERE ${belongsToBranch(table, 'row')}`);
    } else if (table === 'products' && currentBranch() !== DEFAULT_BRANCH) {
      ctes.set(table, productProjection);
    }
  }
  if (sources.trimStart().toUpperCase().startsWith('DELETE FROM')) {
    query = query.replace(/^(\s*DELETE\s+FROM\s+)([a-z_][a-z_0-9]*)/i, '$1main.$2');
  } else if (sources.trimStart().toUpperCase().startsWith('UPDATE ')) {
    query = query.replace(/^(\s*UPDATE\s+)([a-z_][a-z_0-9]*)/i, '$1main.$2');
  }
  if (!ctes.size) return query;
  const bindings = [...ctes].map(([name, select]) => `${name} AS (${select})`).join(', ');
  return `WITH ${bindings}${/^\s*WITH\b/i.test(query) ? ', ' + query.replace(/^\s*WITH\s+/i, '') : ' ' + query}`;
}

function branchDatabase(db) {
  installWriteGuards(db);
  const inventoryColumns = new Set(['stock_qty', 'cost_price', 'damaged_stock_qty']);
  const products = tableColumns(db, 'products').map((name) => inventoryColumns.has(name)
    ? `COALESCE(balance.${name}, 0) AS ${name}` : `p.${name}`).join(', ');
  const projection = `SELECT ${products} FROM main.products p LEFT JOIN main.branch_inventory balance
    ON balance.product_id = p.id AND balance.branch_id = rf_branch()`;
  return {
    get isTransaction() {
      return db.isTransaction;
    },
    prepare(sql) {
      return db.prepare(branchContext.getStore() ? scopedStatement(sql, projection) : sql);
    },
    prepareGlobal(sql) {
      return db.prepare(sql);
    },
    exec(sql) {
      return db.exec(sql);
    },
  };
}

function globalStatement(db, sql) {
  return db.prepareGlobal ? db.prepareGlobal(sql) : db.prepare(sql);
}

module.exports = { DEFAULT_BRANCH, DEFAULT_REGISTER, BRANCH_TABLES, REGISTER_TABLES,
  currentBranch, currentRegister, withBranchScope, branchDatabase, globalStatement };
