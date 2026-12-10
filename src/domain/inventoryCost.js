'use strict';

/**
 * BR-02: Tính giá vốn bình quân gia quyền khi xác nhận nhập kho (Confirmed).
 */
function computeWeightedAverageCost(oldStock, oldCost, importQty, importCost) {
  const safeOldStock = Math.max(0, Number(oldStock) || 0);
  const safeOldCost = Math.max(0, Number(oldCost) || 0);
  const safeQty = Math.max(0, Number(importQty) || 0);
  const safeImportCost = Math.max(0, Number(importCost) || 0);
  const totalQty = safeOldStock + safeQty;
  if (totalQty <= 0 || safeOldStock === 0) {
    return Math.round(safeImportCost);
  }
  return computeWeightedCostFromValue(safeOldStock, safeOldCost, safeQty, safeQty * safeImportCost);
}

function computeWeightedCostFromValue(oldStock, oldCost, receivedQty, receivedValue) {
  return Math.round((oldStock * oldCost + receivedValue) / (oldStock + receivedQty));
}

module.exports = { computeWeightedAverageCost, computeWeightedCostFromValue };
