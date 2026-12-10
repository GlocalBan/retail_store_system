'use strict';

const { verifyToken } = require('../bll/security');
const { validateSessionUser, extractToken, sendJson, sendError } = require('../middleware/rbac');
const {
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  assertRule,
} = require('../bll/errors');
const { hasHeadquartersAccess } = require('../bll/branchService');
const { withBranchScope } = require('../dal/pgBranchScope');
const { migratePostgres } = require('../dal/pgMigrator');
const { CatalogReadService } = require('../bll/catalogReadService');

const routes = new Map([
  ['/api/products', ['products', 'PRODUCT_VIEW']],
  ['/api/units', ['units', 'PRODUCT_VIEW']],
  ['/api/categories', ['categories', 'PRODUCT_VIEW']],
  ['/api/suppliers', ['suppliers', 'SUPPLIER_VIEW']],
  ['/api/batches', ['batches', 'INVENTORY_VIEW']],
  ['/api/stock-movements', ['movements', 'INVENTORY_VIEW']],
  ['/api/batches/near-expiry', ['nearExpiry', 'INVENTORY_VIEW']],
]);

async function authorizePg(tx, req, payload, permission) {
  if (
    payload.jti &&
    (await tx.queryOne('SELECT 1 FROM revoked_tokens WHERE jti=$1', [payload.jti]))
  )
    throw new UnauthorizedException();
  await tx.queryOne("SELECT set_config('app.authenticated_subject',$1,true)", [payload.sub]);
  const user = await tx.queryOne(
    `SELECT id, username, full_name, phone, email, role_code, branch_id, is_hq, status, token_version, must_change_password
    FROM users WHERE id=$1`,
    [payload.sub],
  );
  await tx.queryOne("SELECT set_config('app.authenticated_subject','',true)");
  validateSessionUser(payload, user);
  const permissions = (
    await tx.queryMany('SELECT permission_code FROM role_permissions WHERE role_code=$1', [
      user.role_code,
    ])
  ).map((row) => row.permission_code);
  if (!permissions.includes(permission)) throw new ForbiddenException();
  const assigned = user.branch_id || 'CN01';
  const branchId = String(req.headers['x-branch-id'] || assigned).trim();
  assertRule(
    branchId === assigned || hasHeadquartersAccess(user),
    'Chi nhánh ngoài phạm vi.',
    403,
    'BRANCH_ACCESS_DENIED',
  );
  return { user, permissions, branchId };
}

async function resolveRegister(scoped, req, branchId) {
  const branch = await scoped.queryOne(
    "SELECT id,created_at FROM branches WHERE id=$1 AND status='HoatDong'",
    [branchId],
  );
  assertRule(branch, 'Chi nhánh không hoạt động.', 403, 'BRANCH_ACCESS_DENIED');
  const registers = await scoped.queryMany(
    'SELECT id,code FROM registers WHERE branch_id=$1 AND active ORDER BY code,id',
    [branchId],
  );
  const register = req.headers['x-register-id'];
  assertRule(
    register ? registers.some((row) => row.id === register) : registers.length > 0,
    'Quầy không hoạt động.',
    403,
    'REGISTER_ACCESS_DENIED',
  );
  return {
    branch,
    registers,
    registerId: register || (registers.find((r) => r.code === 'POS-01') || registers[0]).id,
  };
}

function createCatalogReadRouter(adapter, options = {}) {
  const pos = require('./pgPosApi').createPgPosApi(
    adapter,
    { authorizePg, resolveRegister },
    options,
  );
  const operations = require('./pgOperationsApi').createPgOperationsApi(
    adapter,
    { authorizePg, resolveRegister },
    options,
  );
  let migration;
  return async (req, res, url) => {
    try {
      const posRoute = pos.match(req.method, url.pathname);
      const operation = operations.match(req.method, url.pathname);
      if (!posRoute && !operation && req.method !== 'GET') throw new NotFoundException();
      const product = /^\/api\/products\/([^/]+)$/.exec(url.pathname);
      const history = /^\/api\/suppliers\/([^/]+)\/history$/.exec(url.pathname);
      const route = product
        ? ['product', 'PRODUCT_VIEW']
        : history
          ? ['supplierHistory', 'SUPPLIER_VIEW']
          : routes.get(url.pathname);
      if (!route && !posRoute && !operation) throw new NotFoundException();
      const payload = verifyToken(extractToken(req));
      if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
      const input = posRoute && (await pos.parse(req, posRoute, url));
      const operationInput = operation && (await operations.parse(req));
      migration ??= migratePostgres(adapter, 'erp').catch((err) => {
        migration = undefined;
        throw err;
      });
      await migration;
      if (posRoute) return await pos.handle(req, res, payload, posRoute, input);
      if (operation) return await operations.handle(req, res, payload, operation, operationInput);
      const result = await adapter.transaction(async (tx) => {
        await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const { user, permissions, branchId } = await authorizePg(tx, req, payload, route[1]);
        return withBranchScope(adapter, { branchId, tx }, async (scoped) => {
          await resolveRegister(scoped, req, branchId);
          const filters = {};
          // Keep request fields separate from internal identity and scope.
          const accepted = {
            products: [
              'search',
              'categoryCode',
              'supplierId',
              'status',
              'stockLevel',
              'minPrice',
              'maxPrice',
            ],
            batches: ['productId', 'categoryCode', 'search', 'status', 'includeEmpty'],
            movements: ['search', 'productId', 'docType', 'fromDate', 'toDate', 'page', 'limit'],
            nearExpiry: ['days', 'categoryCode', 'includeExpired'],
            product: [],
            supplierHistory: [],
          };
          for (const key of accepted[route[0]] ?? ['search', 'status']) {
            if (url.searchParams.has(key)) filters[key] = url.searchParams.get(key);
          }
          if (product || history) filters.id = (product || history)[1];
          return new CatalogReadService(adapter, branchId).read(
            route[0],
            filters,
            { user, permissions },
            scoped,
          );
        });
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, err);
    }
  };
}

module.exports = { createCatalogReadRouter };
