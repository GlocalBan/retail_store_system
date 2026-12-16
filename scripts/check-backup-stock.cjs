'use strict';

// Read an exported JSON file locally. Never open an application database or print row data.
const fs = require('node:fs');
const { quantity, validateMovements } = require('../src/server/bll/backupStock');
const { formatVnDate, formatIsoTimestamp } = require('../src/server/dal/pgCodecs');

function check(ok) {
  if (!ok) throw new Error('Invalid stock snapshot');
}

function inspectStock(snapshot) {
  const { schemaVersion, data } = snapshot;
  const legacy = schemaVersion === 'retailflow-sqlite-v1';
  const postgres = !legacy && schemaVersion !== 'retailflow-sqlite-v2';
  if (postgres) require('../src/server/bll/pgBackupFormat').validate(snapshot);
  const day = formatVnDate(formatIsoTimestamp(snapshot.exportedAt));
  const { products, productBatches, branchInventory, stockMovements } = data;
  check(Array.isArray(products) && products.length > 0 && Array.isArray(productBatches));
  check(Array.isArray(branchInventory) || (legacy && branchInventory === undefined));
  check(Array.isArray(stockMovements) || (legacy && stockMovements === undefined));
  validateMovements(stockMovements ?? [], postgres);
  const pairs = new Map();
  const ids = new Set();
  function pair(branch, id) {
    if (branch === undefined && legacy) branch = 'CN01';
    check(typeof branch === 'string' && branch.length > 0 && ids.has(id));
    const key = JSON.stringify([branch, id]);
    if (!pairs.has(key)) pairs.set(key, { eligible: 0n, expired: 0n, history: [] });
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
      if (formatVnDate(date) <= day) {
        item.expired += qty;
        continue;
      }
    }
    item.eligible += qty;
  }
  for (const row of stockMovements ?? []) {
    const item = pair(row.branch_id, row.product_id);
    let time;
    try {
      time = Date.parse(formatIsoTimestamp(row.created_at));
    } catch {
      item.ambiguous = true;
    }
    item.history.push({ time, before: BigInt(row.stock_before), after: BigInt(row.stock_after) });
  }
  const result = {
    day,
    pairs: pairs.size,
    movements: stockMovements?.length ?? 0,
    historyAvailable: Boolean(stockMovements?.length),
    pendingExpiryPairs: 0,
    balanceMismatchPairs: 0,
    ambiguousPairs: 0,
    discontinuousPairs: 0,
    closingMismatchPairs: 0,
    missingHistoryPairs: 0,
  };
  for (const item of pairs.values()) {
    const { eligible, expired, history, stock = 0n } = item;
    if (expired) result.pendingExpiryPairs++;
    if (stock !== eligible && stock !== eligible + expired) result.balanceMismatchPairs++;
    if (!history.length) {
      if (stock || eligible || expired) result.missingHistoryPairs++;
      continue;
    }
    // Exports need not be chronological. Never break ties using IDs or array order.
    history.sort((a, b) => a.time - b.time);
    if (item.ambiguous || history.some((r, i) => i && r.time === history[i - 1].time)) {
      result.ambiguousPairs++;
      continue;
    }
    if (history.some((r, i) => i && r.before !== history[i - 1].after)) result.discontinuousPairs++;
    if (history.at(-1).after !== stock) result.closingMismatchPairs++;
  }
  result.ambiguousShare = result.ambiguousPairs / result.pairs;
  result.review =
    !result.historyAvailable ||
    Object.entries(result).some(([k, v]) => k.endsWith('Pairs') && v > 0);
  return result;
}

if (require.main === module) {
  try {
    check(process.argv.length === 3);
    const file = process.argv[2];
    const stat = fs.statSync(file);
    check(stat.isFile() && stat.size <= 10 * 1024 * 1024);
    const result = inspectStock(JSON.parse(fs.readFileSync(file, 'utf8')));
    console.log(JSON.stringify(result));
    process.exitCode = result.review ? 2 : 0;
  } catch {
    console.error(
      'Không thể đối chiếu. Kiểm tra tệp JSON, giới hạn 10 MiB, định dạng và số liệu thẻ kho.',
    );
    process.exitCode = 1;
  }
}

module.exports = { inspectStock };
