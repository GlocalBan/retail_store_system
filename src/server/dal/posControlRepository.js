'use strict';

class PosControlRepository {
  constructor(db) {
    this.db = db;
  }

  setPin(userId, hash) {
    this.db.prepare('UPDATE users SET supervisor_pin_hash = ? WHERE id = ?').run(hash, userId);
    this.db.prepare('DELETE FROM supervisor_overrides WHERE supervisor_id = ?').run(userId);
  }

  issueOverride(hash, action, actor, supervisor, expiresAt, now) {
    this.db.prepare('DELETE FROM supervisor_overrides WHERE expires_at <= ?').run(now);
    this.db.prepare(`INSERT INTO supervisor_overrides (token_hash, action, actor_id, supervisor_id,
      actor_token_version, supervisor_token_version, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(hash, action, actor.id, supervisor.id, actor.token_version, supervisor.token_version, expiresAt);
  }

  consumeOverride(hash, action, actorId, now) {
    return this.db.prepare(`DELETE FROM supervisor_overrides AS g
      WHERE g.token_hash = ? AND g.action = ? AND g.actor_id = ? AND g.expires_at > ?
        AND EXISTS (SELECT 1 FROM users a WHERE a.id = g.actor_id AND a.status = 'ACTIVE'
          AND a.must_change_password = 0 AND a.token_version = g.actor_token_version)
        AND EXISTS (SELECT 1 FROM users s WHERE s.id = g.supervisor_id AND s.status = 'ACTIVE'
          AND s.role_code = 'MANAGER' AND s.must_change_password = 0 AND s.supervisor_pin_hash IS NOT NULL
          AND s.token_version = g.supervisor_token_version)
      RETURNING supervisor_id`).get(hash, action, actorId, now) || null;
  }

  addCashMovement({ shiftId, type, amount, reason, actorId, approvedBy, createdAt }) {
    return this.db.prepare(`INSERT INTO shift_cash_movements
      (shift_id, type, amount, reason, created_by, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(shiftId, type, amount, reason, actorId, approvedBy, createdAt);
  }

  addException({ type, actorId, shiftId = null, productId = null, orderId = null, action = '', createdAt }) {
    return this.db.prepare(`INSERT INTO pos_exception_logs
      (type, actor_id, shift_id, product_id, order_id, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(type, actorId, shiftId, productId, orderId, action, createdAt);
  }

  listExceptions({ type, from, to, actorId }) {
    return this.db.prepare(`SELECT x.*, u.full_name AS actor_name FROM pos_exception_logs x JOIN users u ON u.id = x.actor_id
      WHERE (? = '' OR x.type = ?) AND (? = '' OR x.actor_id = ?)
        AND (? = '' OR date(x.created_at, '+7 hours') >= ?) AND (? = '' OR date(x.created_at, '+7 hours') <= ?)
      ORDER BY x.created_at DESC, x.id DESC LIMIT 250`).all(type, type, actorId, actorId, from, from, to, to);
  }
}

module.exports = { PosControlRepository };
