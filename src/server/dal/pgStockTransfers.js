'use strict';

const { rowValues, insertRow } = require('./pgPosLedger');
const { toSafeInt, toDecimalString } = require('./pgCodecs');

const numeric = ['id', 'transfer_item_id', 'quantity', 'received_quantity', 'variance_quantity'];
function decodeLine(row) {
  const decoded = rowValues(row);
  // SQLite exposes absent lot dates as the empty string in this raw-row DTO.
  for (const key of ['expiry_date', 'mfg_date'])
    if (Object.hasOwn(decoded, key) && decoded[key] == null) decoded[key] = '';
  for (const key of numeric) if (decoded[key] != null) decoded[key] = toSafeInt(decoded[key]);
  for (const key of ['unit_cost', 'carrying_unit_cost']) {
    if (decoded[key] != null) decoded[key] = toDecimalString(decoded[key]);
  }
  return decoded;
}

function createTransferRepository(tx, source, destination) {
  async function find(id) {
    const transfer = rowValues(
      await tx.queryOne(
        `SELECT * FROM stock_transfers
      WHERE id=$1 AND source_branch_id=$2 AND destination_branch_id=$3`,
        [id, source, destination],
      ),
    );
    if (!transfer) return null;
    const items = (
      await tx.queryMany(
        `SELECT i.*,p.name AS product_name,p.sku FROM stock_transfer_items i
      JOIN products p ON p.id=i.product_id WHERE i.transfer_id=$1 ORDER BY i.id`,
        [id],
      )
    ).map(decodeLine);
    const lots = (
      await tx.queryMany(
        `SELECT b.* FROM stock_transfer_batches b JOIN stock_transfer_items i
      ON i.id=b.transfer_item_id WHERE i.transfer_id=$1 ORDER BY b.id`,
        [id],
      )
    ).map(decodeLine);
    return {
      ...transfer,
      items: items.map((item) => ({
        ...item,
        batches: lots.filter((lot) => lot.transfer_item_id === item.id),
      })),
    };
  }

  return {
    find,
    async create(t) {
      await insertRow(tx, 'stock_transfers', {
        id: t.id,
        source_branch_id: source,
        destination_branch_id: destination,
        status: 'Draft',
        created_by: t.actorId,
        note: t.note,
        created_at: t.createdAt,
      });
      for (const item of t.items)
        await insertRow(tx, 'stock_transfer_items', {
          transfer_id: t.id,
          product_id: item.productId,
          quantity: item.quantity,
        });
    },
    async saveDispatchLine(id, lotCost, carryingCost, allocations) {
      await tx.execute(
        'UPDATE stock_transfer_items SET unit_cost=$2,carrying_unit_cost=$3 WHERE id=$1',
        [id, lotCost, carryingCost],
      );
      for (const { batch, qty } of allocations)
        await insertRow(tx, 'stock_transfer_batches', {
          transfer_item_id: id,
          source_batch_id: batch.id,
          batch_code: batch.batch_code,
          mfg_date: batch.mfg_date || null,
          expiry_date: batch.expiry_date || null,
          quantity: qty,
          unit_cost: batch.unit_cost,
        });
    },
    dispatch: (id, actor, now) =>
      tx.execute(
        `UPDATE stock_transfers SET status='InTransit',dispatched_by=$4,dispatched_at=$5
      WHERE id=$1 AND source_branch_id=$2 AND destination_branch_id=$3`,
        [id, source, destination, actor, now],
      ),
    saveReceivedBatch: (id, qty) =>
      tx.execute('UPDATE stock_transfer_batches SET received_quantity=$2 WHERE id=$1', [id, qty]),
    saveReceivedLine: (item, qty) =>
      tx.execute(
        'UPDATE stock_transfer_items SET received_quantity=$2,variance_quantity=$3 WHERE id=$1',
        [item.id, qty, qty - item.quantity],
      ),
    receive: (id, status, actor, reason, now) =>
      tx.execute(
        `UPDATE stock_transfers SET status=$4,received_by=$5,variance_reason=$6,received_at=$7
      WHERE id=$1 AND source_branch_id=$2 AND destination_branch_id=$3`,
        [id, source, destination, status, actor, reason, now],
      ),
  };
}

function transferResponse(transfer) {
  const amount = (value) => (value == null ? null : Number(value));
  return {
    ...transfer,
    items: transfer.items.map((item) => ({
      ...item,
      unit_cost: amount(item.unit_cost),
      carrying_unit_cost: amount(item.carrying_unit_cost),
      batches: item.batches.map((lot) => ({ ...lot, unit_cost: amount(lot.unit_cost) })),
    })),
  };
}

module.exports = { createTransferRepository, transferResponse };
