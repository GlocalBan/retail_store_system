'use strict';
const { readPage } = require('../bll/pagination');

const { verifyToken } = require('../bll/security');
const { validateSessionUser, extractToken, sendJson, sendError, readJsonBody } = require('../middleware/rbac');
const { SystemService } = require('../bll/systemService');
const { requireAdmin } = require('../bll/pgBackupFormat');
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
const { retailRoute, readRetail } = require('../bll/pgRetailReads');

const routes = new Map([
  ['/api/products', ['products', 'PRODUCT_VIEW']],
  ['/api/units', ['units', 'PRODUCT_VIEW']],
  ['/api/categories', ['categories', 'PRODUCT_VIEW']],
  ['/api/suppliers', ['suppliers', 'SUPPLIER_VIEW']],
  ['/api/batches', ['batches', 'INVENTORY_VIEW']],
  ['/api/stock-movements', ['movements', 'INVENTORY_VIEW']],
  ['/api/batches/near-expiry', ['nearExpiry', 'INVENTORY_VIEW']],
]);

async function authorizePg(tx, req, payload, permission, options) {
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
  validateSessionUser(payload, user, options);
  const permissions = (
    await tx.queryMany('SELECT permission_code FROM role_permissions WHERE role_code=$1 ORDER BY permission_code', [
      user.role_code,
    ])
  ).map((row) => row.permission_code);
  if (permission !== null && !permissions.includes(permission)) throw new ForbiddenException();
  const assigned = user.branch_id || 'CN01';
  const branchId = String(req.headers['x-branch-id'] || assigned).trim();
  assertRule(
    branchId === assigned || hasHeadquartersAccess(user),
    'Chi nhánh ngoài phạm vi.',
    403,
    'BRANCH_ACCESS_DENIED',
  );
  req.branchId = branchId;
  return { user, permissions, branchId };
}

async function resolveRegister(scoped, req, branchId) {
  const branch = await scoped.queryOne(
    "SELECT id,code,name,created_at FROM branches WHERE id=$1 AND status='HoatDong'",
    [branchId],
  );
  assertRule(branch, 'Chi nhánh không hoạt động.', 403, 'BRANCH_ACCESS_DENIED');
  const registers = await scoped.queryMany(
    'SELECT id,branch_id,code,name FROM registers WHERE branch_id=$1 AND active ORDER BY code,id',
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
  const auth = require('./pgAuthApi').createPgAuthApi(adapter, { authorizePg, resolveRegister }, options);
  const b2b = require('./pgB2bApi').createPgB2bApi(adapter, { authorizePg, resolveRegister }, options);
  const healthy = require('../b2b/runtime').readinessProbe(adapter, b2b.transport);
  const pos = require('./pgPosApi').createPgPosApi(
    adapter,
    { authorizePg, resolveRegister },
    options,
  );
  const operations = require('./pgOperationsApi').createPgOperationsApi(
    adapter,
    { authorizePg, resolveRegister },
    { ...options, transport: b2b.transport },
  );
  let migration;
  function ready() {
    return migration ??= migratePostgres(adapter, 'erp').catch(err => {
      migration = undefined;
      throw err;
    });
  }
  async function handle(req, res, url) {
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        const ok = await ready().then(healthy, () => false);
        return sendJson(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable', service: 'RetailFlow', layer: '3-tier-ood' });
      }
      const session = auth.match(req.method, url.pathname);
      if (session) {
        await ready();
        return sendJson(res, 200, await auth.handle(req, session));
      }
      if (req.method === 'GET' && url.pathname === '/api/system/runtime-metrics') {
        const payload = verifyToken(extractToken(req));
        if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
        await ready();
        const result = await adapter.transaction(async tx => {
          const { user, branchId } = await authorizePg(tx, req, payload, null);
          requireAdmin(user);
          return withBranchScope(adapter, { tx, branchId }, async scoped => {
            await resolveRegister(scoped, req, branchId);
            return require('../bll/runtimeMetrics').runtimeMetrics(adapter, user, branchId, scoped);
          });
        });
        return sendJson(res, 200, result);
      }
      const audit = req.method === 'GET' && ['/api/audit-logs','/api/audit-logs/export'].includes(url.pathname);
      if (audit || (req.method === 'POST' && url.pathname === '/api/system/housekeeping')) {
        const payload = verifyToken(extractToken(req));
        if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
        const input = audit ? null : await readJsonBody(req);
        await ready();
        const result = await adapter.transaction(async tx => {
          if (audit) await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          const { user, branchId } = await authorizePg(tx, req, payload, audit ? 'AUDIT_LOG_VIEW' : null);
          return withBranchScope(adapter, { tx, branchId }, async scoped => {
            await resolveRegister(scoped, req, branchId);
            const statements = require('../b2b/pgErpRepository').pgStatements(scoped);
            if (!audit) return require('../bll/housekeeping').housekeeping(statements, user, branchId, input);
            const { query, format } = require('./auditApi').auditQuery(url, user, true);
            const { AuditLogRepository } = require('../dal/repositories');
            const auditLogs = new AuditLogRepository({ ...statements, branchId });
            const data = await new SystemService(scoped, { auditLogs }).queryAuditLogs(query);
            return { data, format };
          });
        });
        if (audit) return require('./auditApi').sendAudit(res, result.data, result.format);
        return sendJson(res, 200, result);
      }
      const backup = req.method === 'GET' && url.pathname === '/api/system/backup';
      const restore = req.method === 'POST' && url.pathname === '/api/system/restore';
      if (backup || restore) {
        const payload = verifyToken(extractToken(req));
        if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
        const authorize = async tx => {
          const { user } = await authorizePg(tx, req, payload, 'BACKUP_MANAGE');
          requireAdmin(user);
          return user;
        };
        await ready();
        const actor = await adapter.transaction(authorize);
        const service = new SystemService(adapter, { authorize, signingSecret: b2b.transport.config?.secret });
        const result = backup
          ? await service.exportBackupSnapshot(actor)
          : await service.restoreBackupSnapshot(actor, await readJsonBody(req, 10 * 1024 * 1024));
        return sendJson(res, 200, result);
      }
      const trade = b2b.match(req.method, url.pathname);
      if (trade?.op === 'webhook') {
        await ready();
        return await b2b.handle(req, res, null, trade);
      }
      const posRoute = pos.match(req.method, url.pathname);
      const operation = operations.match(req.method, url.pathname);
      if (!trade && !posRoute && !operation && req.method !== 'GET') throw new NotFoundException();
      const product = /^\/api\/products\/([^/]+)$/.exec(url.pathname);
      const history = /^\/api\/suppliers\/([^/]+)\/history$/.exec(url.pathname);
      const route = product
        ? ['product', 'PRODUCT_VIEW']
        : history
          ? ['supplierHistory', 'SUPPLIER_VIEW']
          : routes.get(url.pathname) ?? retailRoute(url);
      if (!trade && !route && !posRoute && !operation) throw new NotFoundException();
      const payload = verifyToken(extractToken(req));
      if (typeof payload?.sub !== 'string' || !payload.sub) throw new UnauthorizedException();
      const input = posRoute && (await pos.parse(req, posRoute, url));
      const operationInput = operation && (await operations.parse(req));
      await ready();
      if (trade) return await b2b.handle(req, res, payload, trade);
      if (posRoute) return await pos.handle(req, res, payload, posRoute, input);
      if (operation) return await operations.handle(req, res, payload, operation, operationInput);
      const result = await adapter.transaction(async (tx) => {
        await tx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const { user, permissions, branchId } = await authorizePg(tx, req, payload, route[1]);
        return withBranchScope(adapter, { branchId, tx }, async (scoped) => {
          const { registerId } = await resolveRegister(scoped, req, branchId);
          if (route[2]) return readRetail(scoped, route, { user, permissions, branchId, registerId }, url.searchParams);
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
          if (route[0] === 'movements') Object.assign(filters, readPage(url.searchParams, 15, 100));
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
  }
  handle.b2bTransport = b2b.transport;
  handle.ready = ready;
  return handle;
}

module.exports = { createCatalogReadRouter };
