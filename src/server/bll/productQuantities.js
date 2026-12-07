'use strict';

const { assertRule } = require('./errors.js');

function resolveProductQuantity(products, productId, quantity, unitCode) {
  const code = String(unitCode || '').trim().toUpperCase();
  const unit = code ? products.findUnit(productId, code) : null;
  assertRule(!code || unit, `Đơn vị "${code}" không được sử dụng cho sản phẩm ${productId}.`, 400, 'INVALID_PRODUCT_UNIT');
  const baseQuantity = quantity * (unit?.conversion_factor ?? 1);
  assertRule(Number.isSafeInteger(baseQuantity), 'Số lượng quy đổi vượt giới hạn.', 400, 'INVALID_PRODUCT_QUANTITY');
  return { unit, baseQuantity };
}

module.exports = { resolveProductQuantity };
