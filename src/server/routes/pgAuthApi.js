'use strict';
const {
  readJsonBody,
  extractToken,
  getClientIp,
  createLoginRateLimiter,
} = require('../middleware/rbac');
const { UnauthorizedException } = require('../bll/errors');
const { verifyToken } = require('../bll/security');
const { PgAuthService } = require('../bll/pgAuthService');
const routes = new Map([
  ['POST /api/auth/login', 'login'],
  ['POST /api/auth/logout', 'logout'],
  ['GET /api/auth/me', 'me'],
  ['PATCH /api/auth/me', 'profile'],
  ['POST /api/auth/change-password', 'change'],
  ['GET /api/branch-context', 'context'],
  ['GET /api/store-config', 'config'],
]);
function createPgAuthApi(db, guards, options) {
  const service = new PgAuthService(db, guards, createLoginRateLimiter(options.rateLimit));
  return {
    match: (method, path) => routes.get(method + ' ' + path),
    async handle(req, op) {
      if (op === 'config') return { storeConfig: await service.storeConfig(db) };
      if (op === 'login') {
        const result = await service.login(await readJsonBody(req), getClientIp(req));
        req.branchId = result.branchContext.branchId;
        return result;
      }
      const payload = verifyToken(extractToken(req));
      if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
      if (op === 'change')
        return service.change(req, payload, await readJsonBody(req), getClientIp(req));
      return service.session(
        req,
        payload,
        op,
        op === 'profile' ? await readJsonBody(req) : undefined,
      );
    },
  };
}
module.exports = { createPgAuthApi };
