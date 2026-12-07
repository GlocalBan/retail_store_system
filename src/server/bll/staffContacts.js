'use strict';

const { ForbiddenException } = require('./errors.js');

const normalizePhone = (value) => String(value || '').replace(/\D/g, '').replace(/^84(?=\d{9}$)/, '0');
const normalizeEmail = (value) => String(value || '').trim().toLowerCase();

function assertSeparatedStaffContact(repos, actor, { roleCode, phone, email, id, entityId = id }) {
  const candidatePhone = normalizePhone(phone);
  const candidateEmail = normalizeEmail(email);
  if (!candidatePhone && !candidateEmail) return;

  const isAdmin = roleCode === 'ADMIN';
  const candidates = isAdmin ? repos.users.list() : repos.users.list({ role: 'ADMIN' });
  const shared = candidates.some((user) =>
    user.id !== id && (user.role_code === 'ADMIN') !== isAdmin &&
    ((candidatePhone.length >= 6 && normalizePhone(user.phone) === candidatePhone) ||
      (candidateEmail && normalizeEmail(user.email) === candidateEmail)),
  );
  if (!shared) return;

  repos.auditLogs.append({
    actor,
    action: 'SECURITY_BLOCKED',
    entityType: 'User',
    entityId,
    detail: 'Chặn dùng chung số điện thoại hoặc email giữa tài khoản quản trị và tài khoản vận hành.',
  });
  throw new ForbiddenException('Tài khoản quản trị và tài khoản vận hành phải dùng thông tin liên hệ riêng.');
}

module.exports = { assertSeparatedStaffContact };
