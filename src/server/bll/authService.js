'use strict';
const { withTransaction } = require('../dal/database.js');
const { hashPassword, hashPasswordAsync, verifyPasswordAsync, signToken } = require('./security.js');
const { NghiepVuException, UnauthorizedException, ForbiddenException, assertRule } = require('./errors.js');

const { assertSeparatedStaffContact } = require('./staffContacts.js');

const DUMMY_PASSWORD_HASH = hashPassword('__retailflow_dummy_timing_pad__');

const PROFILE_PHONE_REGEX = /^$|^\+?[\d\s().-]{8,18}$/;
const PROFILE_EMAIL_REGEX = /^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FORBIDDEN_PROFILE_FIELDS = new Set([
  'id',
  'username',
  'role',
  'role_code',
  'status',
  'active',
  'supplierId',
  'supplier_id',
  'password',
  'password_hash',
  'mustChangePassword',
  'must_change_password',
  'permissions',
]);

function sanitizeUser(userRow, permissions = []) {
  if (!userRow) return null;
  return {
    id: userRow.id,
    username: userRow.username,
    fullName: userRow.full_name,
    name: userRow.full_name,
    email: userRow.email || '',
    phone: userRow.phone || '',
    role: userRow.role_code,
    roleDisplayName: userRow.role_display_name || userRow.role_code,
    roleShortName: userRow.role_short_name || userRow.role_code,
    supplierId: userRow.supplier_id || null,
    branchId: userRow.branch_id || 'CN01',
    isHq: Boolean(userRow.is_hq) && ['ADMIN', 'MANAGER'].includes(userRow.role_code),
    status: userRow.status,
    active: userRow.status === 'ACTIVE',
    mustChangePassword: Boolean(userRow.must_change_password),
    lastLoginAt: userRow.last_login_at || null,
    createdAt: userRow.created_at,
    updatedAt: userRow.updated_at,
    permissions,
  };
}

function validatePasswordChange({ currentPassword, newPassword, confirmPassword }) {
  assertRule(typeof currentPassword === 'string' && currentPassword.length > 0, 'Vui lòng nhập mật khẩu hiện tại.', 400);
  assertRule(typeof newPassword === 'string' && newPassword.length >= 6, 'Mật khẩu mới phải có tối thiểu 6 ký tự.', 400);
  assertRule(newPassword.length <= 100, 'Mật khẩu mới không được vượt quá 100 ký tự.', 400);
  assertRule(newPassword !== currentPassword, 'Mật khẩu mới phải khác mật khẩu hiện tại.', 400);
  if (confirmPassword !== undefined) {
    assertRule(newPassword === confirmPassword, 'Xác nhận mật khẩu mới không khớp.', 400);
  }
}

function validateProfileFields(input) {
  assertRule(input && typeof input === 'object' && !Array.isArray(input), 'Dữ liệu hồ sơ không hợp lệ.', 400);
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_PROFILE_FIELDS.has(key)) {
      throw new ForbiddenException(
        `Không được phép tự thay đổi trường "${key}" qua chức năng cập nhật hồ sơ cá nhân.`,
      );
    }
  }
}

function profileValues(existing, input) {
  const rawName = input.fullName !== undefined ? input.fullName : input.name !== undefined ? input.name : existing.full_name;
  const fullName = String(rawName ?? '').trim();
  const phone = input.phone !== undefined ? String(input.phone ?? '').trim() : existing.phone || '';
  const email = input.email !== undefined ? String(input.email ?? '').trim() : existing.email || '';

  assertRule(fullName.length >= 2 && fullName.length <= 150, 'Họ và tên phải từ 2 đến 150 ký tự.', 400);
  assertRule(PROFILE_PHONE_REGEX.test(phone), 'Số điện thoại không đúng định dạng hợp lệ.', 400);
  assertRule(PROFILE_EMAIL_REGEX.test(email), 'Email không đúng định dạng hợp lệ.', 400);
  return { fullName, phone, email };
}

class AuthService {
  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
  }

  _logFailedLogin(username, reason, user = null) {
    try {
      this.repos.auditLogs?.append({
        actor: user || { id: null, username: String(username || '').slice(0, 64) || 'anonymous', role_code: 'GUEST' },
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'User',
        entityId: user?.id || String(username || '').slice(0, 64) || 'anonymous',
        detail: `Đăng nhập thất bại (${String(username || '').slice(0, 64) || 'unknown'}): ${reason}`,
      });
    } catch {
      // Never mask 401 if audit logging fails
    }
  }

  async login(username, password) {
    const cleanUsername = String(username || '').trim();
    const cleanPassword = String(password || '');
    assertRule(cleanUsername.length > 0 && cleanPassword.length > 0, 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.', 400);

    const user = this.repos.users.findByUsername(cleanUsername);
    if (!user) {
      // Equalize async scrypt verification time to prevent username enumeration side-channel without blocking event loop
      await verifyPasswordAsync(cleanPassword, DUMMY_PASSWORD_HASH);
      this._logFailedLogin(cleanUsername, 'Tài khoản không tồn tại');
      throw new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không chính xác.');
    }
    if (!(await verifyPasswordAsync(cleanPassword, user.password_hash))) {
      this._logFailedLogin(cleanUsername, 'Sai mật khẩu', user);
      throw new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không chính xác.');
    }
    if (user.status !== 'ACTIVE') {
      this._logFailedLogin(cleanUsername, 'Tài khoản đang bị khóa', user);
      throw new UnauthorizedException('Tài khoản của bạn đã bị khóa. Vui lòng liên hệ Quản trị viên.');
    }

    const permissions = this.repos.roles.getPermissionsForRole(user.role_code);
    const { token, exp } = signToken({
      sub: user.id,
      username: user.username,
      role: user.role_code,
      tv: Number(user.token_version || 1),
    });

    const updatedUser = withTransaction(this.db, () => {
      const updated = this.repos.users.update(user.id, { last_login_at: new Date().toISOString() });
      this.repos.auditLogs.append({
        actor: updated,
        action: 'AUTH_LOGIN',
        entityType: 'User',
        entityId: updated.id,
        detail: `Đăng nhập hệ thống thành công (${updated.username} · ${updated.role_short_name}).`,
      });
      return updated;
    });

    return {
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      user: sanitizeUser(updatedUser, permissions),
    };
  }

  getProfile(userId) {
    const user = this.repos.users.findById(userId);
    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị khóa.');
    }
    const permissions = this.repos.roles.getPermissionsForRole(user.role_code);
    return sanitizeUser(user, permissions);
  }

  updateOwnProfile(actor, input = {}) {
    validateProfileFields(input);
    const existing = this.repos.users.findById(actor.id);
    if (!existing || existing.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị khóa.');
    }

    const { fullName, phone, email } = profileValues(existing, input);
    if (phone !== existing.phone || email !== existing.email) {
      assertSeparatedStaffContact(this.repos, actor, { roleCode: existing.role_code, phone, email, id: existing.id });
    }
    const updated = withTransaction(this.db, () => {
      const rec = this.repos.users.update(existing.id, {
        full_name: fullName,
        email,
        phone,
      });
      this.repos.auditLogs.append({
        actor: rec,
        action: 'AUTH_UPDATE_PROFILE',
        entityType: 'User',
        entityId: rec.id,
        detail: `Nhân viên ${rec.full_name} (${rec.username}) cập nhật hồ sơ cá nhân.`,
        before: { fullName: existing.full_name, email: existing.email || '', phone: existing.phone || '' },
        after: { fullName: rec.full_name, email: rec.email || '', phone: rec.phone || '' },
      });
      return rec;
    });

    const permissions = this.repos.roles.getPermissionsForRole(updated.role_code);
    return sanitizeUser(updated, permissions);
  }

  async changePassword(actor, { currentPassword, newPassword, confirmPassword }) {
    validatePasswordChange({ currentPassword, newPassword, confirmPassword });

    const user = this.repos.users.findById(actor.id);
    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản không hợp lệ hoặc đã bị khóa.');
    }
    if (!(await verifyPasswordAsync(currentPassword, user.password_hash))) {
      throw new NghiepVuException('Mật khẩu hiện tại không chính xác.', 400, 'INVALID_PASSWORD');
    }

    const newPasswordHash = await hashPasswordAsync(newPassword);
    const nextTokenVersion = Number(user.token_version || 1) + 1;
    const updatedUser = withTransaction(this.db, () => {
      const rec = this.repos.users.update(user.id, {
        password_hash: newPasswordHash,
        must_change_password: 0,
        token_version: nextTokenVersion,
      });
      this.repos.auditLogs.append({
        actor: user,
        action: 'AUTH_CHANGE_PASSWORD',
        entityType: 'User',
        entityId: user.id,
        detail: `Nhân viên ${user.full_name} (${user.username}) đã đổi mật khẩu tài khoản và thu hồi các phiên đăng nhập cũ.`,
      });
      return rec;
    });

    const { token, exp } = signToken({
      sub: updatedUser.id,
      username: updatedUser.username,
      role: updatedUser.role_code,
      tv: nextTokenVersion,
    });
    const permissions = this.repos.roles.getPermissionsForRole(updatedUser.role_code);

    return {
      message: 'Đổi mật khẩu thành công.',
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      user: sanitizeUser(updatedUser, permissions),
    };
  }

  logout(actor, tokenPayload) {
    if (tokenPayload?.jti && actor?.id) {
      withTransaction(this.db, () => {
        this.repos.revokedTokens.revoke(tokenPayload.jti, actor.id, tokenPayload.exp);
        this.repos.auditLogs.append({
          actor,
          action: 'AUTH_LOGOUT',
          entityType: 'User',
          entityId: actor.id,
          detail: `Đăng xuất khỏi hệ thống (${actor.username}).`,
        });
      });
    }
    return { message: 'Đã đăng xuất thành công.' };
  }
}

module.exports = {
  AuthService,
  sanitizeUser,
  validatePasswordChange,
  validateProfileFields,
  profileValues,
  DUMMY_PASSWORD_HASH,
};
