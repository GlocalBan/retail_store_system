'use strict';
const { withTransaction } = require('../dal/database.js');
const { hashPasswordAsync } = require('./security.js');
const { sanitizeUser } = require('./authService.js');
const { ConflictException, NotFoundException, assertRule } = require('./errors.js');

const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,40}$/;
const PHONE_REGEX = /^$|^\+?[\d\s().-]{8,18}$/;
const EMAIL_REGEX = /^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeCsvCell(value) {
  let s = String(value ?? '');
  if (/^[=+@\-\t\r]/.test(s)) {
    s = "'" + s;
  }
  return '"' + s.replace(/"/g, '""') + '"';
}

function formatCsv(rows) {
  return '\uFEFF' + rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}

class StaffService {
  constructor(db, repos) {
    this.db = db;
    this.repos = repos;
  }

  listStaff(filters = {}) {
    const rows = this.repos.users.list(filters);
    return rows.map((row) => sanitizeUser(row));
  }

  exportStaffCsv(filters = {}) {
    const staff = this.listStaff(filters);
    const rows = [
      ['Mã NV', 'Họ và tên', 'Tên đăng nhập', 'Vai trò', 'Trạng thái', 'Điện thoại', 'Email', 'Đăng nhập gần nhất', 'Ngày tạo'],
      ...staff.map((u) => [
        u.id,
        u.fullName,
        u.username,
        u.roleDisplayName || u.role,
        u.status === 'ACTIVE' ? 'Đang hoạt động' : 'Bị khóa',
        u.phone || '',
        u.email || '',
        u.lastLoginAt || '',
        u.createdAt || '',
      ]),
    ];
    return formatCsv(rows);
  }

  listRoles() {
    return this.repos.roles.findAll();
  }

  async createStaff(actor, input) {
    const fullName = String(input.fullName || input.name || '').trim();
    const username = String(input.username || '').trim();
    const password = String(input.password || '');
    const roleCode = String(input.role || input.role_code || '').trim();
    const phone = String(input.phone || '').trim();
    const email = String(input.email || '').trim();
    const status = input.status === 'LOCKED' || input.active === false ? 'LOCKED' : 'ACTIVE';
    const mustChangePassword = Boolean(input.mustChangePassword || input.must_change_password);

    assertRule(fullName.length >= 2 && fullName.length <= 150, 'Họ và tên nhân viên phải từ 2 đến 150 ký tự.', 400);
    assertRule(
      USERNAME_REGEX.test(username),
      'Tên đăng nhập gồm 3–40 ký tự chữ, số hoặc (_ . -), không dấu và không khoảng trắng.',
      400,
    );
    assertRule(password.length >= 6 && password.length <= 100, 'Mật khẩu phải từ 6 đến 100 ký tự.', 400);
    assertRule(PHONE_REGEX.test(phone), 'Số điện thoại không đúng định dạng hợp lệ.', 400);
    assertRule(EMAIL_REGEX.test(email), 'Email không đúng định dạng hợp lệ.', 400);

    const role = this.repos.roles.findByCode(roleCode);
    assertRule(Boolean(role), 'Vai trò được chọn không tồn tại trong hệ thống.', 400);

    // F-06: Chặn Admin tạo tài khoản vận hành (Manager/Cashier/Warehouse) trùng SĐT hoặc Email cá nhân của Admin
    if (actor && actor.role_code === 'ADMIN' && roleCode !== 'ADMIN') {
      const normPhone = (v) => String(v || '').replace(/\D+/g, '');
      const actorPhone = normPhone(actor.phone);
      const targetPhone = normPhone(phone);
      const actorEmail = String(actor.email || '').trim().toLowerCase();
      const targetEmail = email.toLowerCase();
      if ((actorPhone.length >= 6 && actorPhone === targetPhone) || (actorEmail && actorEmail === targetEmail)) {
        this.repos.auditLogs?.append({
          actor,
          action: 'SECURITY_BLOCKED',
          entityType: 'User',
          entityId: username,
          detail: `Chặn Quản trị viên ${actor.username} tạo tài khoản vận hành (${roleCode}) trùng thông tin liên hệ cá nhân (F-06 SoD).`,
        });
        assertRule(
          false,
          'Nguyên tắc tách bạch nhiệm vụ (SoD): Quản trị viên không được tạo tài khoản vận hành trùng SĐT hoặc Email cá nhân của mình.',
          403,
        );
      }
    }

    const dup = this.repos.users.findByUsername(username);
    if (dup) {
      throw new ConflictException(`Tên đăng nhập "${username}" đã tồn tại trong hệ thống.`);
    }

    const supplierId = String(input.supplierId || input.supplier_id || '').trim() || null;
    if (roleCode === 'SUPPLIER') {
      assertRule(Boolean(supplierId), 'Tài khoản vai trò Nhà cung cấp bắt buộc gắn với một Nhà cung cấp.', 400);
      const supplier = this.repos.suppliers.findById(supplierId);
      assertRule(Boolean(supplier), `Nhà cung cấp mã "${supplierId}" không tồn tại trong hệ thống.`, 400);
    }

    const passwordHash = await hashPasswordAsync(password);
    const created = withTransaction(this.db, () => {
      const record = this.repos.users.create({
        username,
        password_hash: passwordHash,
        full_name: fullName,
        email,
        phone,
        role_code: roleCode,
        supplier_id: roleCode === 'SUPPLIER' ? supplierId : null,
        status,
        must_change_password: mustChangePassword ? 1 : 0,
      });
      this.repos.auditLogs.append({
        actor,
        action: 'STAFF_CREATE',
        entityType: 'User',
        entityId: record.id,
        detail: `Tạo tài khoản nhân viên ${record.full_name} (${record.username}) với vai trò ${role.display_name}.`,
        after: { id: record.id, username: record.username, role: record.role_code, status: record.status },
      });
      return record;
    });

    return sanitizeUser(created);
  }

  async updateStaff(actor, id, input) {
    const existing = this.repos.users.findById(id);
    if (!existing) {
      throw new NotFoundException('Không tìm thấy tài khoản nhân viên cần cập nhật.');
    }

    const fullName = String(input.fullName || input.name || existing.full_name).trim();
    const roleCode = String(input.role || input.role_code || existing.role_code).trim();
    const phone = input.phone !== undefined ? String(input.phone).trim() : existing.phone;
    const email = input.email !== undefined ? String(input.email).trim() : existing.email;
    const nextStatus =
      input.status !== undefined
        ? String(input.status).trim()
        : input.active !== undefined
          ? input.active
            ? 'ACTIVE'
            : 'LOCKED'
          : existing.status;

    assertRule(fullName.length >= 2 && fullName.length <= 150, 'Họ và tên nhân viên phải từ 2 đến 150 ký tự.', 400);
    assertRule(['ACTIVE', 'LOCKED'].includes(nextStatus), 'Trạng thái tài khoản chỉ chấp nhận ACTIVE hoặc LOCKED.', 400);
    assertRule(PHONE_REGEX.test(phone), 'Số điện thoại không đúng định dạng hợp lệ.', 400);
    assertRule(EMAIL_REGEX.test(email), 'Email không đúng định dạng hợp lệ.', 400);

    const role = this.repos.roles.findByCode(roleCode);
    assertRule(Boolean(role), 'Vai trò được chọn không tồn tại trong hệ thống.', 400);

    // Protect current logged-in Admin from self-lock or self-demote
    if (existing.id === actor.id) {
      assertRule(nextStatus === 'ACTIVE', 'Không thể tự khóa tài khoản Quản trị viên đang đăng nhập.', 400);
      assertRule(roleCode === 'ADMIN', 'Không thể tự hạ quyền tài khoản Quản trị viên đang đăng nhập.', 400);
    }

    // F-06: Chặn Admin gán thông tin liên hệ cá nhân của mình cho tài khoản vận hành khác
    if (actor && existing.id !== actor.id && actor.role_code === 'ADMIN' && roleCode !== 'ADMIN') {
      const normPhone = (v) => String(v || '').replace(/\D+/g, '');
      const actorPhone = normPhone(actor.phone);
      const targetPhone = normPhone(phone);
      const actorEmail = String(actor.email || '').trim().toLowerCase();
      const targetEmail = email.toLowerCase();
      if ((actorPhone.length >= 6 && actorPhone === targetPhone) || (actorEmail && actorEmail === targetEmail)) {
        this.repos.auditLogs?.append({
          actor,
          action: 'SECURITY_BLOCKED',
          entityType: 'User',
          entityId: existing.id,
          detail: `Chặn Quản trị viên ${actor.username} cập nhật tài khoản vận hành ${existing.username} (${roleCode}) trùng thông tin liên hệ cá nhân (F-06 SoD).`,
        });
        assertRule(
          false,
          'Nguyên tắc tách bạch nhiệm vụ (SoD): Quản trị viên không được gán SĐT hoặc Email cá nhân của mình cho tài khoản vận hành.',
          403,
        );
      }
    }

    // Ensure at least one ACTIVE Admin always remains
    if (existing.role_code === 'ADMIN' && (nextStatus !== 'ACTIVE' || roleCode !== 'ADMIN')) {
      const otherAdmins = this.repos.users.countActiveAdmins(existing.id);
      assertRule(otherAdmins > 0, 'Hệ thống bắt buộc phải giữ ít nhất một Quản trị viên (Admin) đang hoạt động.', 400);
    }

    const supplierId =
      input.supplierId !== undefined || input.supplier_id !== undefined
        ? String(input.supplierId ?? input.supplier_id ?? '').trim() || null
        : existing.supplier_id || null;
    if (roleCode === 'SUPPLIER') {
      assertRule(Boolean(supplierId), 'Tài khoản vai trò Nhà cung cấp bắt buộc gắn với một Nhà cung cấp.', 400);
      const supplier = this.repos.suppliers.findById(supplierId);
      assertRule(Boolean(supplier), `Nhà cung cấp mã "${supplierId}" không tồn tại trong hệ thống.`, 400);
    }
    const updateFields = {
      full_name: fullName,
      email,
      phone,
      role_code: roleCode,
      supplier_id: roleCode === 'SUPPLIER' ? supplierId : null,
      status: nextStatus,
    };

    if (input.mustChangePassword !== undefined || input.must_change_password !== undefined) {
      const rawFlag = input.mustChangePassword !== undefined ? input.mustChangePassword : input.must_change_password;
      updateFields.must_change_password = rawFlag ? 1 : 0;
    }

    const newPassword = typeof input.password === 'string' ? input.password : '';
    if (newPassword.length > 0) {
      assertRule(newPassword.length >= 6 && newPassword.length <= 100, 'Mật khẩu mới phải từ 6 đến 100 ký tự.', 400);
      updateFields.password_hash = await hashPasswordAsync(newPassword);
      // F-06: Khi Admin đặt lại mật khẩu của nhân sự khác mà không chỉ định cờ rõ ràng, bắt buộc đổi mật khẩu ở lần đăng nhập đầu
      if (
        actor &&
        existing.id !== actor.id &&
        input.mustChangePassword === undefined &&
        input.must_change_password === undefined
      ) {
        updateFields.must_change_password = 1;
      }
    }

    const shouldRevokeSessions =
      newPassword.length > 0 ||
      existing.role_code !== roleCode ||
      nextStatus === 'LOCKED' ||
      (roleCode === 'SUPPLIER' && existing.supplier_id !== supplierId);
    if (shouldRevokeSessions) {
      updateFields.token_version = Number(existing.token_version || 1) + 1;
    }

    const updated = withTransaction(this.db, () => {
      const rec = this.repos.users.update(existing.id, updateFields);
      const changes = [];
      if (existing.role_code !== rec.role_code) changes.push(`vai trò ${existing.role_code} → ${rec.role_code}`);
      if (existing.status !== rec.status) changes.push(`trạng thái ${existing.status} → ${rec.status}`);
      if (newPassword) changes.push('đặt lại mật khẩu');
      if (existing.full_name !== rec.full_name) changes.push(`tên "${rec.full_name}"`);

      const auditAction =
        existing.status !== rec.status
          ? rec.status === 'LOCKED'
            ? 'STAFF_LOCK'
            : 'STAFF_UNLOCK'
          : newPassword && existing.id !== actor?.id
            ? 'STAFF_PASSWORD_RESET'
            : 'STAFF_UPDATE';

      this.repos.auditLogs.append({
        actor,
        action: auditAction,
        entityType: 'User',
        entityId: rec.id,
        detail: `Cập nhật nhân viên ${rec.full_name} (${rec.username})${changes.length ? `: ${changes.join(', ')}` : ''}.`,
        before: { fullName: existing.full_name, role: existing.role_code, status: existing.status },
        after: { fullName: rec.full_name, role: rec.role_code, status: rec.status },
      });
      return rec;
    });

    return sanitizeUser(updated);
  }

  setStaffStatus(actor, id, targetStatus) {
    assertRule(['ACTIVE', 'LOCKED'].includes(targetStatus), 'Trạng thái phải là ACTIVE hoặc LOCKED.', 400);
    return this.updateStaff(actor, id, { status: targetStatus });
  }
}

module.exports = { StaffService, escapeCsvCell, formatCsv };
