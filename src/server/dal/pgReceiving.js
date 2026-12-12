'use strict';

const { rowValues, insertRow, nextDocument } = require('./pgPosLedger');
const { toSafeInt } = require('./pgCodecs');

function receivingRepositories(tx, branchId) {
  const one = async (sql, args) => rowValues(await tx.queryOne(sql, args));
  const lines = async (sql, args) =>
    (await tx.queryMany(sql, args)).map((row) => ({ ...rowValues(row), id: toSafeInt(row.id) }));
  async function findGrn(id) {
    const header = await one(
      `SELECT r.*,s.name AS supplier_name,u.full_name AS received_by_name,a.full_name AS approved_by_name
      FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id LEFT JOIN users u ON u.id=r.received_by
      LEFT JOIN users a ON a.id=r.approved_by WHERE r.id=$1 AND r.branch_id=$2`,
      [id, branchId],
    );
    if (!header) return null;
    header.items = await lines(
      `SELECT i.*,p.sku,p.name AS product_name,p.has_expiry,u.name AS unit_name FROM purchase_receipt_items i
      JOIN products p ON p.id=i.product_id JOIN units u ON u.code=p.unit_code WHERE i.receipt_id=$1 ORDER BY i.id`,
      [id],
    );
    if (header.b2b_asn_id) {
      for (const row of header.items) {
        for (const key of ['received_qty','rejected_qty','b2b_asn_line_no','unit_cost'])
          row[key] = toSafeInt(String(row[key]).replace(/\.0+$/, ''));
      }
    }
    return header;
  }
  return {
    purchases: {
      async findById(id) {
        const header = await one('SELECT * FROM purchases WHERE id=$1 AND branch_id=$2', [
          id,
          branchId,
        ]);
        if (!header) return null;
        header.items = await lines(
          `SELECT i.*,p.sku,p.name AS product_name FROM purchase_items i JOIN products p ON p.id=i.product_id
          WHERE purchase_id=$1 ORDER BY i.id`,
          [id],
        );
        return header;
      },
      async getCumulativeReceivedMap(id, { approvedOnly }) {
        const rows = await tx.queryMany(
          `SELECT i.product_id,sum(i.received_qty) AS qty FROM purchase_receipt_items i
          JOIN purchase_receipts r ON r.id=i.receipt_id WHERE r.purchase_id=$1 AND r.branch_id=$2
          AND (r.status='DaDuyet' OR (NOT $3 AND r.status='ChoDuyet')) GROUP BY i.product_id`,
          [id, branchId, approvedOnly],
        );
        return new Map(rows.map((row) => [row.product_id, toSafeInt(row.qty)]));
      },
      updateStatus: (id, status, fields) =>
        tx.execute(
          'UPDATE purchases SET status=$3,approved_by=$4,confirmed_at=$5 WHERE id=$1 AND branch_id=$2',
          [id, branchId, status, fields.approved_by, fields.confirmed_at],
        ),
    },
    suppliers: {
      findById: (id) => one('SELECT payment_terms_days FROM suppliers WHERE id=$1', [id]),
    },
    supplierOps: {
      findGrnById: findGrn,
      findPayableByReceipt: (id) =>
        one('SELECT id FROM supplier_payables WHERE receipt_id=$1 AND branch_id=$2', [
          id,
          branchId,
        ]),
      async createGrn(header, items) {
        const id = await nextDocument(tx, 'receipt_doc_seq', 'GRN', 3);
        const created_at = new Date().toISOString();
        await insertRow(tx, 'purchase_receipts', {
          ...header,
          id,
          branch_id: branchId,
          created_at,
        });
        for (const item of items)
          await insertRow(tx, 'purchase_receipt_items', {
            ...item,
            receipt_id: id,
            mfg_date: item.mfg_date || null,
            expiry_date: item.expiry_date || null,
          });
        return findGrn(id);
      },
      async updateGrnStatus(id, status, fields) {
        await tx.execute(
          'UPDATE purchase_receipts SET status=$3,approved_by=$4,confirmed_at=$5 WHERE id=$1 AND branch_id=$2',
          [id, branchId, status, fields.approved_by, fields.confirmed_at],
        );
        return findGrn(id);
      },
      async createPayable(fields) {
        const id = await nextDocument(tx, 'payable_doc_seq', 'CNCC', 3);
        const now = new Date().toISOString();
        return insertRow(tx, 'supplier_payables', {
          id,
          supplier_id: fields.supplierId,
          purchase_id: fields.purchaseId,
          receipt_id: fields.receiptId,
          branch_id: branchId,
          total_amount: fields.totalAmount,
          balance_amount: fields.totalAmount,
          due_date: fields.dueDate,
          note: fields.note,
          created_at: now,
          updated_at: now,
        });
      },
    },
  };
}

module.exports = { receivingRepositories };
