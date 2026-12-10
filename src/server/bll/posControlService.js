'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { withTransaction } = require('../dal/database.js');
const { assertRule } = require('./errors.js');
const { hashPasswordAsync, verifyPasswordAsync } = require('./security.js');
const { currentBranch } = require('../dal/branchScope.js');

const OVERRIDE_ACTIONS = new Set(['LINE_DISCOUNT', 'CASH_DROP', 'PAID_OUT']);
const POS_EXCEPTION_TYPES = new Set(['LINE_VOID', 'CART_CLEAR', 'RECEIPT_REPRINT', 'OVERRIDE_DENIED']);
const TOKEN_TTL_MS = 60000;
const PIN_WINDOW_MS = 5 * 60000;

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function consumeSupervisorOverride(repos, actor, action, token) {
  assertRule(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token),
    'Yêu cầu phê duyệt bằng PIN của quản lý.', 403, 'SUPERVISOR_OVERRIDE_REQUIRED');
  const approval = repos.posControl.consumeOverride(hashToken(token), action, actor.id, new Date().toISOString());
  assertRule(approval, 'Phê duyệt của quản lý hết hạn hoặc đã được sử dụng.', 403, 'INVALID_SUPERVISOR_OVERRIDE');
  return approval.supervisor_id;
}

class PosControlService {
  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
    this.attempts = new Map();
  }

  async setPin(actor, input) {
    assertRule(actor.role_code === 'MANAGER', 'Chỉ tài khoản quản lý được thiết lập PIN.', 403);
    const pin = input?.pin;
    assertRule(typeof pin === 'string' && /^\d{4,6}$/.test(pin), 'PIN phải có 4–6 chữ số.', 400);
    const user = await this.repos.users.findById(actor.id);
    const validPassword = await verifyPasswordAsync(input?.currentPassword, user.password_hash);
    assertRule(validPassword, 'Mật khẩu hiện tại không hợp lệ.', 403);
    const hash = await hashPasswordAsync(`RetailFlow POS ${pin}`);
    await this.savePin(actor, user, hash);
  }

  savePin(actor, user, hash) {
    withTransaction(this.db, () => {
      const current = this.repos.users.findById(actor.id);
      assertRule(current.status === 'ACTIVE' && current.role_code === 'MANAGER' && !current.must_change_password &&
        current.token_version === user.token_version && current.password_hash === user.password_hash,
        'Phiên đăng nhập đã thay đổi.', 403);
      this.repos.posControl.setPin(actor.id, hash);
      this.repos.auditLogs.append({ actor, action: 'SUPERVISOR_PIN_CHANGED', entityType: 'User', entityId: actor.id });
    });
  }

  async issueOverride(actor, input) {
    const action = String(input?.action || '');
    assertRule(OVERRIDE_ACTIONS.has(action), 'Hành động phê duyệt không hợp lệ.', 400);
    const { currentActor, current } = await this.verifySupervisor(actor, action, input);
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
    await this.saveOverride(actor, currentActor, current, token, action, expiresAt);
    return { token, expiresAt, action };
  }

  saveOverride(actor, currentActor, current, token, action, expiresAt) {
    withTransaction(this.db, () => {
      this.repos.posControl.issueOverride(hashToken(token), action, currentActor, current, expiresAt, new Date().toISOString());
      this.repos.auditLogs.append({ actor, action: 'SUPERVISOR_OVERRIDE_GRANTED', entityType: 'User',
        entityId: current.id, detail: action });
    });
  }

  async authorizeOfflineReconciliation(actor, input) {
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    assertRule(reason.length >= 3 && reason.length <= 300, 'Lý do đối chiếu cần có 3–300 ký tự.', 400);
    const { current } = await this.verifySupervisor(actor, 'OFFLINE_RECONCILE', input);
    return { approvedBy: current.id, reason };
  }

  async verifySupervisor(actor, action, input) {
    const login = String(input?.supervisorUsername || '').trim().toLowerCase();
    assertRule(['CASHIER', 'MANAGER'].includes(actor.role_code), 'Tài khoản không có quyền yêu cầu phê duyệt tại POS.', 403);
    const supervisor = login.length <= 64 ? await this.repos.users.findByUsername(login) : null;
    this.countPinAttempt(actor, login, supervisor);
    const pin = input?.pin;
    const valid = supervisor?.id !== actor.id && supervisor?.role_code === 'MANAGER' && supervisor.status === 'ACTIVE' &&
      !supervisor.must_change_password && (supervisor.is_hq || supervisor.branch_id === currentBranch()) &&
      typeof pin === 'string' && /^\d{4,6}$/.test(pin) &&
      await verifyPasswordAsync(`RetailFlow POS ${pin}`, supervisor.supervisor_pin_hash);
    if (!valid) {
      await this.recordDenied(actor, action);
      assertRule(false, 'Không thể xác nhận PIN của quản lý.', 403, 'SUPERVISOR_PIN_INVALID');
    }
    const currentActor = await this.repos.users.findById(actor.id);
    const current = await this.repos.users.findById(supervisor.id);
    assertRule(current?.supervisor_pin_hash === supervisor.supervisor_pin_hash && current.token_version === supervisor.token_version &&
      current.status === 'ACTIVE' && current.role_code === 'MANAGER' && !current.must_change_password &&
      (current.is_hq || current.branch_id === currentBranch()) && currentActor?.status === 'ACTIVE' &&
      !currentActor.must_change_password && currentActor.token_version === actor.token_version,
      'Phiên xác nhận đã thay đổi.', 403);
    return { currentActor, current };
  }

  countPinAttempt(actor, login, supervisor) {
    const now = Date.now();
    for (const [key, value] of this.attempts) if (value.until <= now) this.attempts.delete(key);
    const keys = [`actor:${actor.id}`, `supervisor:${login}`];
    if (!supervisor) keys.pop();
    assertRule(keys.every((key) => (this.attempts.get(key)?.count ?? 0) < 5),
      'Quá nhiều lần thử PIN. Vui lòng thử lại sau.', 429, 'SUPERVISOR_PIN_RATE_LIMIT');
    for (const key of keys) {
      const current = this.attempts.get(key) || { until: now + PIN_WINDOW_MS, count: 0 };
      current.count += 1;
      this.attempts.set(key, current);
    }
  }

  recordDenied(actor, action) {
    withTransaction(this.db, () => {
        this.repos.posControl.addException({ type: 'OVERRIDE_DENIED', actorId: actor.id,
          shiftId: this.repos.shifts.findOpenByCashier(actor.id)?.id, action, createdAt: new Date().toISOString() });
        this.repos.auditLogs.append({ actor, action: 'SUPERVISOR_OVERRIDE_DENIED', entityType: 'POS', detail: action });
      });
  }

  listExceptions(actor, filters) {
    assertRule(['MANAGER', 'ADMIN'].includes(actor.role_code), 'Bạn không có quyền xem nhật ký ngoại lệ POS.', 403);
    const { type, actorId, from, to } = filters;
    assertRule(type === '' || POS_EXCEPTION_TYPES.has(type), 'Loại ngoại lệ không hợp lệ.', 400);
    assertRule([from, to].every((value) => !value || /^\d{4}-\d{2}-\d{2}$/.test(value)) && (!from || !to || from <= to),
      'Khoảng thời gian lọc không hợp lệ.', 400);
    return { items: this.repos.posControl.listExceptions({ type, actorId, from, to }) };
  }
}

module.exports = { PosControlService, consumeSupervisorOverride };
