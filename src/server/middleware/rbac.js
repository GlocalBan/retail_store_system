'use strict';
const { verifyToken } = require('../bll/security.js');
const { NghiepVuException, UnauthorizedException, ForbiddenException } = require('../bll/errors.js');

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'",
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof NghiepVuException) {
    return sendJson(
      res,
      err.statusCode,
      {
        error: {
          code: err.code,
          message: err.message,
          details: err.details || undefined,
        },
      },
      err.headers || {},
    );
  }
  console.error('[RetailFlow API Error]', err);
  return sendJson(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Hệ thống gặp sự cố tạm thời. Vui lòng thử lại sau.',
    },
  });
}

const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeJsonReviver(key, value) {
  if (DANGEROUS_JSON_KEYS.has(key)) return undefined;
  return value;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new NghiepVuException('Dữ liệu gửi lên vượt quá giới hạn cho phép.', 413, 'PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw, sanitizeJsonReviver);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new NghiepVuException('Dữ liệu JSON gửi lên phải là một đối tượng (object).', 400, 'INVALID_JSON_OBJECT'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new NghiepVuException('Dữ liệu JSON gửi lên không hợp lệ.', 400, 'INVALID_JSON'));
      }
    });
    req.on('error', () => {
      reject(new NghiepVuException('Không thể đọc dữ liệu yêu cầu.', 400, 'READ_ERROR'));
    });
  });
}

function getClientIp(req) {
  const trustProxy = ['1', 'true'].includes(String(process.env.TRUST_PROXY || '').trim().toLowerCase());
  if (trustProxy) {
    const xff = req?.headers?.['x-forwarded-for'] || req?.headers?.['X-Forwarded-For'];
    if (typeof xff === 'string' && xff.trim()) {
      const first = xff
        .split(',')
        .map((s) => s.trim())
        .find(Boolean);
      if (first) return first;
    }
  }
  return String(req?.socket?.remoteAddress || 'unknown').trim() || 'unknown';
}

function createLoginRateLimiter(options = {}) {
  const maxFailedAttempts = Math.max(1, Number(options.maxFailedAttempts ?? 5));
  const ipMaxFailedAttempts = Math.max(maxFailedAttempts, Number(options.ipMaxFailedAttempts ?? maxFailedAttempts * 5));
  const accountMaxFailedAttempts = Math.max(
    maxFailedAttempts * 3,
    Number(options.accountMaxFailedAttempts ?? maxFailedAttempts * 3),
  );
  const windowMs = Math.max(1000, Number(options.windowMs ?? 15 * 60 * 1000));
  const lockMs = Math.max(1000, Number(options.lockMs ?? 5 * 60 * 1000));
  const maxKeys = Math.max(100, Number(options.maxKeys ?? 5000));

  const userBuckets = new Map();
  const ipBuckets = new Map();
  const accountBuckets = new Map();

  function pruneMap(map, now) {
    if (map.size <= maxKeys) return;
    for (const [k, entry] of map.entries()) {
      const activeTimestamps = entry.timestamps.filter((t) => now - t < windowMs);
      if (activeTimestamps.length === 0 && (!entry.lockedUntil || entry.lockedUntil <= now)) {
        map.delete(k);
      }
    }
    // F-08: Prefer evicting unlocked entries so attacker flooding cannot evict active lockouts
    if (map.size > maxKeys) {
      for (const [k, entry] of map.entries()) {
        if (map.size <= maxKeys) break;
        if (!entry.lockedUntil || entry.lockedUntil <= now) {
          map.delete(k);
        }
      }
    }
    while (map.size > maxKeys) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  function makeUserKey(ip, username) {
    const cleanUser = String(username || '').trim().toLowerCase();
    return `${ip}::${cleanUser || '_empty_'}`;
  }

  function makeAccountKey(username) {
    const cleanUser = String(username || '').trim().toLowerCase();
    return cleanUser ? `acct::${cleanUser}` : '';
  }

  function checkBucket(map, key, now) {
    const entry = map.get(key);
    if (!entry) return { allowed: true, retryAfterSeconds: 0 };
    if (entry.lockedUntil && entry.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
      };
    }
    entry.timestamps = entry.timestamps.filter((t) => now - t < windowMs);
    if (entry.timestamps.length === 0) {
      map.delete(key);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function bumpBucket(map, key, limit, now) {
    pruneMap(map, now);
    const entry = map.get(key) || { timestamps: [], lockedUntil: 0 };
    entry.timestamps = entry.timestamps.filter((t) => now - t < windowMs);
    entry.timestamps.push(now);
    if (entry.timestamps.length >= limit) {
      entry.lockedUntil = now + lockMs;
    }
    map.set(key, entry);
  }

  return {
    check(ip, username) {
      const now = Date.now();
      const userCheck = checkBucket(userBuckets, makeUserKey(ip, username), now);
      if (!userCheck.allowed) return userCheck;
      const acctKey = makeAccountKey(username);
      if (acctKey) {
        const acctCheck = checkBucket(accountBuckets, acctKey, now);
        if (!acctCheck.allowed) return acctCheck;
      }
      return checkBucket(ipBuckets, `ip::${ip}`, now);
    },
    recordFailure(ip, username) {
      const now = Date.now();
      bumpBucket(userBuckets, makeUserKey(ip, username), maxFailedAttempts, now);
      const acctKey = makeAccountKey(username);
      if (acctKey) {
        bumpBucket(accountBuckets, acctKey, accountMaxFailedAttempts, now);
      }
      bumpBucket(ipBuckets, `ip::${ip}`, ipMaxFailedAttempts, now);
    },
    reset(ip, username) {
      userBuckets.delete(makeUserKey(ip, username));
      const acctKey = makeAccountKey(username);
      if (acctKey) accountBuckets.delete(acctKey);
    },
  };
}

function isSameOriginStateChange(req) {
  const secFetch = String(req?.headers?.['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  if (secFetch && secFetch !== 'same-origin') {
    return false;
  }
  const reqHost = String(req?.headers?.host || '')
    .trim()
    .toLowerCase();
  const rawOrigin = String(req?.headers?.origin || '').trim();
  let originHost = '';
  if (rawOrigin) {
    try {
      originHost = new URL(rawOrigin).host.toLowerCase();
    } catch {
      return false;
    }
    if (!reqHost || originHost !== reqHost) {
      return false;
    }
  }
  return secFetch === 'same-origin' || (Boolean(originHost) && originHost === reqHost);
}

function extractToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const method = String(req?.method || 'GET').toUpperCase();
  // F-08: Reject cookie fallback on state-changing requests without same-origin proof (CSRF protection)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !isSameOriginStateChange(req)) {
    return '';
  }
  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'rf_token') return decodeURIComponent(rest.join('='));
  }
  return '';
}

function createAuthGuards(repos) {
  function authenticate(req, options = {}) {
    const token = extractToken(req);
    if (!token) {
      throw new UnauthorizedException('Vui lòng đăng nhập để truy cập chức năng này.');
    }
    const payload = verifyToken(token);
    if (!payload || !payload.sub) {
      throw new UnauthorizedException('Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
    }
    if (payload.jti && repos.revokedTokens.isRevoked(payload.jti)) {
      throw new UnauthorizedException('Phiên đăng nhập đã kết thúc. Vui lòng đăng nhập lại.');
    }
    const user = repos.users.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('Tài khoản không còn tồn tại trong hệ thống.');
    }
    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản của bạn đã bị khóa. Vui lòng liên hệ Quản trị viên.');
    }
    const currentTv = Number(user.token_version || 1);
    const tokenTv = payload.tv !== undefined ? Number(payload.tv) : 1;
    if (tokenTv !== currentTv) {
      throw new UnauthorizedException(
        'Phiên đăng nhập đã hết hiệu lực do tài khoản vừa đổi mật khẩu hoặc thay đổi phân quyền. Vui lòng đăng nhập lại.',
      );
    }
    if (user.must_change_password && !options.allowMustChangePassword) {
      throw new NghiepVuException(
        'Tài khoản yêu cầu đổi mật khẩu trước khi tiếp tục sử dụng hệ thống.',
        403,
        'MUST_CHANGE_PASSWORD',
      );
    }
    const permissions = repos.roles.getPermissionsForRole(user.role_code);
    return {
      user,
      permissions,
      tokenPayload: payload,
    };
  }

  function authorize(req, requiredPermission) {
    const auth = authenticate(req);
    if (requiredPermission && !auth.permissions.includes(requiredPermission)) {
      try {
        repos.auditLogs?.append({
          actor: auth.user,
          action: 'SECURITY_BLOCKED',
          entityType: 'RBAC',
          entityId: requiredPermission,
          detail: `Chặn truy cập trái phép (${auth.user.username} · ${auth.user.role_code}) vào quyền ${requiredPermission} (${req?.method || ''} ${req?.url || ''}).`,
        });
      } catch {
        // Never mask 403 Forbidden if audit logging fails
      }
      throw new ForbiddenException(
        `Vai trò "${auth.user.role_display_name}" không có quyền thực hiện thao tác này (${requiredPermission}).`,
      );
    }
    return auth;
  }

  return { authenticate, authorize };
}

module.exports = {
  SECURITY_HEADERS,
  sendJson,
  sendError,
  readJsonBody,
  getClientIp,
  createLoginRateLimiter,
  extractToken,
  createAuthGuards,
};
