'use strict';

const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');
const {
  validateStructure,
  parseExactInt64,
  inspectStockMovementRow,
} = require('../src/server/bll/pgBackupFormat');
const {
  BACKUP_KEY_SET,
  SUPPORTED_BACKUP_VERSIONS,
  isLegacySqliteV1Backup,
  normalizeLegacyBackupBranchId,
  validateSqliteBackupColumns,
  validateSqliteBackupBranches,
  validatePostgresBackupBranches,
  validateSqliteBackupConstraints,
  validateSqliteBackupStructure,
} = require('../src/server/bll/systemService');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTimestampNs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  // Normalize SQLite UTC "YYYY-MM-DD HH:MM:SS(.fff)" as UTC ISO when no offset is present.
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? trimmed.replace(' ', 'T') + 'Z'
    : trimmed;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const fracMatch = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(iso);
  const subMsMicros = fracMatch ? Number(fracMatch[1].padEnd(6, '0').slice(3, 6)) : 0;
  return BigInt(ms) * 1000n + BigInt(subMsMicros);
}

function detectFormat(snapshot) {
  if (!isPlainObject(snapshot)) return 'unknown';
  if (
    Object.hasOwn(snapshot, 'digest') ||
    snapshot.formatVersion !== undefined ||
    snapshot.schemaVersion === 'retailflow-postgres-v1' ||
    snapshot.schemaVersion === 'v2.0.0' ||
    snapshot.schemaVersion === 'v2.1.0'
  ) {
    return 'postgres';
  }
  if (SUPPORTED_BACKUP_VERSIONS.has(snapshot.schemaVersion)) {
    return 'sqlite';
  }
  return 'unknown';
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkNonNegativeField(
  errors,
  table,
  row,
  index,
  field,
  fieldLabel,
  { required = false, disallowNull = true, reportedCells = null } = {},
) {
  const value = row[field];
  const markCell = () => {
    if (reportedCells) reportedCells.add(`${table}:${index + 1}:${field}`);
  };
  if (value === null) {
    if (required || disallowNull) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_REQUIRED_FIELD',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        branchId: row.branch_id != null ? String(row.branch_id) : undefined,
        productId: row.product_id != null ? String(row.product_id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có trường ${fieldLabel} (${field}) không được để NULL.`,
        details: { field },
      });
    }
    return null;
  }
  if (value === undefined) {
    if (required) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_REQUIRED_FIELD',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        branchId: row.branch_id != null ? String(row.branch_id) : undefined,
        productId: row.product_id != null ? String(row.product_id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} thiếu trường bắt buộc ${fieldLabel} (${field}).`,
        details: { field },
      });
    }
    return null;
  }
  let parsed;
  try {
    parsed = parseExactInt64(value);
  } catch {
    markCell();
    errors.push({
      category: 'INVALID_DATA',
      code: 'NON_INTEGER_VALUE',
      table,
      rowIndex: index + 1,
      id: row.id != null ? String(row.id) : undefined,
      branchId: row.branch_id != null ? String(row.branch_id) : undefined,
      productId: row.product_id != null ? String(row.product_id) : undefined,
      message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) không phải số nguyên 64-bit hợp lệ.`,
      details: { field },
    });
    return null;
  }
  if (parsed < 0n) {
    markCell();
    errors.push({
      category: 'INVALID_DATA',
      code: 'NEGATIVE_BALANCE',
      table,
      rowIndex: index + 1,
      id: row.id != null ? String(row.id) : undefined,
      branchId: row.branch_id != null ? String(row.branch_id) : undefined,
      productId: row.product_id != null ? String(row.product_id) : undefined,
      message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) âm: ${parsed}.`,
      details: { field, value: parsed.toString() },
    });
  }
  return parsed;
}

function checkNonNegativeDecimalField(
  errors,
  table,
  row,
  index,
  field,
  fieldLabel,
  { required = false, disallowNull = true, reportedCells = null } = {},
) {
  const value = row[field];
  const markCell = () => {
    if (reportedCells) reportedCells.add(`${table}:${index + 1}:${field}`);
  };
  if (value === null) {
    if (required || disallowNull) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_REQUIRED_FIELD',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có trường ${fieldLabel} (${field}) không được để NULL.`,
        details: { field },
      });
    }
    return;
  }
  if (value === undefined) {
    if (required) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_REQUIRED_FIELD',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} thiếu trường bắt buộc ${fieldLabel} (${field}).`,
        details: { field },
      });
    }
    return;
  }
  if (typeof value === 'bigint') {
    if (value < 0n) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'NEGATIVE_BALANCE',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) âm: ${value}.`,
        details: { field, value: value.toString() },
      });
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'NON_INTEGER_VALUE',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) không hợp lệ.`,
        details: { field },
      });
    } else if (value < 0) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'NEGATIVE_BALANCE',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) âm: ${value}.`,
        details: { field, value: String(value) },
      });
    }
    return;
  }
  if (typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value)) {
    if (value.startsWith('-') && !/^-0+(?:\.0+)?$/.test(value)) {
      markCell();
      errors.push({
        category: 'INVALID_DATA',
        code: 'NEGATIVE_BALANCE',
        table,
        rowIndex: index + 1,
        id: row.id != null ? String(row.id) : undefined,
        message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) âm: ${value}.`,
        details: { field, value },
      });
    }
    return;
  }
  markCell();
  errors.push({
    category: 'INVALID_DATA',
    code: 'NON_INTEGER_VALUE',
    table,
    rowIndex: index + 1,
    id: row.id != null ? String(row.id) : undefined,
    message: `Bảng "${table}" dòng #${index + 1} có ${fieldLabel} (${field}) không hợp lệ.`,
    details: { field },
  });
}

// Attempt to order same-timestamp rows into a single contiguous balance chain.
// Returns { ordered, unique, chained } without assuming arbitrary UUID tie-breaking.
function resolveTiedBucket(bucket, expectedStart) {
  if (bucket.length <= 1) {
    return { ordered: bucket, unique: true, chained: true };
  }
  // Keep search bounded for pathological buckets.
  if (bucket.length > 8) {
    return { ordered: bucket, unique: false, chained: false };
  }
  const solutions = [];
  const used = new Array(bucket.length).fill(false);
  const path = [];

  function dfs(prevAfter) {
    if (solutions.length >= 2) return;
    if (path.length === bucket.length) {
      solutions.push([...path]);
      return;
    }
    for (let i = 0; i < bucket.length; i++) {
      if (used[i]) continue;
      const item = bucket[i];
      if (prevAfter !== null && item.before !== prevAfter) continue;
      used[i] = true;
      path.push(item);
      dfs(item.after);
      path.pop();
      used[i] = false;
    }
  }

  dfs(expectedStart);
  if (solutions.length === 1) {
    return { ordered: solutions[0], unique: true, chained: true };
  }
  if (solutions.length > 1) {
    return { ordered: solutions[0], unique: false, chained: true };
  }
  // If expectedStart didn't link, also test whether the bucket chains internally.
  if (expectedStart !== null) {
    dfs(null);
    if (solutions.length >= 1) {
      return { ordered: solutions[0], unique: solutions.length === 1, chained: false };
    }
  }
  return { ordered: bucket, unique: false, chained: false };
}

function buildReport(format, errors, missingHistory, ambiguousOrdering, movementCount, pairCount) {
  const status =
    errors.length > 0
      ? 'INVALID'
      : missingHistory.length > 0 || ambiguousOrdering.length > 0
        ? 'INDETERMINATE'
        : 'VALID';
  return {
    ok: errors.length === 0,
    status,
    format,
    summary: {
      movementCount,
      productBranchPairsChecked: pairCount,
      errorCount: errors.length,
      missingHistoryCount: missingHistory.length,
      ambiguousOrderingCount: ambiguousOrdering.length,
    },
    errors,
    missingHistory,
    ambiguousOrdering,
  };
}

function reconcileBackupLedger(snapshot) {
  const errors = [];
  const missingHistory = [];
  const ambiguousOrdering = [];
  const format = detectFormat(snapshot);

  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.data)) {
    errors.push({
      category: 'INVALID_DATA',
      code: 'INVALID_BACKUP_SCHEMA',
      table: 'snapshot',
      message: 'Tệp sao lưu không đúng cấu trúc JSON hợp lệ hoặc thiếu mục "data".',
    });
    return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
  }

  if (format === 'unknown') {
    errors.push({
      category: 'INVALID_DATA',
      code: 'INVALID_BACKUP_VERSION',
      table: 'snapshot',
      message: 'Phiên bản hoặc định dạng tệp sao lưu không được nhận diện hoặc không được hỗ trợ.',
    });
    return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
  }

  if (format === 'postgres') {
    try {
      validateStructure(snapshot);
    } catch (err) {
      errors.push({
        category: 'INVALID_DATA',
        code: err?.code || 'INVALID_BACKUP_SCHEMA',
        table: 'snapshot',
        message: err?.message || 'Cấu trúc bản sao PostgreSQL không hợp lệ.',
      });
      return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
    }
  } else if (format === 'sqlite') {
    try {
      validateSqliteBackupStructure(snapshot);
    } catch (err) {
      errors.push({
        category: 'INVALID_DATA',
        code: err?.code || 'INVALID_BACKUP_SCHEMA',
        table: 'snapshot',
        message: err?.message || 'Cấu trúc bản sao SQLite không hợp lệ.',
      });
      return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
    }
    if (snapshot.counts !== undefined) {
      if (!isPlainObject(snapshot.counts)) {
        errors.push({
          category: 'INVALID_DATA',
          code: 'INVALID_BACKUP_SCHEMA',
          table: 'snapshot',
          message: 'Mục "counts" của bản sao SQLite phải là một đối tượng JSON hợp lệ.',
        });
        return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
      }
      for (const key of Object.keys(snapshot.data)) {
        if (!Object.hasOwn(snapshot.counts, key)) {
          errors.push({
            category: 'INVALID_DATA',
            code: 'INVALID_BACKUP_SCHEMA',
            table: key,
            message: `Mục "counts" thiếu khai báo số lượng dòng cho bảng "${key}".`,
          });
          return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
        }
        const actualLen = snapshot.data[key].length;
        if (snapshot.counts[key] !== actualLen) {
          errors.push({
            category: 'INVALID_DATA',
            code: 'INVALID_BACKUP_SCHEMA',
            table: key,
            message: `Số lượng dòng khai báo trong "counts.${key}" (${snapshot.counts[key]}) không khớp dữ liệu thực tế (${actualLen}).`,
          });
          return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
        }
      }
      for (const key of Object.keys(snapshot.counts)) {
        if (!BACKUP_KEY_SET.has(key)) {
          errors.push({
            category: 'INVALID_DATA',
            code: 'INVALID_BACKUP_TABLE',
            table: 'snapshot',
            message: `Mục "counts" chứa bảng không hợp lệ: "${key}".`,
          });
          return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
        }
        const actualLen = Array.isArray(snapshot.data[key]) ? snapshot.data[key].length : 0;
        if (snapshot.counts[key] !== actualLen) {
          errors.push({
            category: 'INVALID_DATA',
            code: 'INVALID_BACKUP_SCHEMA',
            table: key,
            message: `Số lượng dòng khai báo trong "counts.${key}" (${snapshot.counts[key]}) không khớp dữ liệu thực tế (${actualLen}).`,
          });
          return buildReport(format, errors, missingHistory, ambiguousOrdering, 0, 0);
        }
      }
    }
  }

  const data = snapshot.data;
  const isLegacySqliteV1 = format === 'sqlite' && isLegacySqliteV1Backup(snapshot);
  const currentBalances = new Map();
  const knownBranchIds = new Set(format === 'sqlite' ? ['CN01'] : []);
  const seenRawBranchIds = new Set();
  const knownProductIds = new Set();
  const productsStockById = new Map();
  const pairsWithErrors = new Set();
  const reportedCells = new Set();
  const reportedDuplicateRows = new Set();
  const pairKey = (branchId, productId) => JSON.stringify([branchId, productId]);

  if (data.branches !== undefined) {
    for (let i = 0; i < data.branches.length; i++) {
      const row = data.branches[i];
      if (!isNonEmptyString(row.id)) {
        reportedCells.add(`branches:${i + 1}:id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_REQUIRED_FIELD',
          table: 'branches',
          rowIndex: i + 1,
          message: `Bảng "branches" dòng #${i + 1} thiếu hoặc sai định dạng mã chi nhánh (id).`,
          details: { field: 'id' },
        });
      } else if (seenRawBranchIds.has(row.id)) {
        reportedDuplicateRows.add(`branches:${i + 1}`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'DUPLICATE_BRANCH_ID',
          table: 'branches',
          rowIndex: i + 1,
          id: row.id,
          message: `Bảng "branches" dòng #${i + 1} bị trùng mã chi nhánh "${row.id}".`,
        });
      } else {
        seenRawBranchIds.add(row.id);
        const normalizedBranchId =
          format === 'sqlite' ? normalizeLegacyBackupBranchId(row.id, { table: 'branches' }) : row.id;
        knownBranchIds.add(normalizedBranchId);
      }
    }
  }

  if (data.products !== undefined) {
    for (let i = 0; i < data.products.length; i++) {
      const row = data.products[i];
      const hasValidId = isNonEmptyString(row.id);
      if (!hasValidId) {
        reportedCells.add(`products:${i + 1}:id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_REQUIRED_FIELD',
          table: 'products',
          rowIndex: i + 1,
          message: `Bảng "products" dòng #${i + 1} thiếu hoặc sai định dạng mã sản phẩm (id).`,
          details: { field: 'id' },
        });
      } else if (knownProductIds.has(row.id)) {
        reportedDuplicateRows.add(`products:${i + 1}`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'DUPLICATE_PRODUCT_ID',
          table: 'products',
          rowIndex: i + 1,
          id: row.id,
          message: `Bảng "products" dòng #${i + 1} bị trùng mã sản phẩm "${row.id}".`,
        });
      } else {
        knownProductIds.add(row.id);
      }

      const qty = checkNonNegativeField(errors, 'products', row, i, 'stock_qty', 'tồn kho', {
        required: true,
        reportedCells,
      });
      checkNonNegativeField(errors, 'products', row, i, 'damaged_stock_qty', 'tồn hỏng', { reportedCells });
      checkNonNegativeField(errors, 'products', row, i, 'sale_price', 'giá bán', {
        required: format === 'sqlite',
        reportedCells,
      });
      checkNonNegativeField(errors, 'products', row, i, 'min_stock', 'tồn tối thiểu', { reportedCells });
      if (format === 'sqlite') {
        checkNonNegativeField(errors, 'products', row, i, 'cost_price', 'giá vốn', {
          required: true,
          reportedCells,
        });
      } else {
        checkNonNegativeDecimalField(errors, 'products', row, i, 'cost_price', 'giá vốn', { reportedCells });
      }
      if (hasValidId) {
        if (qty !== null && qty >= 0n) {
          productsStockById.set(row.id, qty);
          currentBalances.set(pairKey('CN01', row.id), {
            branchId: 'CN01',
            productId: row.id,
            stockQty: qty,
          });
        } else {
          pairsWithErrors.add(pairKey('CN01', row.id));
        }
      }
    }
  }

  if (data.branchInventory !== undefined) {
    const seenBranchInventoryKeys = new Set();
    for (let i = 0; i < data.branchInventory.length; i++) {
      const row = data.branchInventory[i];
      const hasValidBranch = isNonEmptyString(row.branch_id);
      const hasValidProduct = isNonEmptyString(row.product_id);
      if (!hasValidBranch) {
        reportedCells.add(`branch_inventory:${i + 1}:branch_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_REQUIRED_FIELD',
          table: 'branch_inventory',
          rowIndex: i + 1,
          productId: hasValidProduct ? row.product_id : undefined,
          message: `Bảng "branch_inventory" dòng #${i + 1} thiếu hoặc sai định dạng mã chi nhánh (branch_id).`,
          details: { field: 'branch_id' },
        });
      } else if (!knownBranchIds.has(row.branch_id)) {
        reportedCells.add(`branch_inventory:${i + 1}:branch_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'ORPHAN_BRANCH_REFERENCE',
          table: 'branch_inventory',
          rowIndex: i + 1,
          branchId: row.branch_id,
          productId: hasValidProduct ? row.product_id : undefined,
          message: `Bảng "branch_inventory" dòng #${i + 1} tham chiếu mã chi nhánh "${row.branch_id}" không tồn tại trong bảng "branches".`,
        });
      }
      if (!hasValidProduct) {
        reportedCells.add(`branch_inventory:${i + 1}:product_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_PRODUCT_ID',
          table: 'branch_inventory',
          rowIndex: i + 1,
          branchId: hasValidBranch ? row.branch_id : undefined,
          message: `Bảng "branch_inventory" dòng #${i + 1} thiếu hoặc sai định dạng mã sản phẩm (product_id).`,
          details: { field: 'product_id' },
        });
      } else if (!knownProductIds.has(row.product_id)) {
        errors.push({
          category: 'INVALID_DATA',
          code: 'ORPHAN_PRODUCT_REFERENCE',
          table: 'branch_inventory',
          rowIndex: i + 1,
          branchId: hasValidBranch ? row.branch_id : undefined,
          productId: row.product_id,
          message: `Bảng "branch_inventory" dòng #${i + 1} tham chiếu mã sản phẩm "${row.product_id}" không tồn tại trong bảng "products".`,
        });
      }

      const qty = checkNonNegativeField(errors, 'branch_inventory', row, i, 'stock_qty', 'tồn kho', {
        required: true,
        reportedCells,
      });
      checkNonNegativeField(errors, 'branch_inventory', row, i, 'damaged_stock_qty', 'tồn hỏng', { reportedCells });
      if (format === 'sqlite') {
        checkNonNegativeField(errors, 'branch_inventory', row, i, 'cost_price', 'giá vốn', { reportedCells });
      } else {
        checkNonNegativeDecimalField(errors, 'branch_inventory', row, i, 'cost_price', 'giá vốn', { reportedCells });
      }

      if (!hasValidBranch || !hasValidProduct) {
        continue;
      }

      const branchId = row.branch_id;
      const productId = row.product_id;
      const key = pairKey(branchId, productId);

      // Reject ANY duplicate (branch_id, product_id) across branch_inventory, including duplicate CN01 rows.
      const isDuplicateKey = seenBranchInventoryKeys.has(key);
      if (isDuplicateKey) {
        pairsWithErrors.add(key);
        reportedDuplicateRows.add(`branch_inventory:${i + 1}`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'DUPLICATE_BRANCH_INVENTORY',
          table: 'branch_inventory',
          rowIndex: i + 1,
          branchId,
          productId,
          message: `Bảng "branch_inventory" dòng #${i + 1} bị trùng cặp chi nhánh "${branchId}" / sản phẩm "${productId}".`,
        });
      } else {
        seenBranchInventoryKeys.add(key);
      }

      if (!knownProductIds.has(productId)) {
        continue;
      }

      // CN01 authoritative balance is products.stock_qty; never let branch_inventory overwrite or mask it.
      if (branchId === 'CN01') {
        if (productsStockById.has(productId) && qty !== null && qty >= 0n) {
          const productQty = productsStockById.get(productId);
          if (qty !== productQty) {
            pairsWithErrors.add(key);
            errors.push({
              category: 'INVALID_DATA',
              code: 'CN01_BALANCE_MISMATCH',
              table: 'branch_inventory',
              rowIndex: i + 1,
              branchId: 'CN01',
              productId,
              message: `Dòng "branch_inventory" cho CN01 của sản phẩm "${productId}" có tồn kho (${qty}) không khớp products.stock_qty (${productQty}).`,
              details: {
                branchInventoryStockQty: qty.toString(),
                productStockQty: productQty.toString(),
              },
            });
          }
        }
        continue;
      }

      if (isDuplicateKey || qty === null || qty < 0n) {
        pairsWithErrors.add(key);
        continue;
      }
      currentBalances.set(key, { branchId, productId, stockQty: qty });
    }
  }

  if (data.productBatches !== undefined) {
    const seenBatchIds = new Set();
    for (let i = 0; i < data.productBatches.length; i++) {
      const row = data.productBatches[i];
      if (Object.hasOwn(row, 'id')) {
        if (!isNonEmptyString(row.id)) {
          reportedCells.add(`product_batches:${i + 1}:id`);
          errors.push({
            category: 'INVALID_DATA',
            code: 'MISSING_REQUIRED_FIELD',
            table: 'product_batches',
            rowIndex: i + 1,
            message: `Bảng "product_batches" dòng #${i + 1} thiếu hoặc sai định dạng mã lô (id).`,
            details: { field: 'id' },
          });
        } else if (seenBatchIds.has(row.id)) {
          reportedDuplicateRows.add(`product_batches:${i + 1}`);
          errors.push({
            category: 'INVALID_DATA',
            code: 'DUPLICATE_BATCH_ID',
            table: 'product_batches',
            rowIndex: i + 1,
            id: row.id,
            message: `Bảng "product_batches" dòng #${i + 1} bị trùng mã lô "${row.id}".`,
          });
        } else {
          seenBatchIds.add(row.id);
        }
      }

      const hasBatchBranchProp = Object.hasOwn(row, 'branch_id');
      let batchBranchId = 'CN01';
      let hasValidBatchBranch = true;
      if (hasBatchBranchProp) {
        if (!isNonEmptyString(row.branch_id)) {
          hasValidBatchBranch = false;
          reportedCells.add(`product_batches:${i + 1}:branch_id`);
          errors.push({
            category: 'INVALID_DATA',
            code: 'INVALID_BRANCH_ID',
            table: 'product_batches',
            rowIndex: i + 1,
            id: isNonEmptyString(row.id) ? row.id : undefined,
            productId: isNonEmptyString(row.product_id) ? row.product_id : undefined,
            message: `Bảng "product_batches" dòng #${i + 1} có mã chi nhánh (branch_id) không hợp lệ.`,
            details: { field: 'branch_id' },
          });
        } else {
          batchBranchId = row.branch_id;
        }
      } else if (!isLegacySqliteV1) {
        hasValidBatchBranch = false;
        reportedCells.add(`product_batches:${i + 1}:branch_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'INVALID_BRANCH_ID',
          table: 'product_batches',
          rowIndex: i + 1,
          id: isNonEmptyString(row.id) ? row.id : undefined,
          productId: isNonEmptyString(row.product_id) ? row.product_id : undefined,
          message: `Bảng "product_batches" dòng #${i + 1} thiếu mã chi nhánh (branch_id).`,
          details: { field: 'branch_id' },
        });
      }
      if (hasValidBatchBranch && !knownBranchIds.has(batchBranchId)) {
        reportedCells.add(`product_batches:${i + 1}:branch_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'ORPHAN_BRANCH_REFERENCE',
          table: 'product_batches',
          rowIndex: i + 1,
          id: isNonEmptyString(row.id) ? row.id : undefined,
          branchId: batchBranchId,
          productId: isNonEmptyString(row.product_id) ? row.product_id : undefined,
          message: `Bảng "product_batches" dòng #${i + 1} tham chiếu mã chi nhánh "${batchBranchId}" không tồn tại trong bảng "branches".`,
        });
      }

      if (!isNonEmptyString(row.product_id)) {
        reportedCells.add(`product_batches:${i + 1}:product_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_PRODUCT_ID',
          table: 'product_batches',
          rowIndex: i + 1,
          id: row.id != null ? String(row.id) : undefined,
          branchId: hasValidBatchBranch ? batchBranchId : undefined,
          message: `Bảng "product_batches" dòng #${i + 1} thiếu hoặc sai định dạng mã sản phẩm (product_id).`,
          details: { field: 'product_id' },
        });
      } else if (!knownProductIds.has(row.product_id)) {
        errors.push({
          category: 'INVALID_DATA',
          code: 'ORPHAN_PRODUCT_REFERENCE',
          table: 'product_batches',
          rowIndex: i + 1,
          id: row.id != null ? String(row.id) : undefined,
          branchId: hasValidBatchBranch ? batchBranchId : undefined,
          productId: row.product_id,
          message: `Bảng "product_batches" dòng #${i + 1} tham chiếu mã sản phẩm "${row.product_id}" không tồn tại trong bảng "products".`,
        });
      }
      checkNonNegativeField(errors, 'product_batches', row, i, 'initial_qty', 'số lượng nhập đầu', {
        required: true,
        reportedCells,
      });
      checkNonNegativeField(errors, 'product_batches', row, i, 'qty_remaining', 'số lượng còn lại', {
        required: true,
        reportedCells,
      });
      if (format === 'sqlite') {
        checkNonNegativeField(errors, 'product_batches', row, i, 'unit_cost', 'đơn giá lô', { reportedCells });
      } else {
        checkNonNegativeDecimalField(errors, 'product_batches', row, i, 'unit_cost', 'đơn giá lô', { reportedCells });
      }
    }
  }

  if (data.customers !== undefined) {
    for (let i = 0; i < data.customers.length; i++) {
      const row = data.customers[i];
      checkNonNegativeField(errors, 'customers', row, i, 'loyalty_points', 'số dư điểm', { reportedCells });
    }
  }

  const movements = data.stockMovements ?? [];
  const grouped = new Map();
  const seenMovementIds = new Set();

  for (let i = 0; i < movements.length; i++) {
    const row = movements[i];
    const rowId = isPlainObject(row) && row.id != null ? String(row.id) : undefined;
    let rowInvalid = false;
    let branchInvalid = false;

    if (isPlainObject(row) && Object.hasOwn(row, 'id')) {
      if (!isNonEmptyString(row.id)) {
        rowInvalid = true;
        reportedCells.add(`stock_movements:${i + 1}:id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'MISSING_REQUIRED_FIELD',
          table: 'stock_movements',
          rowIndex: i + 1,
          message: `Bảng "stock_movements" dòng #${i + 1} thiếu hoặc sai định dạng mã thẻ kho (id).`,
          details: { field: 'id' },
        });
      } else if (seenMovementIds.has(row.id)) {
        rowInvalid = true;
        reportedDuplicateRows.add(`stock_movements:${i + 1}`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'DUPLICATE_MOVEMENT_ID',
          table: 'stock_movements',
          rowIndex: i + 1,
          id: row.id,
          message: `Bảng "stock_movements" dòng #${i + 1} bị trùng mã thẻ kho "${row.id}".`,
        });
      } else {
        seenMovementIds.add(row.id);
      }
    }

    let branchId = 'CN01';
    const hasBranchProp = isPlainObject(row) && Object.hasOwn(row, 'branch_id');
    if (hasBranchProp) {
      if (!isNonEmptyString(row.branch_id)) {
        rowInvalid = true;
        branchInvalid = true;
        reportedCells.add(`stock_movements:${i + 1}:branch_id`);
        errors.push({
          category: 'INVALID_DATA',
          code: 'INVALID_BRANCH_ID',
          table: 'stock_movements',
          rowIndex: i + 1,
          id: rowId,
          productId: isNonEmptyString(row.product_id) ? row.product_id : undefined,
          message: `Bảng "stock_movements" dòng #${i + 1} có mã chi nhánh (branch_id) không hợp lệ.`,
          details: { field: 'branch_id' },
        });
      } else {
        branchId = row.branch_id;
        if (!knownBranchIds.has(branchId)) {
          rowInvalid = true;
          reportedCells.add(`stock_movements:${i + 1}:branch_id`);
          errors.push({
            category: 'INVALID_DATA',
            code: 'ORPHAN_BRANCH_REFERENCE',
            table: 'stock_movements',
            rowIndex: i + 1,
            id: rowId,
            branchId,
            productId: isNonEmptyString(row.product_id) ? row.product_id : undefined,
            message: `Bảng "stock_movements" dòng #${i + 1} tham chiếu mã chi nhánh "${branchId}" không tồn tại trong bảng "branches".`,
          });
        }
      }
    } else if (!isLegacySqliteV1) {
      rowInvalid = true;
      branchInvalid = true;
      reportedCells.add(`stock_movements:${i + 1}:branch_id`);
      errors.push({
        category: 'INVALID_DATA',
        code: 'INVALID_BRANCH_ID',
        table: 'stock_movements',
        rowIndex: i + 1,
        id: rowId,
        productId: isPlainObject(row) && isNonEmptyString(row.product_id) ? row.product_id : undefined,
        message: `Bảng "stock_movements" dòng #${i + 1} thiếu mã chi nhánh (branch_id).`,
        details: { field: 'branch_id' },
      });
    } else if (!knownBranchIds.has(branchId)) {
      rowInvalid = true;
      errors.push({
        category: 'INVALID_DATA',
        code: 'ORPHAN_BRANCH_REFERENCE',
        table: 'stock_movements',
        rowIndex: i + 1,
        id: rowId,
        branchId,
        productId: isPlainObject(row) && isNonEmptyString(row.product_id) ? row.product_id : undefined,
        message: `Bảng "stock_movements" dòng #${i + 1} tham chiếu mã chi nhánh "${branchId}" không tồn tại trong bảng "branches".`,
      });
    }

    const hasValidProduct = isPlainObject(row) && isNonEmptyString(row.product_id);
    if (isPlainObject(row) && !hasValidProduct) {
      rowInvalid = true;
      reportedCells.add(`stock_movements:${i + 1}:product_id`);
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_PRODUCT_ID',
        table: 'stock_movements',
        rowIndex: i + 1,
        id: rowId,
        branchId: branchInvalid ? undefined : branchId,
        message: `Bảng "stock_movements" dòng #${i + 1} thiếu hoặc sai định dạng mã sản phẩm (product_id).`,
        details: { field: 'product_id' },
      });
    } else if (hasValidProduct && !knownProductIds.has(row.product_id)) {
      rowInvalid = true;
      if (!branchInvalid) pairsWithErrors.add(pairKey(branchId, row.product_id));
      errors.push({
        category: 'INVALID_DATA',
        code: 'ORPHAN_PRODUCT_REFERENCE',
        table: 'stock_movements',
        rowIndex: i + 1,
        id: rowId,
        branchId: branchInvalid ? undefined : branchId,
        productId: row.product_id,
        message: `Bảng "stock_movements" dòng #${i + 1} tham chiếu mã sản phẩm "${row.product_id}" không tồn tại trong bảng "products".`,
      });
    }

    const check = inspectStockMovementRow(row, i);
    if (!check.ok) {
      if (hasValidProduct && !branchInvalid) pairsWithErrors.add(pairKey(branchId, row.product_id));
      if (!(branchInvalid && check.reason === 'INVALID_BRANCH_ID')) {
        reportedCells.add(`stock_movements:${i + 1}:stock_before`);
        reportedCells.add(`stock_movements:${i + 1}:delta`);
        reportedCells.add(`stock_movements:${i + 1}:stock_after`);
        errors.push({
          category: 'INVALID_DATA',
          code: check.reason,
          table: 'stock_movements',
          rowIndex: i + 1,
          id: rowId,
          branchId: branchInvalid ? undefined : branchId,
          productId: hasValidProduct ? row.product_id : undefined,
          message: check.message,
          details: check.values
            ? {
                stock_before: check.values.before.toString(),
                delta: check.values.delta.toString(),
                stock_after: check.values.after.toString(),
                ...(check.values.expectedAfter !== undefined
                  ? { expected_stock_after: check.values.expectedAfter.toString() }
                  : {}),
              }
            : undefined,
        });
      }
      continue;
    }

    if (rowInvalid) continue;

    const productId = row.product_id;
    const key = pairKey(branchId, productId);
    if (!grouped.has(key)) {
      grouped.set(key, { branchId, productId, rows: [] });
    }
    grouped.get(key).rows.push({
      id: rowId ?? `#${i + 1}`,
      rowIndex: i + 1,
      createdAt: row.created_at ?? null,
      ts: parseTimestampNs(row.created_at),
      before: check.values.before,
      delta: check.values.delta,
      after: check.values.after,
    });
  }

  // Shared SQLite schema column / NOT NULL / INTEGER-affinity, branch ownership, and 100% SQLite CHECK/UNIQUE constraint parity with HTTP restore.
  if (format === 'sqlite') {
    const schemaMeta = validateSqliteBackupColumns(data, {
      onError(errInfo) {
        const cellKey = `${errInfo.table}:${errInfo.rowIndex}:${errInfo.column}`;
        if (reportedCells.has(cellKey)) return;
        reportedCells.add(cellKey);
        errors.push({
          category: 'INVALID_DATA',
          code: errInfo.code,
          table: errInfo.table,
          rowIndex: errInfo.rowIndex,
          message: errInfo.message,
          details: { field: errInfo.column },
        });
      },
    });
    validateSqliteBackupBranches(snapshot, {
      schemaMeta,
      onError(errInfo) {
        const cellKey = `${errInfo.table}:${errInfo.rowIndex}:${errInfo.column}`;
        if (reportedCells.has(cellKey)) return;
        reportedCells.add(cellKey);
        errors.push({
          category: 'INVALID_DATA',
          code: errInfo.code,
          table: errInfo.table,
          rowIndex: errInfo.rowIndex,
          branchId: errInfo.branchId,
          message: errInfo.message,
          details: { field: errInfo.column },
        });
      },
    });
    validateSqliteBackupConstraints(data, {
      schemaMeta,
      onError(errInfo) {
        const rowKey = `${errInfo.table}:${errInfo.rowIndex}`;
        if (errInfo.code === 'UNIQUE_CONSTRAINT_FAILED' && reportedDuplicateRows.has(rowKey)) {
          return;
        }
        errors.push({
          category: 'INVALID_DATA',
          code: errInfo.code,
          table: errInfo.table,
          rowIndex: errInfo.rowIndex,
          message: errInfo.message,
          details: errInfo.sqliteMessage ? { sqliteMessage: errInfo.sqliteMessage } : undefined,
        });
      },
    });
  } else if (format === 'postgres') {
    validatePostgresBackupBranches(snapshot, {
      onError(errInfo) {
        const cellKey = `${errInfo.table}:${errInfo.rowIndex}:${errInfo.column}`;
        if (reportedCells.has(cellKey)) return;
        reportedCells.add(cellKey);
        errors.push({
          category: 'INVALID_DATA',
          code: errInfo.code,
          table: errInfo.table,
          rowIndex: errInfo.rowIndex,
          branchId: errInfo.branchId,
          message: errInfo.message,
          details: { field: errInfo.column },
        });
      },
    });
  }

  const allPairs = new Set([...currentBalances.keys(), ...grouped.keys()]);

  for (const key of allPairs) {
    if (pairsWithErrors.has(key)) continue;
    const balanceInfo = currentBalances.get(key);
    const group = grouped.get(key);
    const branchId = balanceInfo?.branchId ?? group.branchId;
    const productId = balanceInfo?.productId ?? group.productId;

    if (!balanceInfo && group && group.rows.length > 0) {
      errors.push({
        category: 'INVALID_DATA',
        code: 'MISSING_BRANCH_INVENTORY',
        table: 'branch_inventory',
        branchId,
        productId,
        message: `Sản phẩm "${productId}" tại chi nhánh "${branchId}" có ${group.rows.length} dòng thẻ kho nhưng thiếu bản ghi số dư tồn trong "branch_inventory".`,
      });
      continue;
    }

    if (!group || group.rows.length === 0) {
      if (balanceInfo && balanceInfo.stockQty > 0n) {
        missingHistory.push({
          category: 'MISSING_HISTORY',
          code: 'NO_MOVEMENTS_FOR_STOCK',
          branchId,
          productId,
          message: `Sản phẩm "${productId}" tại chi nhánh "${branchId}" có tồn hiện tại ${balanceInfo.stockQty} nhưng chưa có dòng thẻ kho nào.`,
          details: { currentStock: balanceInfo.stockQty.toString() },
        });
      }
      continue;
    }

    const validTsRows = [];
    const missingTsRows = [];
    for (const item of group.rows) {
      if (item.ts === null) missingTsRows.push(item);
      else validTsRows.push(item);
    }

    if (missingTsRows.length > 0) {
      ambiguousOrdering.push({
        category: 'AMBIGUOUS_ORDERING',
        code: 'MISSING_TIMESTAMP',
        branchId,
        productId,
        message: `Sản phẩm "${productId}" tại chi nhánh "${branchId}" có ${missingTsRows.length} dòng thẻ kho thiếu hoặc sai định dạng thời điểm created_at nên không thể xác định thứ tự lịch sử.`,
        details: { movementIds: missingTsRows.map((r) => r.id) },
      });
      continue;
    }

    validTsRows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.rowIndex - b.rowIndex));

    // Group strictly by identical timestamps so tied events are analyzed explicitly.
    const buckets = [];
    for (const item of validTsRows) {
      const lastBucket = buckets[buckets.length - 1];
      if (lastBucket && lastBucket.ts === item.ts) {
        lastBucket.items.push(item);
      } else {
        buckets.push({ ts: item.ts, createdAt: item.createdAt, items: [item] });
      }
    }

    let prevAfter = null;
    let hadUnresolvedTie = false;

    for (let b = 0; b < buckets.length; b++) {
      const bucket = buckets[b];
      if (bucket.items.length === 1) {
        const item = bucket.items[0];
        if (prevAfter !== null && item.before !== prevAfter) {
          missingHistory.push({
            category: 'MISSING_HISTORY',
            code: 'HISTORY_CHAIN_GAP',
            branchId,
            productId,
            message: `Thiếu lịch sử thẻ kho cho sản phẩm "${productId}" tại chi nhánh "${branchId}": tồn cuối trước đó (${prevAfter}) không nối tiếp tồn đầu (${item.before}) tại dòng "${item.id}".`,
            details: {
              previousStockAfter: prevAfter.toString(),
              nextStockBefore: item.before.toString(),
              movementId: item.id,
              createdAt: item.createdAt,
            },
          });
        }
        prevAfter = item.after;
        continue;
      }

      const resolved = resolveTiedBucket(bucket.items, prevAfter);
      const ids = bucket.items.map((r) => r.id);
      if (!resolved.unique || !resolved.chained) {
        hadUnresolvedTie = true;
        ambiguousOrdering.push({
          category: 'AMBIGUOUS_ORDERING',
          code: 'TIED_TIMESTAMP_AMBIGUOUS_ORDER',
          branchId,
          productId,
          message: `Chưa rõ thứ tự thẻ kho cho sản phẩm "${productId}" tại chi nhánh "${branchId}": ${bucket.items.length} dòng cùng thời điểm "${bucket.createdAt}" không xác định được một chuỗi nối tiếp duy nhất.`,
          details: { createdAt: bucket.createdAt, movementIds: ids },
        });
        prevAfter = null;
      } else {
        ambiguousOrdering.push({
          category: 'AMBIGUOUS_ORDERING',
          code: 'TIED_TIMESTAMP_CHAIN_INFERRED',
          branchId,
          productId,
          message: `Có ${bucket.items.length} dòng thẻ kho của sản phẩm "${productId}" tại chi nhánh "${branchId}" trùng thời điểm "${bucket.createdAt}"; thứ tự chỉ được suy luận qua chuỗi số dư.`,
          details: { createdAt: bucket.createdAt, movementIds: resolved.ordered.map((r) => r.id) },
        });
        const first = resolved.ordered[0];
        if (prevAfter !== null && first.before !== prevAfter) {
          missingHistory.push({
            category: 'MISSING_HISTORY',
            code: 'HISTORY_CHAIN_GAP',
            branchId,
            productId,
            message: `Thiếu lịch sử thẻ kho cho sản phẩm "${productId}" tại chi nhánh "${branchId}": tồn cuối trước đó (${prevAfter}) không nối tiếp tồn đầu (${first.before}) tại cụm thời điểm "${bucket.createdAt}".`,
            details: {
              previousStockAfter: prevAfter.toString(),
              nextStockBefore: first.before.toString(),
              movementId: first.id,
              createdAt: bucket.createdAt,
            },
          });
        }
        prevAfter = resolved.ordered[resolved.ordered.length - 1].after;
      }
    }

    if (balanceInfo && prevAfter !== null && !hadUnresolvedTie && prevAfter !== balanceInfo.stockQty) {
      missingHistory.push({
        category: 'MISSING_HISTORY',
        code: 'TAIL_BALANCE_UNEXPLAINED',
        branchId,
        productId,
        message: `Số dư cuối trên thẻ kho (${prevAfter}) của sản phẩm "${productId}" tại chi nhánh "${branchId}" chưa khớp tồn hiện tại (${balanceInfo.stockQty}) — có thể thiếu dòng biến động sau cùng.`,
        details: {
          lastMovementAfter: prevAfter.toString(),
          currentStock: balanceInfo.stockQty.toString(),
        },
      });
    }
  }

  return buildReport(format, errors, missingHistory, ambiguousOrdering, movements.length, allPairs.size);
}

function verifyBackupFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return {
      ok: false,
      status: 'INVALID',
      format: 'unknown',
      summary: {
        movementCount: 0,
        productBranchPairsChecked: 0,
        errorCount: 1,
        missingHistoryCount: 0,
        ambiguousOrderingCount: 0,
      },
      errors: [
        {
          category: 'INVALID_DATA',
          code: 'UNREADABLE_FILE',
          table: 'snapshot',
          message: 'Không thể đọc tệp sao lưu đầu vào.',
        },
      ],
      missingHistory: [],
      ambiguousOrdering: [],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      status: 'INVALID',
      format: 'unknown',
      summary: {
        movementCount: 0,
        productBranchPairsChecked: 0,
        errorCount: 1,
        missingHistoryCount: 0,
        ambiguousOrderingCount: 0,
      },
      errors: [
        {
          category: 'INVALID_DATA',
          code: 'INVALID_JSON',
          table: 'snapshot',
          message: 'Tệp sao lưu không phải JSON hợp lệ.',
        },
      ],
      missingHistory: [],
      ambiguousOrdering: [],
    };
  }
  return reconcileBackupLedger(parsed);
}

function parseOptions(args) {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: 'string', short: 'f' },
      strict: { type: 'boolean', default: false },
    },
  });
  const file = parsed.values.file || parsed.positionals[0] || '';
  if (!file.trim()) {
    throw new Error('INVALID_OPTIONS');
  }
  return { file, strict: Boolean(parsed.values.strict) };
}

if (require.main === module) {
  try {
    const options = parseOptions(process.argv.slice(2));
    const report = verifyBackupFile(options.file);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    } else if (options.strict && report.status !== 'VALID') {
      process.exitCode = 2;
    }
  } catch {
    console.log(
      JSON.stringify({
        ok: false,
        status: 'INVALID',
        error: 'INVALID_OPTIONS',
        usage: 'node scripts/verify-backup-ledger.cjs <backup.json> [--strict]',
      }),
    );
    process.exitCode = 1;
  }
}

module.exports = {
  reconcileBackupLedger,
  verifyBackupFile,
  parseOptions,
};
