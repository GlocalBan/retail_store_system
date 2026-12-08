'use strict';
const { vnSqlDate } = require('./dbAdapter.js');
const { currentBranch, withBranchScope } = require('./branchScope.js');

class PosControlRepository {
  constructor(db) {
    this.db = db;
  }

  setPin(userId, hash) {
    this.db.prepare('UPDATE users SET supervisor_pin_hash = ? WHERE id = ?').run(hash, userId);
    withBranchScope(null, () => this.db.prepare('DELETE FROM supervisor_overrides WHERE supervisor_id = ?').run(userId));
  }

  issueOverride(hash, action, actor, supervisor, expiresAt, now) {
    this.db.prepare('DELETE FROM supervisor_overrides WHERE branch_id = ? AND expires_at <= ?').run(currentBranch(), now);
    this.db.prepare(`INSERT INTO supervisor_overrides (token_hash, action, actor_id, supervisor_id,
      actor_token_version, supervisor_token_version, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(hash, action, actor.id, supervisor.id, actor.token_version, supervisor.token_version, expiresAt);
  }

  consumeOverride(hash, action, actorId, now) {
    return this.db.prepare(`DELETE FROM supervisor_overrides AS g
      WHERE g.token_hash = ? AND g.action = ? AND g.actor_id = ? AND g.expires_at > ? AND g.branch_id = ?
        AND EXISTS (SELECT 1 FROM users a WHERE a.id = g.actor_id AND a.status = 'ACTIVE'
          AND a.must_change_password = 0 AND a.token_version = g.actor_token_version)
        AND EXISTS (SELECT 1 FROM users s WHERE s.id = g.supervisor_id AND s.status = 'ACTIVE'
          AND s.role_code = 'MANAGER' AND s.must_change_password = 0 AND s.supervisor_pin_hash IS NOT NULL
          AND s.token_version = g.supervisor_token_version)
      RETURNING supervisor_id`).get(hash, action, actorId, now, currentBranch()) || null;
  }

  addCashMovement({ shiftId, type, amount, reason, actorId, approvedBy, createdAt }) {
    return this.db.prepare(`INSERT INTO shift_cash_movements
      (shift_id, type, amount, reason, created_by, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(shiftId, type, amount, reason, actorId, approvedBy, createdAt);
  }

  addOfflineAdjustment({ orderId, shiftId, amount, approvedBy, reason, createdAt }) {
    this.db.prepare(`INSERT INTO shift_offline_adjustments (order_id, shift_id, amount, approved_by, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(orderId, shiftId, amount, approvedBy, reason, createdAt);
  }

  listOfflineAdjustments(shiftId) {
    return this.db.prepare(`SELECT a.order_id AS orderId, o.offline_receipt_id AS receiptId, a.amount,
      a.approved_by AS approvedBy, a.reason, a.created_at AS createdAt
      FROM shift_offline_adjustments a JOIN orders o ON o.id = a.order_id AND o.shift_id = a.shift_id
      WHERE a.shift_id = ? ORDER BY a.created_at, a.order_id`).all(shiftId);
  }

  addException({ type, actorId, shiftId = null, productId = null, orderId = null, action = '', createdAt, eventKey = null }) {
    const inserted = this.db.prepare(`INSERT INTO pos_exception_logs
      (type, actor_id, shift_id, product_id, order_id, action, created_at, event_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING RETURNING id`).get(type, actorId, shiftId, productId, orderId, action, createdAt, eventKey);
    return inserted || this.db.prepare(`SELECT id FROM pos_exception_logs WHERE event_key = ? AND actor_id = ? AND type = ?
      AND product_id IS ? AND order_id IS ?`).get(eventKey, actorId, type, productId, orderId);
  }

  listExceptions({ type, from, to, actorId }) {
    return this.db.prepare(`SELECT x.*, u.full_name AS actor_name FROM pos_exception_logs x JOIN users u ON u.id = x.actor_id
      WHERE (? = '' OR x.type = ?) AND (? = '' OR x.actor_id = ?)
        AND (? = '' OR ${vnSqlDate('x.created_at')} >= ?) AND (? = '' OR ${vnSqlDate('x.created_at')} <= ?)
      ORDER BY x.created_at DESC, x.id DESC LIMIT 250`).all(type, type, actorId, actorId, from, from, to, to);
  }
}

module.exports = { PosControlRepository };
