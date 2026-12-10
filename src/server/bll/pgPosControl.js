'use strict';

const { createHash } = require('node:crypto');
const { PosControlService } = require('./posControlService');
const { insertRow, writeAudit } = require('../dal/pgPosLedger');
const { withBranchScope } = require('../dal/pgBranchScope');
const { assertRule } = require('./errors');

const hash = (token) => createHash('sha256').update(token).digest('hex');

class PgPosControl extends PosControlService {
  constructor(tx, adapter, scope, attempts, pinAttempt) {
    const { actor, branchId } = scope;
    const global = (fn) => withBranchScope(adapter, { tx, global: true }, fn);
    // Limit the maintenance lookup to this cashier and supervisors eligible for this branch.
    const columns =
      'id,username,full_name,role_code,branch_id,is_hq,status,must_change_password,token_version,supervisor_pin_hash';
    const users = {
      findByUsername: (login) =>
        global((t) =>
          t.queryOne(
            'SELECT ' +
              columns +
              ' FROM users WHERE lower(username)=$1 AND (branch_id=$2 OR is_hq)',
            [login, branchId],
          ),
        ),
      findById: (id) =>
        global((t) =>
          t.queryOne(
            'SELECT ' +
              columns +
              ', CASE WHEN id=$3 THEN password_hash END AS password_hash FROM users WHERE id=$1 AND (branch_id=$2 OR is_hq OR id=$3) FOR SHARE',
            [id, branchId, actor.id],
          ),
        ),
    };
    super(tx, { users });
    this.attempts = attempts;
    this.pinAttempt = pinAttempt;
    this.global = global;
    this.scope = scope;
  }
  countPinAttempt(actor, login, supervisor) {
    // A DB retry repeats verification with fresh rows for the same HTTP request.
    if (this.pinAttempt.counted) return;
    super.countPinAttempt(actor, login, supervisor);
    this.pinAttempt.counted = true;
  }
  async recordDenied(actor, action) {
    const shift = await this.db.queryOne(
      "SELECT id FROM cashier_shifts WHERE cashier_id=$1 AND register_id=$2 AND status='DangMo'",
      [actor.id, this.scope.registerId],
    );
    await insertRow(this.db, 'pos_exception_logs', {
      type: 'OVERRIDE_DENIED',
      actor_id: actor.id,
      shift_id: shift?.id,
      action,
      branch_id: this.scope.branchId,
      created_at: new Date(),
    });
    await writeAudit(this.db, {
      actor,
      action: 'SUPERVISOR_OVERRIDE_DENIED',
      entityType: 'POS',
      detail: action,
      entityId: '',
    });
  }
  async savePin(actor, user, pinHash) {
    const changed = await this.db.execute(
      `UPDATE users SET supervisor_pin_hash=$2 WHERE id=$1 AND password_hash=$3
      AND token_version=$4 AND role_code='MANAGER' AND status='ACTIVE' AND NOT must_change_password`,
      [actor.id, pinHash, user.password_hash, user.token_version],
    );
    assertRule(changed.rowCount === 1, 'Phiên đăng nhập đã thay đổi.', 403);
    await this.global((t) =>
      t.execute('DELETE FROM supervisor_overrides WHERE supervisor_id=$1', [actor.id]),
    );
    await writeAudit(this.db, {
      actor,
      action: 'SUPERVISOR_PIN_CHANGED',
      entityType: 'User',
      entityId: actor.id,
    });
  }
  async saveOverride(actor, currentActor, current, token, action, expiresAt) {
    await insertRow(this.db, 'supervisor_overrides', {
      token_hash: hash(token),
      action,
      actor_id: actor.id,
      supervisor_id: current.id,
      branch_id: this.scope.branchId,
      actor_token_version: currentActor.token_version,
      supervisor_token_version: current.token_version,
      expires_at: expiresAt,
    });
    await writeAudit(this.db, {
      actor,
      action: 'SUPERVISOR_OVERRIDE_GRANTED',
      entityType: 'User',
      entityId: current.id,
      detail: action,
    });
  }
  async consume(actor, action, token) {
    assertRule(
      typeof token === 'string' && /^[a-f0-9]{64}$/.test(token),
      'Cần quản lý duyệt.',
      403,
      'SUPERVISOR_OVERRIDE_REQUIRED',
    );
    const row = await this.global((t) =>
      t.queryOne(
        `DELETE FROM supervisor_overrides g USING users a,users s
      WHERE g.actor_id=a.id AND g.supervisor_id=s.id AND g.actor_id=$1 AND g.token_hash=$2 AND g.action=$3 AND g.branch_id=$4
      AND g.expires_at>now() AND a.status='ACTIVE' AND NOT a.must_change_password AND a.token_version=g.actor_token_version
      AND s.role_code='MANAGER' AND s.status='ACTIVE' AND NOT s.must_change_password AND s.supervisor_pin_hash IS NOT NULL
      AND (s.branch_id=g.branch_id OR s.is_hq) AND s.token_version=g.supervisor_token_version RETURNING g.supervisor_id`,
        [actor.id, hash(token), action, this.scope.branchId],
      ),
    );
    assertRule(
      row,
      'Phê duyệt đã hết hạn hoặc đã được sử dụng.',
      403,
      'INVALID_SUPERVISOR_OVERRIDE',
    );
    return row.supervisor_id;
  }
}

module.exports = { PgPosControl };
