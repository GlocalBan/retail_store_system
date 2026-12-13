'use strict';

class StockTransferRepository {
  constructor(db) {
    this.db = db;
  }

  list(branchId, status, { limit = 200, offset = 0 } = {}) {
    return this.db.prepare(`SELECT t.*, source.name AS source_name, dest.name AS destination_name,
        (SELECT COUNT(*) FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS item_count
      FROM stock_transfers t JOIN branches source ON source.id = t.source_branch_id
      JOIN branches dest ON dest.id = t.destination_branch_id
      WHERE (t.source_branch_id = ? OR t.destination_branch_id = ?) AND (? = '' OR t.status = ?)
      ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`).all(branchId, branchId, status, status, limit, offset);
  }

  find(id, branchId) {
    const transfer = this.db.prepare(`SELECT * FROM stock_transfers WHERE id = ? AND (source_branch_id = ? OR destination_branch_id = ?)`)
      .get(id, branchId, branchId);
    if (!transfer) return null;
    const items = this.db.prepare(`SELECT i.*, p.name AS product_name, p.sku FROM stock_transfer_items i
      JOIN products p ON p.id = i.product_id WHERE i.transfer_id = ? ORDER BY i.id`).all(id);
    const allocations = this.db.prepare(`SELECT a.* FROM stock_transfer_batches a JOIN stock_transfer_items i ON i.id = a.transfer_item_id
      WHERE i.transfer_id = ? ORDER BY a.id`).all(id);
    return { ...transfer, items: items.map((item) => ({ ...item, batches: allocations.filter((a) => a.transfer_item_id === item.id) })) };
  }

  create({ id, source, destination, actorId, note, createdAt, items }) {
    this.db.prepare(`INSERT INTO stock_transfers (id, source_branch_id, destination_branch_id, status, created_by, note, created_at)
      VALUES (?, ?, ?, 'Draft', ?, ?, ?)`).run(id, source, destination, actorId, note, createdAt);
    const insert = this.db.prepare('INSERT INTO stock_transfer_items (transfer_id, product_id, quantity) VALUES (?, ?, ?)');
    for (const item of items) insert.run(id, item.productId, item.quantity);
  }

  saveDispatchLine(itemId, lotUnitCost, carryingUnitCost, allocations) {
    this.db.prepare('UPDATE stock_transfer_items SET unit_cost = ?, carrying_unit_cost = ? WHERE id = ?')
      .run(lotUnitCost, carryingUnitCost, itemId);
    const insert = this.db.prepare(`INSERT INTO stock_transfer_batches
      (transfer_item_id, source_batch_id, batch_code, expiry_date, mfg_date, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const { batch, qty } of allocations) {
      insert.run(itemId, batch.id, batch.batch_code, batch.expiry_date, batch.mfg_date, qty, batch.unit_cost);
    }
  }

  dispatch(id, actorId, now) {
    this.db.prepare(`UPDATE stock_transfers SET status = 'InTransit', dispatched_by = ?, dispatched_at = ? WHERE id = ?`)
      .run(actorId, now, id);
  }

  saveReceivedBatch(id, qty) {
    this.db.prepare('UPDATE stock_transfer_batches SET received_quantity = ? WHERE id = ?').run(qty, id);
  }

  saveReceivedLine(item, qty) {
    this.db.prepare('UPDATE stock_transfer_items SET received_quantity = ?, variance_quantity = ? WHERE id = ?')
      .run(qty, qty - item.quantity, item.id);
  }

  receive(id, status, actorId, varianceReason, now) {
    this.db.prepare(`UPDATE stock_transfers SET status = ?, received_by = ?, variance_reason = ?, received_at = ? WHERE id = ?`)
      .run(status, actorId, varianceReason, now, id);
  }
}

module.exports = { StockTransferRepository };
