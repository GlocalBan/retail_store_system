'use strict';

const { withTransaction } = require('../dal/dbAdapter.js');
const { DEFAULT_BRANCH } = require('../dal/branchScope.js');
const { assertRule } = require('./errors.js');

const HQ_ROLES = new Set(['ADMIN', 'MANAGER']);

function hasHeadquartersAccess(user) {
  return Boolean(user.is_hq) && HQ_ROLES.has(user.role_code);
}

class BranchService {
  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
  }

  context(actor, requestedBranch, requestedRegister) {
    const assignedBranch = actor.branch_id || DEFAULT_BRANCH;
    const branchId = String(requestedBranch || assignedBranch).trim();
    const canSwitch = hasHeadquartersAccess(actor);
    assertRule(branchId === assignedBranch || canSwitch, 'Tài khoản chỉ được sử dụng chi nhánh được phân công.', 403, 'BRANCH_ACCESS_DENIED');
    const branch = this.repos.branches.findActive(branchId);
    assertRule(branch, 'Chi nhánh không tồn tại hoặc đã ngừng hoạt động.', 403, 'BRANCH_ACCESS_DENIED');
    const registers = this.repos.branches.listRegisters(branchId);
    const register = requestedRegister
      ? registers.find((item) => item.id === requestedRegister)
      : registers.find((item) => item.code === 'POS-01') || registers[0];
    assertRule(register, 'Quầy thu ngân không hoạt động tại chi nhánh đã chọn.', 403, 'REGISTER_ACCESS_DENIED');
    return { branchId, branchCode: branch.code, registerId: register.id, registerCode: register.code,
      canSwitch, branches: canSwitch ? this.repos.branches.listActive() : [branch], registers };
  }

  createBranch(actor, input) {
    this.requireHeadquartersAdmin(actor);
    const code = String(input?.code || '').trim().toUpperCase();
    const name = String(input?.name || '').trim();
    const address = String(input?.address || '').trim();
    assertRule(/^CN[A-Z0-9]{2,10}$/.test(code) && code !== 'CN001' && name.length >= 2 && name.length <= 100 && address.length <= 200,
      'Mã và tên chi nhánh không hợp lệ.', 400);
    return withTransaction(this.db, () => {
      assertRule(!this.repos.branches.findActive(code), 'Mã chi nhánh đã được sử dụng.', 409);
      const branch = this.repos.branches.createBranch(code, name, address, new Date().toISOString());
      this.repos.auditLogs.append({ actor, action: 'BRANCH_CREATE', entityType: 'Branch', entityId: branch.id, after: branch });
      return branch;
    });
  }

  createRegister(actor, branchId, input) {
    this.requireHeadquartersAdmin(actor);
    const code = String(input?.code || '').trim().toUpperCase();
    const name = String(input?.name || '').trim();
    assertRule(/^POS-[A-Z0-9]{2,12}$/.test(code) && name.length >= 2 && name.length <= 100, 'Mã và tên quầy không hợp lệ.', 400);
    return withTransaction(this.db, () => {
      assertRule(this.repos.branches.findActive(branchId), 'Chi nhánh không hoạt động.', 400);
      assertRule(!this.repos.branches.listRegisters(branchId).some((register) => register.code === code), 'Mã quầy đã được sử dụng.', 409);
      const register = this.repos.branches.createRegister(branchId, code, name);
      this.repos.auditLogs.append({ actor, action: 'REGISTER_CREATE', entityType: 'Register', entityId: register.id, after: register });
      return register;
    });
  }

  assignStaff(actor, userId, input) {
    return require('../dal/transactionSteps').runSqliteSteps(this.db, () => this.assignSteps(actor, userId, input));
  }

  *assignSteps(actor, userId, input) {
    this.requireHeadquartersAdmin(actor);
    assertRule(userId !== actor.id, 'Quản trị viên không được tự thay đổi phạm vi truy cập.', 403);
    const branchId = String(input?.branchId || '').trim();
    const isHq = input?.isHq === true;
    const user = yield this.repos.users.findById(userId);
    assertRule(user && (yield this.repos.branches.findActive(branchId)), 'Nhân viên hoặc chi nhánh không tồn tại.', 404);
    assertRule(!isHq || HQ_ROLES.has(user.role_code), 'Vai trò này không được phép truy cập nhiều chi nhánh.', 403);
    assertRule(!(yield this.repos.shifts.findOpenAnywhere(userId)), 'Cần chốt ca của nhân viên trước khi đổi chi nhánh.', 409);
    yield this.repos.branches.assignUser(userId, branchId, isHq);
    yield this.repos.auditLogs.append({ actor, action: 'STAFF_BRANCH_ASSIGN', entityType: 'User', entityId: userId,
      before: { branchId: user.branch_id, isHq: Boolean(user.is_hq) }, after: { branchId, isHq } });
    return { branchId, isHq };
  }

  requireHeadquartersAdmin(actor) {
    assertRule(actor.role_code === 'ADMIN' && hasHeadquartersAccess(actor), 'Chỉ quản trị viên trụ sở được cấu hình chi nhánh.', 403);
  }
}

module.exports = { BranchService, hasHeadquartersAccess };
