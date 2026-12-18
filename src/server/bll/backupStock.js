'use strict';

const { assertRule } = require('./errors');
const { formatVnDate } = require('../dal/pgCodecs');

function quantity(value, postgres) {
  if (Number.isSafeInteger(value)) return BigInt(value);
  // The PG exporter uses canonical decimal strings only for int8 outside JS's exact range.
  if (postgres && typeof value === 'string' && value.length <= 20 && /^-?[1-9]\d*$/.test(value)) {
    const n = BigInt(value);
    if (BigInt.asIntN(64, n) === n && !Number.isSafeInteger(Number(n))) return n;
  }
  assertRule(false, 'Số lượng trong bản sao lưu không hợp lệ.', 400, 'INVALID_BACKUP_ROW');
}

function validateMovements(rows, postgres) {
  for (const row of rows) {
    const before = quantity(row.stock_before, postgres);
    const delta = quantity(row.delta, postgres);
    const after = quantity(row.stock_after, postgres);
    assertRule(
      before >= 0n && after >= 0n && before + delta === after,
      'Số dư thẻ kho không hợp lệ hoặc không khớp với biến động.',
      400,
      'INVALID_BACKUP_INVARIANT',
    );
  }
}

function stockPairs({ products, branchInventory, productBatches }, day, postgres, legacy = false) {
  function check(ok) {
    assertRule(ok, 'Dữ liệu tồn kho trong bản sao lưu không hợp lệ.', 400, 'INVALID_BACKUP_ROW');
  }
  const pairs = new Map();
  const ids = new Set();
  function pair(branch, id) {
    if (branch === undefined && legacy) branch = 'CN01';
    check(typeof branch === 'string' && branch.length > 0 && ids.has(id));
    const key = JSON.stringify([branch, id]);
    if (!pairs.has(key)) pairs.set(key, { eligible: 0n, expired: 0n });
    return pairs.get(key);
  }
  function balance(item, value) {
    check(item.stock === undefined);
    item.stock = quantity(value, postgres);
    check(item.stock >= 0n);
  }
  for (const p of products) {
    check(typeof p.id === 'string' && p.id.length > 0);
    ids.add(p.id);
    balance(pair('CN01', p.id), p.stock_qty);
  }
  for (const row of branchInventory ?? [])
    balance(pair(row.branch_id, row.product_id), row.stock_qty);
  for (const lot of productBatches) {
    const item = pair(lot.branch_id, lot.product_id);
    const qty = quantity(lot.qty_remaining, postgres);
    check(qty >= 0n);
    if (['HetHan', 'DaHuy', 'DaHet'].includes(lot.status)) continue;
    check(['ConHan', 'CanDate'].includes(lot.status));
    const date = lot.expiry_date;
    if (date !== null && date !== '') {
      check(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date));
      let expiry;
      try {
        expiry = formatVnDate(date);
      } catch {
        check(false);
      }
      if (expiry <= day) {
        item.expired += qty;
        continue;
      }
    }
    item.eligible += qty;
  }
  return { pairs, pair };
}

// A read-only export can precede the day's expiry sweep.
function balanceMatches({ stock = 0n, eligible, expired }) {
  return stock === eligible || stock === eligible + expired;
}

module.exports = { quantity, validateMovements, stockPairs, balanceMatches };
