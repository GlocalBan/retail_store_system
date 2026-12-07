'use strict';

const { currentBranch, DEFAULT_BRANCH } = require('./branchScope.js');

function saveInventoryField(db, productId, field, amount, { increment = false } = {}) {
  const branch = currentBranch();
  if (!['stock_qty', 'cost_price', 'damaged_stock_qty'].includes(field)) throw new Error('Invalid inventory field');
  if (branch === DEFAULT_BRANCH) {
    db.prepare(`UPDATE products SET ${field} = ${increment ? `${field} + ?` : '?'}, updated_at = ? WHERE id = ?`)
      .run(amount, new Date().toISOString(), productId);
    return;
  }
  const value = increment ? `branch_inventory.${field} + excluded.${field}` : `excluded.${field}`;
  db.prepare(`INSERT INTO branch_inventory (branch_id, product_id, ${field}) VALUES (?, ?, ?)
    ON CONFLICT (branch_id, product_id) DO UPDATE SET ${field} = ${value}`).run(branch, productId, amount);
}

module.exports = { saveInventoryField };
