'use strict';
const { withBranchScope } = require('./pgBranchScope');
const { writeAudit } = require('./pgPosLedger');

const fields = `u.id,u.username,u.full_name,u.email,u.phone,u.role_code,u.supplier_id,
 u.branch_id,u.is_hq,u.status,u.must_change_password,u.last_login_at,u.created_at,
 u.updated_at,u.token_version,r.display_name AS role_display_name,r.short_name AS role_short_name`;

function lookup(db, username) {
  return withBranchScope(db, { global: true }, (tx) =>
    tx.queryOne(
      `SELECT u.id,u.password_hash,u.branch_id,u.role_code,u.full_name,u.username
     FROM users u WHERE lower(u.username)=lower($1)`,
      [username],
    ),
  );
}

function credentials(tx, id, lock = false) {
  return tx.queryOne(
    `SELECT ${fields},u.password_hash FROM users u JOIN roles r ON r.code=u.role_code
    WHERE u.id=$1` + (lock ? ' FOR UPDATE OF u' : ''),
    [id],
  );
}
async function profile(tx, id) {
  const row = await tx.queryOne(
    `SELECT ${fields} FROM users u JOIN roles r ON r.code=u.role_code WHERE u.id=$1`,
    [id],
  );
  const permissions = await tx.queryMany(
    'SELECT permission_code FROM role_permissions WHERE role_code=$1 ORDER BY permission_code',
    [row.role_code],
  );
  return { row, permissions: permissions.map((p) => p.permission_code) };
}

function audit(tx, actor, action, detail, changes = {}) {
  return writeAudit(tx, {
    actor,
    action,
    entityType: 'User',
    entityId: actor.id ?? 'anonymous',
    detail,
    ...changes,
  });
}

// Keep the cross-branch contact check inside an authenticated, predicate-only lookup.
// Never return another employee's contact data to the caller.
async function sharedContact(db, tx, user, phone, email) {
  await tx.queryOne('SELECT pg_advisory_xact_lock(721904,1)');
  return withBranchScope(db, { global: true, tx }, async (scoped) =>
    Boolean(
      await scoped.queryOne(
        `WITH candidates AS (
      SELECT lower(trim(email)) AS mail,regexp_replace(phone,'[^0-9]','','g') AS digits
      FROM users WHERE id<>$1 AND (role_code='ADMIN')<>$2::boolean
    ) SELECT 1 FROM candidates WHERE ($3<>'' AND mail=$3) OR
    (length($4)>=6 AND CASE WHEN digits ~ '^84[0-9]{9}$' THEN '0'||substring(digits FROM 3) ELSE digits END=$4)
    LIMIT 1`,
        [
          user.id,
          user.role_code === 'ADMIN',
          email.trim().toLowerCase(),
          phone.replace(/\D/g, '').replace(/^84(?=\d{9}$)/, '0'),
        ],
      ),
    ),
  );
}
async function saveProfile(tx, user, values) {
  const { fullName, phone, email } = values;
  await tx.execute('UPDATE users SET full_name=$2,phone=$3,email=$4,updated_at=now() WHERE id=$1', [
    user.id,
    fullName,
    phone,
    email,
  ]);
  await audit(tx, user, 'AUTH_UPDATE_PROFILE', 'Cập nhật hồ sơ cá nhân.', {
    before: { fullName: user.full_name, phone: user.phone, email: user.email },
    after: values,
  });
}
async function revoke(tx, user, payload) {
  if (!payload.jti) return;
  await tx.execute(
    `INSERT INTO revoked_tokens(jti,user_id,revoked_at,expires_at)
    VALUES($1,$2,now(),to_timestamp($3)) ON CONFLICT(jti) DO NOTHING`,
    [payload.jti, user.id, payload.exp],
  );
  await audit(tx, user, 'AUTH_LOGOUT', 'Đăng xuất khỏi hệ thống.');
}
async function updatePassword(tx, user, hash) {
  await tx.execute(
    `UPDATE users SET password_hash=$2,token_version=token_version+1,
    must_change_password=false,updated_at=now() WHERE id=$1`,
    [user.id, hash],
  );
  await audit(tx, user, 'AUTH_CHANGE_PASSWORD', 'Đổi mật khẩu và thu hồi các phiên cũ.');
}
async function markLogin(tx, user) {
  await tx.execute('UPDATE users SET last_login_at=now(),updated_at=now() WHERE id=$1', [user.id]);
  await audit(tx, user, 'AUTH_LOGIN', 'Đăng nhập hệ thống thành công.');
}
const branches = (tx) =>
  tx.queryMany("SELECT id,code,name FROM branches WHERE status='HoatDong' ORDER BY id");
const settings = (tx) => tx.queryMany('SELECT ma_tham_so,kieu_du_lieu,gia_tri FROM tham_so');
module.exports = {
  lookup,
  credentials,
  profile,
  audit,
  sharedContact,
  saveProfile,
  revoke,
  updatePassword,
  markLogin,
  branches,
  settings,
};
