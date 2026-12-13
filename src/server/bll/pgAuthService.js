'use strict';
const { signToken, verifyPasswordAsync, hashPasswordAsync } = require('./security');
const {
  sanitizeUser,
  validatePasswordChange,
  validateProfileFields,
  profileValues,
  DUMMY_PASSWORD_HASH,
} = require('./authService');
const {
  NghiepVuException,
  UnauthorizedException,
  ForbiddenException,
  assertRule,
} = require('./errors');
const { hasHeadquartersAccess } = require('./branchService');
const { withBranchScope } = require('../dal/pgBranchScope');
const repo = require('../dal/pgAuthRepository');
const { SystemService } = require('./systemService');
const guest = { id: null, username: 'anonymous', role_code: 'GUEST', full_name: 'anonymous' };
const denied = () => new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không chính xác.');

async function view(tx, id, issue = false) {
  const { row, permissions } = await repo.profile(tx, id);
  const user = sanitizeUser(row, permissions);
  if (!issue) return { user };
  const { token, exp } = signToken({
    sub: id,
    username: user.username,
    role: user.role,
    tv: Number(row.token_version),
  });
  return { token, expiresAt: new Date(exp * 1000).toISOString(), user };
}

class PgAuthService {
  constructor(db, guards, limiter) {
    this.db = db;
    this.guards = guards;
    this.limiter = limiter;
  }
  async storeConfig(tx) {
    return new SystemService(this.db, {}).pgStoreConfig({ thamSo: await repo.settings(tx) });
  }
  async context(tx, user, req, branchId) {
    const { branch, registers, registerId } = await this.guards.resolveRegister(tx, req, branchId);
    const canSwitch = hasHeadquartersAccess(user);
    const branches = canSwitch
      ? await repo.branches(tx)
      : [{ id: branch.id, code: branch.code, name: branch.name }];
    return {
      branchId,
      branchCode: branch.code,
      registerId,
      registerCode: registers.find((r) => r.id === registerId).code,
      canSwitch,
      branches,
      registers,
    };
  }
  async limit(ip, key, user, change = false) {
    const status = this.limiter.check(ip, key);
    if (status.allowed) return;
    await repo
      .audit(this.db, user || guest, 'AUTH_RATE_LIMITED', 'Chặn yêu cầu vượt ngưỡng.')
      .catch(() => {});
    const { retryAfterSeconds } = status;
    const err = new NghiepVuException(
      (change ? 'Đổi mật khẩu' : 'Đăng nhập') +
        ' sai quá nhiều lần. Vui lòng thử lại sau ' +
        retryAfterSeconds +
        ' giây.',
      429,
      'TOO_MANY_REQUESTS',
      { retryAfterSeconds },
    );
    err.headers = { 'Retry-After': String(retryAfterSeconds) };
    throw err;
  }
  async login(body, ip) {
    const username = String(body.username || '').trim(),
      password = String(body.password || '');
    await this.limit(ip, username);
    assertRule(username && password, 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.', 400);
    const candidate = await repo.lookup(this.db, username);
    const ok = await verifyPasswordAsync(password, candidate?.password_hash ?? DUMMY_PASSWORD_HASH);
    try {
      if (!candidate || !ok) throw denied();
      const result = await withBranchScope(
        this.db,
        { branchId: candidate.branch_id },
        async (tx) => {
          const user = await repo.credentials(tx, candidate.id, true);
          if (
            !user ||
            user.password_hash !== candidate.password_hash ||
            user.username !== candidate.username
          )
            throw denied();
          if (user.status !== 'ACTIVE')
            throw new UnauthorizedException(
              'Tài khoản của bạn đã bị khóa. Vui lòng liên hệ Quản trị viên.',
            );
          const branchContext = await this.context(tx, user, { headers: {} }, user.branch_id);
          await repo.markLogin(tx, user);
          return { ...(await view(tx, user.id, true)), branchContext };
        },
      );
      this.limiter.reset(ip, username);
      return result;
    } catch (err) {
      if (err.statusCode === 401) {
        this.limiter.recordFailure(ip, username);
        await repo
          .audit(this.db, candidate || guest, 'AUTH_LOGIN_FAILED', 'Đăng nhập thất bại.')
          .catch(() => {});
      }
      throw err;
    }
  }
  scoped(req, payload, op, work) {
    const allowMustChangePassword = ['me', 'change', 'logout'].includes(op);
    return this.db.transaction(async (tx) => {
      const { user, branchId } = await this.guards.authorizePg(tx, req, payload, null, {
        allowMustChangePassword,
      });
      const scope = await withBranchScope(this.db, { tx, branchId }, (t) =>
        this.context(t, user, req, branchId),
      );
      // A switched HQ register must never redirect a personal write to that branch.
      return withBranchScope(this.db, { tx, branchId: user.branch_id }, (t) =>
        work(t, user, scope),
      );
    });
  }
  async change(req, payload, body, ip) {
    const current = await this.scoped(req, payload, 'change', (tx, u) =>
      repo.credentials(tx, u.id),
    );
    const key = current.username + '::change-password';
    await this.limit(ip, key, current, true);
    validatePasswordChange(body);
    if (!(await verifyPasswordAsync(body.currentPassword, current.password_hash))) {
      this.limiter.recordFailure(ip, key);
      throw new NghiepVuException('Mật khẩu hiện tại không chính xác.', 400, 'INVALID_PASSWORD');
    }
    const hash = await hashPasswordAsync(body.newPassword);
    const result = await this.scoped(req, payload, 'change', async (tx, user) => {
      const locked = await repo.credentials(tx, user.id, true);
      if (
        !locked ||
        locked.status !== 'ACTIVE' ||
        locked.password_hash !== current.password_hash ||
        locked.token_version !== current.token_version
      )
        throw new UnauthorizedException();
      await repo.updatePassword(tx, user, hash);
      return { message: 'Đổi mật khẩu thành công.', ...(await view(tx, user.id, true)) };
    });
    this.limiter.reset(ip, key);
    return result;
  }
  async session(req, payload, op, body) {
    const result = await this.scoped(req, payload, op, async (tx, user, branchContext) => {
      if (op === 'context') return { item: branchContext };
      if (op === 'logout') {
        await repo.revoke(tx, user, payload);
        return { message: 'Đã đăng xuất thành công.' };
      }
      if (op === 'me')
        return {
          ...(await view(tx, user.id)),
          branchContext,
          storeConfig: await this.storeConfig(tx),
        };
      validateProfileFields(body);
      const existing = await repo.credentials(tx, user.id, true);
      if (
        !existing ||
        existing.status !== 'ACTIVE' ||
        existing.token_version !== user.token_version
      )
        throw new UnauthorizedException();
      const values = profileValues(existing, body);
      if (
        (values.phone !== existing.phone || values.email !== existing.email) &&
        (await repo.sharedContact(this.db, tx, user, values.phone, values.email))
      ) {
        await repo.audit(
          tx,
          user,
          'SECURITY_BLOCKED',
          'Chặn chia sẻ thông tin liên hệ với quản trị viên.',
        );
        return { blocked: true };
      }
      await repo.saveProfile(tx, existing, values);
      return view(tx, user.id);
    });
    if (result.blocked)
      throw new ForbiddenException(
        'Tài khoản quản trị và tài khoản vận hành phải dùng thông tin liên hệ riêng.',
      );
    return result;
  }
}
module.exports = { PgAuthService };
