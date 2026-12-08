'use strict';
const crypto = require('node:crypto');

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const MIN_PRODUCTION_SECRET_LEN = 32;
const OLD_JWT_PLACEHOLDER = 'change-this-secret-to-at-least-32-random-chars-in-production';
const JWT_PLACEHOLDER_TOKEN = /(?:^|[^a-z0-9])(?:change[-_ ]?me|replace[-_ ]?with|your[-_ ]?secret|example|placeholder|default|secret[-_ ]?key)(?=$|[^a-z0-9])/i;
const DEV_FALLBACK_SECRET = 'retailflow-ood-841111-dev-fallback-secret-key';
const DEFAULT_TTL_SEC = Number(process.env.JWT_EXPIRES_SECONDS || 28800); // 8 hours

let warnedDevFallback = false;

function resolveJwtSecret(env = process.env, { warn = true } = {}) {
  const nodeEnv = String(env.NODE_ENV || 'development').trim().toLowerCase();
  const rawSecret = typeof env.JWT_SECRET === 'string' ? env.JWT_SECRET.trim() : '';

  if (nodeEnv === 'production') {
    if (!rawSecret || rawSecret.length < MIN_PRODUCTION_SECRET_LEN) {
      throw new Error(
        `[Security] Biến môi trường JWT_SECRET là bắt buộc ở môi trường production và phải dài tối thiểu ${MIN_PRODUCTION_SECRET_LEN} ký tự.`,
      );
    }
    const normalized = rawSecret.toLowerCase();
    if (normalized === OLD_JWT_PLACEHOLDER || JWT_PLACEHOLDER_TOKEN.test(rawSecret) || /^(.)\1+$/su.test(normalized)) {
      throw new Error('[Security] JWT_SECRET ở môi trường production phải là khóa ngẫu nhiên riêng, không dùng giá trị mẫu hoặc chuỗi lặp.');
    }
    return rawSecret;
  }

  if (rawSecret.length >= MIN_PRODUCTION_SECRET_LEN) {
    return rawSecret;
  }

  if (warn && !warnedDevFallback) {
    warnedDevFallback = true;
    const reason = rawSecret
      ? `JWT_SECRET hiện tại chỉ có ${rawSecret.length} ký tự (< ${MIN_PRODUCTION_SECRET_LEN})`
      : 'chưa cấu hình JWT_SECRET';
    console.warn(
      `[RetailFlow Security Warning] Đang chạy ở môi trường "${nodeEnv}" (${reason}). Sử dụng khóa fallback chỉ dành cho development/test; BẮT BUỘC đặt JWT_SECRET >= ${MIN_PRODUCTION_SECRET_LEN} ký tự khi triển khai production.`,
    );
  }
  return rawSecret || DEV_FALLBACK_SECRET;
}

// Fail-fast khi khởi động ở môi trường production nếu thiếu/yếu JWT_SECRET
if (String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
  resolveJwtSecret(process.env, { warn: false });
}

function hashPassword(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 6) {
    throw new Error('Mật khẩu phải có ít nhất 6 ký tự.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  try {
    const derived = crypto.scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hashPasswordAsync(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 6) {
    return Promise.reject(new Error('Mật khẩu phải có ít nhất 6 ký tự.'));
  }
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS, (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt}$${derived.toString('hex')}`);
    });
  });
}

function verifyPasswordAsync(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') {
    return Promise.resolve(false);
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return Promise.resolve(false);
  const [, salt, hexHash] = parts;
  return new Promise((resolve) => {
    crypto.scrypt(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS, (err, derived) => {
      if (err) return resolve(false);
      try {
        const expected = Buffer.from(hexHash, 'hex');
        if (derived.length !== expected.length) return resolve(false);
        resolve(crypto.timingSafeEqual(derived, expected));
      } catch {
        resolve(false);
      }
    });
  });
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signToken(payload, secret, ttlSeconds = DEFAULT_TTL_SEC) {
  const signingSecret = secret !== undefined ? secret : resolveJwtSecret(process.env);
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = {
    ...payload,
    jti: crypto.randomUUID(),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', signingSecret)
    .update(signingInput)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return {
    token: `${signingInput}.${signature}`,
    jti: body.jti,
    exp: body.exp,
  };
}

function verifyToken(token, secret) {
  if (typeof token !== 'string') return null;
  const signingSecret = secret !== undefined ? secret : resolveJwtSecret(process.env);
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, signature] = parts;
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = crypto
    .createHmac('sha256', signingSecret)
    .update(signingInput)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader));
    if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) return null;
    if (payload.iat !== undefined && !Number.isFinite(payload.iat)) return null;
    return payload;
  } catch {
    return null;
  }
}

module.exports = {
  hashPassword,
  verifyPassword,
  hashPasswordAsync,
  verifyPasswordAsync,
  signToken,
  verifyToken,
  resolveJwtSecret,
  MIN_PRODUCTION_SECRET_LEN,
};
