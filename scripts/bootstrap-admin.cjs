'use strict';

const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');
const { bootstrapFirstAdmin, openDatabase } = require('../src/server/dal/database.js');
const { hashPassword } = require('../src/server/bll/security.js');

const usage = 'Dùng: node scripts/bootstrap-admin.cjs --db <file> --username <tên> --display-name <họ-tên>';
const commonPassword = /^(?:password|admin|retailflow|demo|default|changeme|change-me|123456|qwerty)[\d!@#$%._-]*$/i;

function readOptions() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      db: { type: 'string' },
      username: { type: 'string' },
      'display-name': { type: 'string' },
    } }));
  } catch {
    throw new Error(usage);
  }
  const dbPath = values.db?.trim();
  const username = values.username?.trim() || '';
  const displayName = values['display-name']?.trim() || '';
  if (!dbPath || dbPath === ':memory:' || !/^[a-zA-Z0-9_.-]{3,40}$/.test(username) ||
      displayName.length < 2 || displayName.length > 150) {
    throw new Error(usage);
  }
  return { dbPath, username, displayName };
}

function main() {
  if (String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'production') {
    throw new Error('Đặt NODE_ENV=production để khởi tạo quản trị viên.');
  }
  const { dbPath, username, displayName } = readOptions();
  if (process.stdin.isTTY) {
    throw new Error('Cấp mật khẩu qua stdin bằng một nguồn bảo mật.');
  }
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  const normalized = password.trim().toLowerCase();
  if (normalized.length < 12 || password.length > 100 || /[\r\n\0]/.test(password) ||
      commonPassword.test(normalized) || /^(.)\1+$/su.test(normalized) || normalized === username.toLowerCase()) {
    throw new Error('Mật khẩu bootstrap cần dài 12–100 ký tự và khác mật khẩu mẫu hoặc tên đăng nhập.');
  }
  const passwordHash = hashPassword(password);
  using db = openDatabase(dbPath);
  const created = bootstrapFirstAdmin(db, { username, displayName, passwordHash });
  console.log(created ? 'Đã tạo quản trị viên production.' : 'Đã có quản trị viên hoạt động. Bỏ qua bootstrap.');
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
