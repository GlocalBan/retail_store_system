'use strict';

const { assertRule } = require('./errors');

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

module.exports = { quantity, validateMovements };
