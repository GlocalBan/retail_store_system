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

function createCatalogReadRouter(adapter) {
  let migration;
  return async (req, res, url) => {
    try {
      if (req.method !== 'GET') throw new NotFoundException();
      const product = /^\/api\/products\/([^/]+)$/.exec(url.pathname);
      const history = /^\/api\/suppliers\/([^/]+)\/history$/.exec(url.pathname);
      const route = product
        ? ['product', 'PRODUCT_VIEW']
        : history
          ? ['supplierHistory', 'SUPPLIER_VIEW']
          : routes.get(url.pathname);
      if (!route) throw new NotFoundException();
      const payload = verifyToken(extractToken(req));
      if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
      migration ??= migratePostgres(adapter, 'erp').catch((err) => {
        migration = undefined;
        throw err;
      });
      await migration;
      const result = await adapter.transaction(async (tx) => {
        await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        if (
          payload.jti &&
          (await tx.queryOne('SELECT 1 FROM revoked_tokens WHERE jti=$1', [payload.jti]))
        )
          throw new UnauthorizedException();
        await tx.queryOne("SELECT set_config('app.authenticated_subject',$1,true)", [payload.sub]);
        const user = await tx.queryOne(
          `SELECT id, role_code, branch_id, is_hq, status, token_version, must_change_password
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
        if (!permissions.includes(route[1])) throw new ForbiddenException();
        const assigned = user.branch_id || 'CN01';
        const branchId = String(req.headers['x-branch-id'] || assigned).trim();
        assertRule(
          branchId === assigned || hasHeadquartersAccess(user),
          'Chi nhánh ngoài phạm vi.',
          403,
          'BRANCH_ACCESS_DENIED',
        );
        return withBranchScope(adapter, { branchId, tx }, async (scoped) => {
          assertRule(
            await scoped.queryOne("SELECT id FROM branches WHERE id=$1 AND status='HoatDong'", [
              branchId,
            ]),
            'Chi nhánh không hoạt động.',
            403,
            'BRANCH_ACCESS_DENIED',
          );
          const registers = await scoped.queryMany(
            'SELECT id FROM registers WHERE branch_id=$1 AND active',
            [branchId],
          );
          const register = req.headers['x-register-id'];
          assertRule(
            register ? registers.some((row) => row.id === register) : registers.length > 0,
            'Quầy không hoạt động.',
            403,
            'REGISTER_ACCESS_DENIED',
          );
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
