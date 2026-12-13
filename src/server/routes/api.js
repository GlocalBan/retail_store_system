'use strict';
const connections = require('../b2b/connections');
const { readPage } = require('../bll/pagination');
const { createRepositories } = require('../dal/repositories.js');
const { branchDatabase, currentBranch, withBranchScope } = require('../dal/branchScope.js');
const { ErpB2bService } = require('../b2b/erp.js');
const { WEBHOOK_PATH } = require('../b2b/protocol.js');
const { readinessProbe } = require('../b2b/runtime.js');
const { BranchService } = require('../bll/branchService.js');
const { StockTransferService } = require('../bll/stockTransferService.js');
const { AuthService } = require('../bll/authService.js');
const { PosControlService } = require('../bll/posControlService.js');
const { StaffService } = require('../bll/staffService.js');
const { SystemService } = require('../bll/systemService.js');
const { CatalogService } = require('../bll/catalogService.js');
const { WarehouseService } = require('../bll/warehouseService.js');
const { SalesService, resolveCheckoutIdempotencyKey } = require('../bll/salesService.js');
const { ReportService } = require('../bll/reportService.js');
const { NghiepVuException, ForbiddenException, NotFoundException } = require('../bll/errors.js');
const {
  SECURITY_HEADERS,
  sendJson,
  sendError,
  readJsonBody,
  getClientIp,
  createLoginRateLimiter,
  createAuthGuards,
} = require('../middleware/rbac.js');

const MAX_RESTORE_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

function createApiRouter(storage, options = {}) {
  const db = branchDatabase(storage);
  const repos = createRepositories(db);
  const branchService = new BranchService(db, repos);
  const transferService = new StockTransferService(db, repos);
  const authService = new AuthService(db, repos);
  const posControlService = new PosControlService(db, repos);
  const staffService = new StaffService(db, repos);
  const systemService = new SystemService(db, repos);
  const catalogService = new CatalogService(db, repos);
  const b2b = new ErpB2bService(storage, repos, options.b2b ?? {
    partnerId: process.env.B2B_PARTNER_ID, secret: process.env.B2B_WEBHOOK_SECRET, url: process.env.B2B_GATEWAY_URL,
    intervalMs: process.env.B2B_POLL_MS, retryMs: process.env.B2B_RETRY_MS,
  }, options.b2bRuntime);
  const warehouseService = new WarehouseService(db, repos, b2b);
  b2b.warehouse = warehouseService;
  const isReady = readinessProbe(storage, b2b.transport);
  const salesService = new SalesService(db, repos, systemService);
  const reportService = new ReportService(db, repos, systemService);
  const { authenticate, authorize } = createAuthGuards(repos);
  const loginRateLimiter = createLoginRateLimiter(options.rateLimit);

  async function dispatch(req, res, urlObj, scope) {
    const pathname = urlObj.pathname;
    const method = req.method.toUpperCase();

    try {
      if (pathname === WEBHOOK_PATH && method === 'POST') {
        return sendJson(res, 200, await b2b.transport.receive(req));
      }

      if (pathname === '/api/b2b/outbox' && method === 'GET') {
        authorize(req, 'PURCHASE_CREATE');
        return sendJson(res, 200, { items: b2b.transport.list(currentBranch()) });
      }

      if (method === 'GET' && ['/api/b2b/connections', '/api/b2b/status'].includes(pathname)) {
        connections.manager(authenticate(req));
        return sendJson(res, 200, await connections.status(b2b.transport, storage, currentBranch()));
      }
      const profile = /^\/api\/b2b\/connections\/([^/]+)$/.exec(pathname);
      if (method === 'PUT' && profile) {
        connections.manager(authenticate(req));
        const row = await connections.validateProfile(b2b.transport, profile[1], await readJsonBody(req));
        connections.manager(authenticate(req));
        return sendJson(res, 200, { item: await connections.saveProfile(storage, row) });
      }

      const replayMatch = /^\/api\/b2b\/outbox\/([^/]+)\/replay$/.exec(pathname);
      if (replayMatch && method === 'POST') {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        b2b.transport.replay(replayMatch[1], currentBranch(), connections.replayAudit(auth.user, await readJsonBody(req)));
        repos.auditLogs.append({ actor: auth.user, action: 'B2B_OUTBOX_REPLAY', entityType: 'B2bEvent', entityId: replayMatch[1] });
        return sendJson(res, 200, { ok: true });
      }

      const supplierTermsMatch = /^\/api\/b2b\/suppliers\/([^/]+)\/terms$/.exec(pathname);
      if (supplierTermsMatch && method === 'GET') {
        authorize(req, 'SUPPLIER_MANAGE');
        return sendJson(res, 200, { item: b2b.supplierSettings(supplierTermsMatch[1]) });
      }
      if (supplierTermsMatch && method === 'PUT') {
        const auth = authorize(req, 'SUPPLIER_MANAGE');
        return sendJson(res, 200, { item: b2b.configureSupplier(auth.user, supplierTermsMatch[1], await readJsonBody(req)) });
      }

      // Public health endpoint
      if (method === 'GET' && pathname === '/api/health') {
        const healthy = isReady();
        return sendJson(res, healthy ? 200 : 503, { status: healthy ? 'ok' : 'unavailable', service: 'RetailFlow', layer: '3-tier-ood' });
      }

      // Public store branding info for login screen (non-sensitive subset)
      if (method === 'GET' && pathname === '/api/store-config') {
        return sendJson(res, 200, { storeConfig: systemService.getPublicStoreConfig() });
      }

      // ─── AUTH ROUTES ───────────────────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const clientIp = getClientIp(req);
        const rateStatus = loginRateLimiter.check(clientIp, body.username);
        if (!rateStatus.allowed) {
          try {
            const targetUser = repos.users.findByUsername(String(body.username || '').trim());
            repos.auditLogs?.append({
              actor: targetUser || {
                id: null,
                username: String(body.username || '').slice(0, 64) || 'anonymous',
                role_code: 'GUEST',
              },
              action: 'AUTH_RATE_LIMITED',
              entityType: 'User',
              entityId: targetUser?.id || String(body.username || '').slice(0, 64) || 'anonymous',
              detail: `Chặn đăng nhập quá ngưỡng (429) từ IP ${clientIp} với tài khoản "${String(body.username || '').slice(0, 64)}".`,
            });
          } catch {
            // Do not mask rate-limit error if logging fails
          }
          const err = new NghiepVuException(
            `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${rateStatus.retryAfterSeconds} giây.`,
            429,
            'TOO_MANY_REQUESTS',
            { retryAfterSeconds: rateStatus.retryAfterSeconds },
          );
          err.headers = { 'Retry-After': String(rateStatus.retryAfterSeconds) };
          throw err;
        }
        try {
          const result = await authService.login(body.username, body.password);
          result.branchContext = branchService.context(repos.users.findById(result.user.id));
          req.branchId = result.branchContext.branchId;
          loginRateLimiter.reset(clientIp, body.username);
          return sendJson(res, 200, result);
        } catch (loginErr) {
          if (loginErr && loginErr.statusCode === 401) {
            loginRateLimiter.recordFailure(clientIp, body.username);
          }
          throw loginErr;
        }
      }

      if (method === 'GET' && pathname === '/api/system/runtime-metrics') {
        const { user } = authenticate(req);
        return sendJson(res, 200, await require('../bll/runtimeMetrics').runtimeMetrics(storage, user, scope.branchId));
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const auth = authenticate(req, { allowMustChangePassword: true });
        const user = authService.getProfile(auth.user.id);
        return sendJson(res, 200, {
          user,
          branchContext: scope,
          storeConfig: systemService.getPublicStoreConfig(),
        });
      }

      if (method === 'GET' && pathname === '/api/branch-context') {
        authenticate(req);
        return sendJson(res, 200, { item: scope });
      }

      if (method === 'POST' && pathname === '/api/branches') {
        const auth = authorize(req, 'STAFF_MANAGE');
        return sendJson(res, 201, { item: branchService.createBranch(auth.user, await readJsonBody(req)) });
      }

      const registerPath = /^\/api\/branches\/([^/]+)\/registers$/.exec(pathname);
      if (method === 'POST' && registerPath) {
        const auth = authorize(req, 'STAFF_MANAGE');
        return sendJson(res, 201, { item: branchService.createRegister(auth.user, registerPath[1], await readJsonBody(req)) });
      }

      const staffBranchPath = /^\/api\/staff\/([^/]+)\/branch$/.exec(pathname);
      if (method === 'PATCH' && staffBranchPath) {
        const auth = authorize(req, 'STAFF_MANAGE');
        return sendJson(res, 200, { item: branchService.assignStaff(auth.user, staffBranchPath[1], await readJsonBody(req)) });
      }

      if (method === 'PATCH' && pathname === '/api/auth/me') {
        const auth = authenticate(req);
        const body = await readJsonBody(req);
        const user = authService.updateOwnProfile(auth.user, body);
        return sendJson(res, 200, { user });
      }

      if (method === 'PUT' && pathname === '/api/auth/supervisor-pin') {
        const auth = authorize(req, 'POS_SELL');
        await posControlService.setPin(auth.user, await readJsonBody(req));
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/auth/supervisor-override') {
        const auth = authorize(req, 'POS_SELL');
        return sendJson(res, 201, await posControlService.issueOverride(auth.user, await readJsonBody(req)));
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const auth = authenticate(req, { allowMustChangePassword: true });
        const result = authService.logout(auth.user, auth.tokenPayload);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/auth/change-password') {
        const auth = authenticate(req, { allowMustChangePassword: true });
        const clientIp = getClientIp(req);
        const rateKey = `${auth.user.username}::change-password`;
        const rateStatus = loginRateLimiter.check(clientIp, rateKey);
        if (!rateStatus.allowed) {
          try {
            repos.auditLogs?.append({
              actor: auth.user,
              action: 'AUTH_RATE_LIMITED',
              entityType: 'User',
              entityId: auth.user.id,
              detail: `Chặn đổi mật khẩu liên tục (429) từ IP ${clientIp} (${auth.user.username}).`,
            });
          } catch {
            // Do not mask rate-limit error if logging fails
          }
          const err = new NghiepVuException(
            `Đổi mật khẩu sai quá nhiều lần. Vui lòng thử lại sau ${rateStatus.retryAfterSeconds} giây.`,
            429,
            'TOO_MANY_REQUESTS',
            { retryAfterSeconds: rateStatus.retryAfterSeconds },
          );
          err.headers = { 'Retry-After': String(rateStatus.retryAfterSeconds) };
          throw err;
        }
        const body = await readJsonBody(req);
        try {
          const result = await authService.changePassword(auth.user, body);
          loginRateLimiter.reset(clientIp, rateKey);
          return sendJson(res, 200, result);
        } catch (cpErr) {
          if (cpErr && (cpErr.code === 'INVALID_PASSWORD' || cpErr.statusCode === 401)) {
            loginRateLimiter.recordFailure(clientIp, rateKey);
          }
          throw cpErr;
        }
      }

      // ─── RBAC PERMISSION CHECK ENDPOINT (For automated & UI verification) ──
      const rbacCheckMatch = /^\/api\/rbac\/check\/([A-Z0-9_]+)$/.exec(pathname);
      if (method === 'GET' && rbacCheckMatch) {
        const permCode = rbacCheckMatch[1];
        const auth = authorize(req, permCode);
        return sendJson(res, 200, {
          allowed: true,
          permission: permCode,
          role: auth.user.role_code,
          username: auth.user.username,
        });
      }

      // ─── ROLES & PERMISSIONS MATRIX (Admin only) ───────────────────────────
      if (method === 'GET' && pathname === '/api/roles') {
        authorize(req, 'STAFF_MANAGE');
        return sendJson(res, 200, { items: staffService.listRoles() });
      }

      // ─── STAFF MANAGEMENT (Admin only — soft-delete via ACTIVE/LOCKED) ────
      if (method === 'GET' && pathname === '/api/staff/export') {
        authorize(req, 'STAFF_MANAGE');
        const csv = staffService.exportStaffCsv({
          search: urlObj.searchParams.get('search') || '',
          role: urlObj.searchParams.get('role') || '',
          status: urlObj.searchParams.get('status') || '',
        });
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="RetailFlow-nhan-vien.csv"',
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        });
        res.end(csv);
        return;
      }

      if (method === 'GET' && pathname === '/api/staff') {
        authorize(req, 'STAFF_MANAGE');
        const items = staffService.listStaff({
          search: urlObj.searchParams.get('search') || '',
          role: urlObj.searchParams.get('role') || '',
          status: urlObj.searchParams.get('status') || '',
        });
        return sendJson(res, 200, { items });
      }

      if (method === 'POST' && pathname === '/api/staff') {
        const auth = authorize(req, 'STAFF_MANAGE');
        const body = await readJsonBody(req);
        const item = await staffService.createStaff(auth.user, body);
        return sendJson(res, 201, { item });
      }

      const staffStatusMatch = /^\/api\/staff\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && staffStatusMatch) {
        const auth = authorize(req, 'STAFF_MANAGE');
        const body = await readJsonBody(req);
        const item = await staffService.setStaffStatus(auth.user, decodeURIComponent(staffStatusMatch[1]), body.status);
        return sendJson(res, 200, { item });
      }

      const staffIdMatch = /^\/api\/staff\/([^/]+)$/.exec(pathname);
      if (staffIdMatch) {
        const targetId = decodeURIComponent(staffIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'STAFF_MANAGE');
          const body = await readJsonBody(req);
          const item = await staffService.updateStaff(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'STAFF_MANAGE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng tài khoản nhân viên. Hãy chuyển trạng thái sang Khóa tài khoản (LOCKED) để bảo toàn lịch sử chứng từ.',
          );
        }
      }

      // ─── THAM_SO (Dynamic System Parameters) ───────────────────────────────
      if (pathname === '/api/tham-so') {
        if (method === 'GET') {
          authorize(req, 'THAM_SO_MANAGE');
          return sendJson(res, 200, {
            items: systemService.listThamSo(),
            storeConfig: systemService.getPublicStoreConfig(),
          });
        }
        if (method === 'PUT') {
          const auth = authorize(req, 'THAM_SO_MANAGE');
          const body = await readJsonBody(req);
          const result = systemService.updateThamSo(auth.user, body.items || body.updates || []);
          return sendJson(res, 200, result);
        }
      }

      if (method === 'GET' && pathname === '/api/system/backup') {
        const auth = authorize(req, 'BACKUP_MANAGE');
        return sendJson(res, 200, withBranchScope(null, () => systemService.exportBackupSnapshot(auth.user)));
      }

      if (method === 'POST' && pathname === '/api/system/housekeeping') {
        const { user } = authenticate(req);
        const input = await readJsonBody(req);
        return sendJson(res, 200, require('../bll/housekeeping').housekeeping(storage, user, currentBranch(), input));
      }

      if (method === 'POST' && pathname === '/api/system/restore') {
        const auth = authorize(req, 'BACKUP_MANAGE');
        const body = await readJsonBody(req, MAX_RESTORE_BODY_BYTES);
        const result = withBranchScope(null, () => systemService.restoreBackupSnapshot(auth.user, body));
        return sendJson(res, 200, result);
      }

      // ─── IMMUTABLE AUDIT LOGS (Admin read-only; forbid delete/edit) ────────
      if (pathname === '/api/audit-logs' || pathname.startsWith('/api/audit-logs/')) {
        if (method === 'GET' && ['/api/audit-logs','/api/audit-logs/export'].includes(pathname)) {
          const { user } = authorize(req, 'AUDIT_LOG_VIEW');
          const { auditQuery, sendAudit } = require('./auditApi');
          const { query, format } = auditQuery(urlObj, user, false);
          return sendAudit(res, systemService.queryAuditLogs(query), format);
        }
        if (['DELETE', 'PUT', 'PATCH'].includes(method)) {
          authenticate(req);
          throw new ForbiddenException('Nhật ký kiểm toán (Audit Log) là bất biến — nghiêm cấm sửa hoặc xóa.');
        }
      }

      // ─── M2: PRODUCT IMAGES CATALOG (Real assets in assets/images/products) ─
      if (method === 'GET' && pathname === '/api/product-images') {
        authorize(req, 'PRODUCT_VIEW');
        return sendJson(res, 200, { items: catalogService.listProductImages() });
      }

      // ─── M2: PRODUCTS (Hàng hóa — BR-01 & BR-06) ───────────────────────────
      if (pathname === '/api/products') {
        if (method === 'GET') {
          const auth = authorize(req, 'PRODUCT_VIEW');
          const canViewCost = auth.permissions.includes('PRODUCT_COST_VIEW');
          const result = catalogService.listProducts(
            {
              search: urlObj.searchParams.get('search') || '',
              categoryCode: urlObj.searchParams.get('categoryCode') || '',
              supplierId: urlObj.searchParams.get('supplierId') || '',
              status: urlObj.searchParams.get('status') || '',
              stockLevel: urlObj.searchParams.get('stockLevel') || '',
              minPrice: urlObj.searchParams.get('minPrice') || '',
              maxPrice: urlObj.searchParams.get('maxPrice') || '',
            },
            { canViewCost, actor: auth.user },
          );
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'PRODUCT_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.createProduct(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const productStatusMatch = /^\/api\/products\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && productStatusMatch) {
        const auth = authorize(req, 'PRODUCT_MANAGE');
        const body = await readJsonBody(req);
        const item = catalogService.setProductStatus(
          auth.user,
          decodeURIComponent(productStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const productAdjustMatch = /^\/api\/products\/([^/]+)\/stock-adjust$/.exec(pathname);
      if (method === 'POST' && productAdjustMatch) {
        const auth = authorize(req, 'INVENTORY_APPROVE');
        const body = await readJsonBody(req);
        const result = catalogService.adjustProductStock(
          auth.user,
          decodeURIComponent(productAdjustMatch[1]),
          body,
        );
        return sendJson(res, 200, result);
      }

      const productIdMatch = /^\/api\/products\/([^/]+)$/.exec(pathname);
      if (productIdMatch) {
        const targetId = decodeURIComponent(productIdMatch[1]);
        if (method === 'GET') {
          const auth = authorize(req, 'PRODUCT_VIEW');
          const result = catalogService.getProduct(targetId, {
            canViewCost: auth.permissions.includes('PRODUCT_COST_VIEW'),
            canViewLedger: auth.permissions.includes('INVENTORY_VIEW'),
            actor: auth.user,
          });
          return sendJson(res, 200, result);
        }
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'PRODUCT_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.updateProduct(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          const auth = authorize(req, 'PRODUCT_MANAGE');
          catalogService.deleteProduct(auth.user, targetId);
        }
      }

      // ─── M2: CATEGORIES (Danh mục hàng hóa) ────────────────────────────────
      if (pathname === '/api/categories') {
        if (method === 'GET') {
          authorize(req, 'PRODUCT_VIEW');
          const items = catalogService.listCategories({
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
          });
          return sendJson(res, 200, { items });
        }
        if (method === 'POST') {
          const auth = authorize(req, 'CATEGORY_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.createCategory(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const catStatusMatch = /^\/api\/categories\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && catStatusMatch) {
        const auth = authorize(req, 'CATEGORY_MANAGE');
        const body = await readJsonBody(req);
        const item = catalogService.setCategoryStatus(
          auth.user,
          decodeURIComponent(catStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const catIdMatch = /^\/api\/categories\/([^/]+)$/.exec(pathname);
      if (catIdMatch) {
        const code = decodeURIComponent(catIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'CATEGORY_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.updateCategory(auth.user, code, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'CATEGORY_MANAGE');
          catalogService.deleteCategory(code);
        }
      }

      // ─── M2: UNITS (Đơn vị tính) ───────────────────────────────────────────
      if (pathname === '/api/units') {
        if (method === 'GET') {
          authorize(req, 'PRODUCT_VIEW');
          const items = catalogService.listUnits({
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
          });
          return sendJson(res, 200, { items });
        }
        if (method === 'POST') {
          const auth = authorize(req, 'CATEGORY_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.createUnit(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const unitStatusMatch = /^\/api\/units\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && unitStatusMatch) {
        const auth = authorize(req, 'CATEGORY_MANAGE');
        const body = await readJsonBody(req);
        const item = catalogService.setUnitStatus(
          auth.user,
          decodeURIComponent(unitStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const unitIdMatch = /^\/api\/units\/([^/]+)$/.exec(pathname);
      if (unitIdMatch) {
        const code = decodeURIComponent(unitIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'CATEGORY_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.updateUnit(auth.user, code, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'CATEGORY_MANAGE');
          catalogService.deleteUnit(code);
        }
      }

      // ─── M2: SUPPLIERS (Nhà cung cấp) ──────────────────────────────────────
      if (pathname === '/api/suppliers') {
        if (method === 'GET') {
          authorize(req, 'SUPPLIER_VIEW');
          const items = catalogService.listSuppliers({
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
          });
          return sendJson(res, 200, { items });
        }
        if (method === 'POST') {
          const auth = authorize(req, 'SUPPLIER_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.createSupplier(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const supStatusMatch = /^\/api\/suppliers\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && supStatusMatch) {
        const auth = authorize(req, 'SUPPLIER_MANAGE');
        const body = await readJsonBody(req);
        const item = catalogService.setSupplierStatus(
          auth.user,
          decodeURIComponent(supStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const supHistoryMatch = /^\/api\/suppliers\/([^/]+)\/history$/.exec(pathname);
      if (method === 'GET' && supHistoryMatch) {
        authorize(req, 'SUPPLIER_VIEW');
        const result = catalogService.getSupplierHistory(decodeURIComponent(supHistoryMatch[1]));
        return sendJson(res, 200, result);
      }

      const supIdMatch = /^\/api\/suppliers\/([^/]+)$/.exec(pathname);
      if (supIdMatch) {
        const targetId = decodeURIComponent(supIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'SUPPLIER_MANAGE');
          const body = await readJsonBody(req);
          const item = catalogService.updateSupplier(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'SUPPLIER_MANAGE');
          catalogService.deleteSupplier(targetId);
        }
      }

      // ─── M2: IMMUTABLE STOCK MOVEMENTS (Thẻ kho — LichSuTonKho) ───────────
      if (pathname === '/api/stock-transfers') {
        const auth = authorize(req, 'INVENTORY_VIEW');
        if (method === 'GET') return sendJson(res, 200, transferService.list(auth.user, urlObj.searchParams.get('status') || '', readPage(urlObj.searchParams)));
        if (method === 'POST') return sendJson(res, 201, { item: transferService.create(auth.user, await readJsonBody(req)) });
      }
      const transferPath = /^\/api\/stock-transfers\/([^/]+)(?:\/(dispatch|receive))?$/.exec(pathname);
      if (transferPath) {
        const auth = authorize(req, 'INVENTORY_VIEW');
        const [, id, action] = transferPath;
        if (method === 'GET' && !action) return sendJson(res, 200, { item: transferService.get(auth.user, id) });
        if (method === 'POST' && action === 'dispatch') return sendJson(res, 200, { item: transferService.dispatch(auth.user, id) });
        if (method === 'POST' && action === 'receive') {
          return sendJson(res, 200, { item: transferService.receive(auth.user, id, await readJsonBody(req)) });
        }
      }

      if (pathname === '/api/stock-movements' || pathname.startsWith('/api/stock-movements/')) {
        if (method === 'GET' && pathname === '/api/stock-movements') {
          const auth = authorize(req, 'INVENTORY_VIEW');
          const result = catalogService.queryStockMovements(
            {
              search: urlObj.searchParams.get('search') || '',
              productId: urlObj.searchParams.get('productId') || '',
              docType: urlObj.searchParams.get('docType') || '',
              fromDate: urlObj.searchParams.get('fromDate') || '',
              toDate: urlObj.searchParams.get('toDate') || '',
              ...readPage(urlObj.searchParams, 15, 100),
            },
            { actor: auth.user },
          );
          return sendJson(res, 200, result);
        }
        if (['DELETE', 'PUT', 'PATCH'].includes(method)) {
          authenticate(req);
          throw new ForbiddenException('Thẻ kho (LichSuTonKho) là bất biến — nghiêm cấm sửa hoặc xóa.');
        }
      }

      // ─── M3: RESTOCK SUGGESTIONS (Gợi ý nhập hàng sắp hết từ SQLite) ───────
      if (method === 'GET' && pathname === '/api/restock-suggestions') {
        const auth = authorize(req, 'PURCHASE_CREATE');
        return sendJson(res, 200, warehouseService.getRestockSuggestions({ actor: auth.user }));
      }

      // ─── M3: PURCHASES (Phiếu nhập hàng — BR-02 & BR-06) ───────────────────
      if (method === 'POST' && pathname === '/api/purchases/from-restock') {
        const auth = authenticate(req);
        const input = await readJsonBody(req);
        const item = warehouseService.fromRestock(auth, currentBranch(), input, db);
        return sendJson(res, 201, { item });
      }

      if (pathname === '/api/purchases') {
        if (method === 'GET') {
          authorize(req, 'PURCHASE_CREATE');
          const result = warehouseService.listPurchases({
            pagination: readPage(urlObj.searchParams),
            search: urlObj.searchParams.get('search') || '',
            supplierId: urlObj.searchParams.get('supplierId') || '',
            status: urlObj.searchParams.get('status') || '',
            fromDate: urlObj.searchParams.get('fromDate') || '',
            toDate: urlObj.searchParams.get('toDate') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'PURCHASE_CREATE');
          const body = await readJsonBody(req);
          const item = warehouseService.createPurchase(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const purchaseSendMatch = /^\/api\/purchases\/([^/]+)\/send$/.exec(pathname);
      if (method === 'POST' && purchaseSendMatch) {
        const auth = authorize(req, 'PURCHASE_CREATE');
        const body = await readJsonBody(req);
        const item = warehouseService.sendPurchaseToSupplier(auth.user, decodeURIComponent(purchaseSendMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const purchaseRespondMatch = /^\/api\/purchases\/([^/]+)\/respond$/.exec(pathname);
      if (method === 'POST' && purchaseRespondMatch) {
        const auth = authorize(req, 'SUPPLIER_PORTAL');
        if (auth.user.role_code !== 'SUPPLIER') {
          throw new ForbiddenException(
            'Chỉ tài khoản Nhà cung cấp (SUPPLIER) sở hữu đơn hàng mới được gửi phản hồi xác nhận/báo giá ngược.',
          );
        }
        const body = await readJsonBody(req);
        const item = warehouseService.respondToPurchase(auth.user, decodeURIComponent(purchaseRespondMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const purchaseCounterMatch = /^\/api\/purchases\/([^/]+)\/counter$/.exec(pathname);
      if (method === 'POST' && purchaseCounterMatch) {
        const auth = authorize(req, 'PURCHASE_CREATE');
        const body = await readJsonBody(req);
        const item = warehouseService.counterPurchase(auth.user, decodeURIComponent(purchaseCounterMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const purchaseAgreeMatch = /^\/api\/purchases\/([^/]+)\/agree$/.exec(pathname);
      if (method === 'POST' && purchaseAgreeMatch) {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        const body = await readJsonBody(req);
        const item = warehouseService.agreePurchase(auth.user, decodeURIComponent(purchaseAgreeMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const purchaseConfirmMatch = /^\/api\/purchases\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && purchaseConfirmMatch) {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        const item = warehouseService.confirmPurchase(auth.user, decodeURIComponent(purchaseConfirmMatch[1]));
        return sendJson(res, 200, { item });
      }

      const purchaseCancelMatch = /^\/api\/purchases\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && purchaseCancelMatch) {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        const body = await readJsonBody(req);
        const item = warehouseService.cancelPurchase(
          auth.user,
          decodeURIComponent(purchaseCancelMatch[1]),
          body.reason || '',
        );
        return sendJson(res, 200, { item });
      }

      const purchaseIdMatch = /^\/api\/purchases\/([^/]+)$/.exec(pathname);
      if (purchaseIdMatch) {
        const targetId = decodeURIComponent(purchaseIdMatch[1]);
        if (method === 'GET') {
          authorize(req, 'PURCHASE_CREATE');
          const item = warehouseService.getPurchase(targetId);
          return sendJson(res, 200, { item });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'PURCHASE_CREATE');
          const body = await readJsonBody(req);
          const item = warehouseService.updateDraftPurchase(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'PURCHASE_APPROVE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng phiếu nhập hàng. Hãy chuyển trạng thái sang Đã hủy (Cancelled) nếu phiếu đang là Nháp.',
          );
        }
      }

      // ─── PHASE 2 (BƯỚC 2d): SUPPLIER PORTAL, GRN, PAYABLES & SUPPLIER RETURNS ─
      if (method === 'GET' && pathname === '/api/supplier-portal/purchases') {
        const auth = authorize(req, 'SUPPLIER_PORTAL');
        const result = warehouseService.listSupplierPortalPurchases(auth.user, {
          search: urlObj.searchParams.get('search') || '',
          status: urlObj.searchParams.get('status') || '',
          supplierId: urlObj.searchParams.get('supplierId') || '',
        });
        return sendJson(res, 200, result);
      }

      const portalPoIdMatch = /^\/api\/supplier-portal\/purchases\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && portalPoIdMatch) {
        const auth = authorize(req, 'SUPPLIER_PORTAL');
        const item = warehouseService.getSupplierPortalPurchase(auth.user, decodeURIComponent(portalPoIdMatch[1]));
        return sendJson(res, 200, { item });
      }

      if (pathname === '/api/grns') {
        if (method === 'GET') {
          authorize(req, 'PURCHASE_CREATE');
          const result = warehouseService.listGoodsReceipts({
            pagination: readPage(urlObj.searchParams),
            purchaseId: urlObj.searchParams.get('purchaseId') || '',
            supplierId: urlObj.searchParams.get('supplierId') || '',
            status: urlObj.searchParams.get('status') || '',
            search: urlObj.searchParams.get('search') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'PURCHASE_CREATE');
          const body = await readJsonBody(req);
          const item = warehouseService.createGoodsReceipt(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const grnConfirmMatch = /^\/api\/grns\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && grnConfirmMatch) {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        const item = warehouseService.confirmGoodsReceipt(auth.user, decodeURIComponent(grnConfirmMatch[1]));
        return sendJson(res, 200, { item });
      }

      const grnIdMatch = /^\/api\/grns\/([^/]+)$/.exec(pathname);
      if (grnIdMatch && method === 'GET') {
        authorize(req, 'PURCHASE_CREATE');
        const item = warehouseService.getGoodsReceipt(decodeURIComponent(grnIdMatch[1]));
        return sendJson(res, 200, { item });
      }

      if (method === 'GET' && pathname === '/api/payables') {
        authorize(req, 'PAYABLE_MANAGE');
        const result = warehouseService.listPayables({
          pagination: readPage(urlObj.searchParams),
          supplierId: urlObj.searchParams.get('supplierId') || '',
          status: urlObj.searchParams.get('status') || '',
          search: urlObj.searchParams.get('search') || '',
        });
        return sendJson(res, 200, result);
      }

      const payablePayMatch = /^\/api\/payables\/([^/]+)\/pay$/.exec(pathname);
      if (method === 'POST' && payablePayMatch) {
        const auth = authorize(req, 'PAYABLE_MANAGE');
        const body = await readJsonBody(req);
        const item = warehouseService.recordSupplierPayment(auth.user, decodeURIComponent(payablePayMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const payableIdMatch = /^\/api\/payables\/([^/]+)$/.exec(pathname);
      if (payableIdMatch && method === 'GET') {
        authorize(req, 'PAYABLE_MANAGE');
        const item = warehouseService.getPayable(decodeURIComponent(payableIdMatch[1]));
        return sendJson(res, 200, { item });
      }

      if (pathname === '/api/supplier-returns') {
        if (method === 'GET') {
          authorize(req, 'PURCHASE_CREATE');
          const result = warehouseService.listSupplierReturns({
            pagination: readPage(urlObj.searchParams),
            supplierId: urlObj.searchParams.get('supplierId') || '',
            status: urlObj.searchParams.get('status') || '',
            search: urlObj.searchParams.get('search') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'PURCHASE_CREATE');
          const body = await readJsonBody(req);
          const item = warehouseService.createSupplierReturn(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const supRetApproveMatch = /^\/api\/supplier-returns\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && supRetApproveMatch) {
        const auth = authorize(req, 'PURCHASE_APPROVE');
        const item = warehouseService.approveSupplierReturn(auth.user, decodeURIComponent(supRetApproveMatch[1]));
        return sendJson(res, 200, { item });
      }

      const supRetIdMatch = /^\/api\/supplier-returns\/([^/]+)$/.exec(pathname);
      if (supRetIdMatch && method === 'GET') {
        authorize(req, 'PURCHASE_CREATE');
        const item = warehouseService.getSupplierReturn(decodeURIComponent(supRetIdMatch[1]));
        return sendJson(res, 200, { item });
      }

      // ─── M3: STOCK AUDITS (Phiếu kiểm kê kho — BR-06) ──────────────────────
      if (pathname === '/api/stock-audits') {
        if (method === 'GET') {
          const auth = authorize(req, 'INVENTORY_VIEW');
          const result = warehouseService.listStockAudits({
            pagination: readPage(urlObj.searchParams),
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
            fromDate: urlObj.searchParams.get('fromDate') || '',
            toDate: urlObj.searchParams.get('toDate') || '',
          }, auth.user);
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'INVENTORY_AUDIT');
          const body = await readJsonBody(req);
          const item = warehouseService.createStockAudit(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const auditCountMatch = /^\/api\/stock-audits\/([^/]+)\/count$/.exec(pathname);
      if (method === 'POST' && auditCountMatch) {
        const auth = authorize(req, 'INVENTORY_AUDIT');
        const body = await readJsonBody(req);
        const item = warehouseService.submitBlindCount(auth.user, decodeURIComponent(auditCountMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const auditRecountMatch = /^\/api\/stock-audits\/([^/]+)\/recount$/.exec(pathname);
      if (method === 'POST' && auditRecountMatch) {
        const auth = authorize(req, 'INVENTORY_AUDIT');
        const body = await readJsonBody(req);
        const item = warehouseService.submitRecount(auth.user, decodeURIComponent(auditRecountMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      const auditApproveMatch = /^\/api\/stock-audits\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && auditApproveMatch) {
        const auth = authorize(req, 'INVENTORY_APPROVE');
        const item = warehouseService.approveStockAudit(auth.user, decodeURIComponent(auditApproveMatch[1]), {
          canAdminApprove: auth.permissions.includes('AUDIT_ADMIN_APPROVE'),
        });
        return sendJson(res, 200, { item });
      }

      const auditCancelMatch = /^\/api\/stock-audits\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && auditCancelMatch) {
        const auth = authorize(req, 'INVENTORY_APPROVE');
        const body = await readJsonBody(req);
        const item = warehouseService.cancelStockAudit(
          auth.user,
          decodeURIComponent(auditCancelMatch[1]),
          body.reason || '',
        );
        return sendJson(res, 200, { item });
      }

      const auditIdMatch = /^\/api\/stock-audits\/([^/]+)$/.exec(pathname);
      if (auditIdMatch) {
        const targetId = decodeURIComponent(auditIdMatch[1]);
        if (method === 'GET') {
          const auth = authorize(req, 'INVENTORY_VIEW');
          const item = warehouseService.getStockAudit(targetId, auth.user);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'INVENTORY_APPROVE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng phiếu kiểm kê. Hãy chuyển trạng thái sang Đã hủy (DaHuy) nếu phiếu đang Chờ duyệt.',
          );
        }
      }

      // ─── PHASE 2 (CHẶNG 2): BATCHES, NEAR-EXPIRY & WRITE-OFFS ──────────────
      if (method === 'GET' && pathname === '/api/batches/near-expiry') {
        const auth = authorize(req, 'INVENTORY_VIEW');
        const result = warehouseService.listNearExpiryBatches(
          {
            days: urlObj.searchParams.get('days') || '',
            categoryCode: urlObj.searchParams.get('categoryCode') || '',
            includeExpired: urlObj.searchParams.get('includeExpired') !== 'false',
          },
          { actor: auth.user },
        );
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/batches') {
        const auth = authorize(req, 'INVENTORY_VIEW');
        const result = warehouseService.listBatches(
          {
            productId: urlObj.searchParams.get('productId') || '',
            categoryCode: urlObj.searchParams.get('categoryCode') || '',
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
            includeEmpty: urlObj.searchParams.get('includeEmpty') || '',
          },
          { actor: auth.user },
        );
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/writeoffs') {
        if (method === 'GET') {
          authorize(req, 'INVENTORY_VIEW');
          const result = warehouseService.listWriteOffs({
            pagination: readPage(urlObj.searchParams),
            status: urlObj.searchParams.get('status') || '',
            search: urlObj.searchParams.get('search') || '',
            fromDate: urlObj.searchParams.get('fromDate') || '',
            toDate: urlObj.searchParams.get('toDate') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'BATCH_MANAGE');
          const body = await readJsonBody(req);
          const item = warehouseService.createWriteOff(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const writeoffApproveMatch = /^\/api\/writeoffs\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && writeoffApproveMatch) {
        const auth = authorize(req, 'INVENTORY_APPROVE');
        const item = warehouseService.approveWriteOff(auth.user, decodeURIComponent(writeoffApproveMatch[1]));
        return sendJson(res, 200, { item });
      }

      const writeoffCancelMatch = /^\/api\/writeoffs\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && writeoffCancelMatch) {
        const auth = authorize(req, 'INVENTORY_APPROVE');
        const body = await readJsonBody(req);
        const item = warehouseService.cancelWriteOff(
          auth.user,
          decodeURIComponent(writeoffCancelMatch[1]),
          body.reason || '',
        );
        return sendJson(res, 200, { item });
      }

      const writeoffIdMatch = /^\/api\/writeoffs\/([^/]+)$/.exec(pathname);
      if (writeoffIdMatch) {
        const targetId = decodeURIComponent(writeoffIdMatch[1]);
        if (method === 'GET') {
          authorize(req, 'INVENTORY_VIEW');
          return sendJson(res, 200, { item: warehouseService.getWriteOff(targetId) });
        }
        if (method === 'DELETE') {
          authorize(req, 'INVENTORY_APPROVE');
          throw new ForbiddenException('Không cho phép xóa cứng phiếu hủy hàng. Hãy chuyển trạng thái sang Đã hủy.');
        }
      }

      // ─── M4 & PHASE 2: PROMOTIONS (Khuyến mãi + Gợi ý cận date — BR-04) ─────
      if (method === 'GET' && pathname === '/api/promotions/near-expiry-suggestions') {
        authorize(req, 'PROMOTION_MANAGE');
        const result = salesService.getNearExpiryPromoSuggestions(urlObj.searchParams.get('days') || '');
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/promotions/validate') {
        authorize(req, 'POS_SELL');
        const body = await readJsonBody(req);
        const result = salesService.validatePromotionForSubtotal(body.code || body.promotionId, body.subtotal, new Date(), {
          items: Array.isArray(body.items) ? body.items : undefined,
        });
        return sendJson(res, 200, {
          promotion: result.promotion,
          subtotal: result.subtotal,
          eligibleSubtotal: result.eligibleSubtotal,
          eligibleByProduct: result.eligibleByProduct,
          discountAmount: result.discountAmount,
          afterDiscount: result.afterDiscount,
          taxRate: result.taxRate,
          taxAmount: result.taxAmount,
          totalAmount: result.totalAmount,
          finalTotal: result.finalTotal,
        });
      }

      if (pathname === '/api/promotions') {
        if (method === 'GET') {
          const requestedActiveOnly = urlObj.searchParams.get('activeOnly') === 'true';
          const auth = authenticate(req);
          const canManage = auth.permissions.includes('PROMOTION_MANAGE');
          const canSell = auth.permissions.includes('POS_SELL');
          if (requestedActiveOnly) {
            if (!canManage && !canSell) {
              try {
                repos.auditLogs?.append({
                  actor: auth.user,
                  action: 'SECURITY_BLOCKED',
                  entityType: 'RBAC',
                  entityId: 'PROMOTION_VIEW_POS',
                  detail: `Chặn truy cập trái phép (${auth.user.username} · ${auth.user.role_code}) vào GET ${pathname}?activeOnly=true.`,
                });
              } catch {}
              throw new ForbiddenException(
                `Vai trò ${auth.user.role_short_name} không có quyền xem khuyến mãi áp dụng tại POS (yêu cầu POS_SELL hoặc PROMOTION_MANAGE).`,
              );
            }
          } else if (!canManage) {
            try {
              repos.auditLogs?.append({
                actor: auth.user,
                action: 'SECURITY_BLOCKED',
                entityType: 'RBAC',
                entityId: 'PROMOTION_MANAGE',
                detail: `Chặn truy cập trái phép (${auth.user.username} · ${auth.user.role_code}) vào GET ${pathname}.`,
              });
            } catch {}
            throw new ForbiddenException(
              `Vai trò ${auth.user.role_short_name} không có quyền quản lý chương trình khuyến mãi (yêu cầu PROMOTION_MANAGE).`,
            );
          }
          const result = salesService.listPromotions(
            {
              pagination: readPage(urlObj.searchParams),
              search: urlObj.searchParams.get('search') || '',
              status: urlObj.searchParams.get('status') || '',
            },
            { activeOnly: requestedActiveOnly },
          );
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'PROMOTION_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.createPromotion(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const promoStatusMatch = /^\/api\/promotions\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && promoStatusMatch) {
        const auth = authorize(req, 'PROMOTION_MANAGE');
        const body = await readJsonBody(req);
        const item = salesService.setPromotionStatus(
          auth.user,
          decodeURIComponent(promoStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const promoIdMatch = /^\/api\/promotions\/([^/]+)$/.exec(pathname);
      if (promoIdMatch) {
        const targetId = decodeURIComponent(promoIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'PROMOTION_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.updatePromotion(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'PROMOTION_MANAGE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng chương trình khuyến mãi. Hãy chuyển trạng thái sang Tạm dừng hoặc Kết thúc để bảo toàn lịch sử hóa đơn.',
          );
        }
      }

      // ─── PHASE 2 (BƯỚC 2a): VOUCHERS (Phiếu giảm giá riêng biệt với KM) ─────
      if (method === 'POST' && pathname === '/api/vouchers/bulk') {
        const auth = authorize(req, 'VOUCHER_MANAGE');
        const body = await readJsonBody(req);
        const result = salesService.bulkGenerateVouchers(auth.user, body);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/vouchers/validate') {
        authorize(req, 'POS_SELL');
        const body = await readJsonBody(req);
        const result = salesService.validateVoucher(
          body.code || body.voucherId,
          body.subtotal,
          body.customerId || null,
        );
        return sendJson(res, 200, {
          voucher: result.voucher,
          subtotal: result.subtotal,
          discountAmount: result.discountAmount,
          afterDiscount: result.afterDiscount,
          taxRate: result.taxRate,
          taxAmount: result.taxAmount,
          totalAmount: result.totalAmount,
        });
      }

      if (pathname === '/api/vouchers') {
        if (method === 'GET') {
          const requestedActiveOnly = urlObj.searchParams.get('activeOnly') === 'true';
          const auth = authenticate(req);
          const canManage = auth.permissions.includes('VOUCHER_MANAGE');
          const canSell = auth.permissions.includes('POS_SELL');
          if (requestedActiveOnly) {
            if (!canManage && !canSell) {
              try {
                repos.auditLogs?.append({
                  actor: auth.user,
                  action: 'SECURITY_BLOCKED',
                  entityType: 'RBAC',
                  entityId: 'VOUCHER_VIEW_POS',
                  detail: `Chặn truy cập trái phép (${auth.user.username} · ${auth.user.role_code}) vào GET ${pathname}?activeOnly=true.`,
                });
              } catch {}
              throw new ForbiddenException(
                `Vai trò ${auth.user.role_short_name} không có quyền xem Voucher áp dụng tại POS.`,
              );
            }
          } else if (!canManage) {
            try {
              repos.auditLogs?.append({
                actor: auth.user,
                action: 'SECURITY_BLOCKED',
                entityType: 'RBAC',
                entityId: 'VOUCHER_MANAGE',
                detail: `Chặn truy cập trái phép (${auth.user.username} · ${auth.user.role_code}) vào GET ${pathname}.`,
              });
            } catch {}
            throw new ForbiddenException(
              `Vai trò ${auth.user.role_short_name} không có quyền quản lý Voucher (yêu cầu VOUCHER_MANAGE).`,
            );
          }
          const result = salesService.listVouchers(
            {
              pagination: readPage(urlObj.searchParams),
              search: urlObj.searchParams.get('search') || '',
              status: urlObj.searchParams.get('status') || '',
            },
            { activeOnly: requestedActiveOnly },
          );
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'VOUCHER_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.createVoucher(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const voucherStatusMatch = /^\/api\/vouchers\/([^/]+)\/status$/.exec(pathname);
      if (method === 'PATCH' && voucherStatusMatch) {
        const auth = authorize(req, 'VOUCHER_MANAGE');
        const body = await readJsonBody(req);
        const item = salesService.setVoucherStatus(
          auth.user,
          decodeURIComponent(voucherStatusMatch[1]),
          body.status,
        );
        return sendJson(res, 200, { item });
      }

      const voucherIdMatch = /^\/api\/vouchers\/([^/]+)$/.exec(pathname);
      if (voucherIdMatch) {
        const targetId = decodeURIComponent(voucherIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'VOUCHER_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.updateVoucher(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'VOUCHER_MANAGE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng Voucher. Hãy chuyển trạng thái sang Tạm dừng hoặc Kết thúc để bảo toàn lịch sử đối soát.',
          );
        }
      }

      // ─── PHASE 2 (BƯỚC 2c): CASHIER SHIFTS (Mở ca / Chốt ca đối soát tiền) ──
      if (method === 'GET' && pathname === '/api/shifts/current') {
        const auth = authorize(req, 'SHIFT_MANAGE');
        return sendJson(res, 200, salesService.getCurrentShift(auth.user));
      }

      if (method === 'POST' && pathname === '/api/shifts/open') {
        const auth = authorize(req, 'SHIFT_MANAGE');
        const body = await readJsonBody(req);
        const item = salesService.openShift(auth.user, body);
        return sendJson(res, 201, { item });
      }

      const shiftMovementMatch = /^\/api\/shifts\/([^/]+)\/movements$/.exec(pathname);
      if (method === 'POST' && shiftMovementMatch) {
        const auth = authorize(req, 'SHIFT_MANAGE');
        const item = salesService.recordCashMovement(auth.user, decodeURIComponent(shiftMovementMatch[1]), await readJsonBody(req));
        return sendJson(res, 201, { item });
      }

      const shiftCloseMatch = /^\/api\/shifts\/([^/]+)\/close$/.exec(pathname);
      if (method === 'POST' && shiftCloseMatch) {
        const auth = authorize(req, 'SHIFT_MANAGE');
        const body = await readJsonBody(req);
        const item = salesService.closeShift(auth.user, decodeURIComponent(shiftCloseMatch[1]), body);
        return sendJson(res, 200, { item });
      }

      if (method === 'GET' && pathname === '/api/shifts') {
        const auth = authorize(req, 'SHIFT_MANAGE');
        const result = salesService.listShifts(auth.user, {
          cashierId: urlObj.searchParams.get('cashierId') || '',
          status: urlObj.searchParams.get('status') || '',
          ...readPage(urlObj.searchParams, 30),
        });
        return sendJson(res, 200, result);
      }

      // ─── M4: CUSTOMERS (Khách hàng cho POS & Tra cứu) ──────────────────────
      if (pathname === '/api/customers') {
        if (method === 'GET') {
          authorize(req, 'CUSTOMER_MANAGE');
          const result = salesService.listCustomers({
            pagination: readPage(urlObj.searchParams),
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'CUSTOMER_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.createCustomer(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const custHistoryMatch = /^\/api\/customers\/([^/]+)\/history$/.exec(pathname);
      if (method === 'GET' && custHistoryMatch) {
        authorize(req, 'CUSTOMER_MANAGE');
        return sendJson(res, 200, salesService.getCustomerHistory(decodeURIComponent(custHistoryMatch[1])));
      }

      const custPointsMatch = /^\/api\/customers\/([^/]+)\/points$/.exec(pathname);
      if (method === 'GET' && custPointsMatch) {
        authorize(req, 'LOYALTY_VIEW');
        const targetId = decodeURIComponent(custPointsMatch[1]);
        const limitRaw = urlObj.searchParams.get('limit');
        return sendJson(
          res,
          200,
          salesService.getCustomerPoints(targetId, {
            type: urlObj.searchParams.get('type') || '',
            limit: limitRaw ? Number(limitRaw) : 50,
          }),
        );
      }

      const custPointsAdjustMatch = /^\/api\/customers\/([^/]+)\/points\/adjust$/.exec(pathname);
      if (method === 'POST' && custPointsAdjustMatch) {
        const auth = authorize(req, 'LOYALTY_ADJUST');
        const targetId = decodeURIComponent(custPointsAdjustMatch[1]);
        const body = await readJsonBody(req);
        const headerKey = String(req.headers['idempotency-key'] || '').trim();
        const result = salesService.adjustCustomerPoints(auth.user, targetId, body, {
          idempotencyKey: headerKey || body.idempotencyKey || '',
        });
        if (result && result.idempotentReplay) {
          const { idempotentReplay, ...rest } = result;
          return sendJson(res, 200, { ...rest, idempotentReplay });
        }
        return sendJson(res, 201, result);
      }

      const custIdMatch = /^\/api\/customers\/([^/]+)$/.exec(pathname);
      if (custIdMatch) {
        const targetId = decodeURIComponent(custIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const auth = authorize(req, 'CUSTOMER_MANAGE');
          const body = await readJsonBody(req);
          const item = salesService.updateCustomer(auth.user, targetId, body);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'CUSTOMER_MANAGE');
          throw new ForbiddenException('Không cho phép xóa cứng khách hàng. Hãy chuyển trạng thái sang Tạm ngừng.');
        }
      }

      // ─── M4: POS CHECKOUT & ORDERS (BR-03, BR-04, BR-05, F-08A) ────────────
      if (pathname === '/api/pos/exceptions' && method === 'POST') {
        const auth = authorize(req, 'POS_SELL');
        return sendJson(res, 201, { item: salesService.recordPosException(auth.user, await readJsonBody(req)) });
      }
      if (pathname === '/api/pos/exceptions' && method === 'GET') {
        const auth = authenticate(req);
        const params = urlObj.searchParams;
        return sendJson(res, 200, posControlService.listExceptions(auth.user, {
          type: params.get('type') || '', actorId: params.get('actorId') || '',
          from: params.get('from') || '', to: params.get('to') || '',
        }));
      }

      if (method === 'POST' && ['/api/pos/checkout', '/api/pos/offline-reconcile', '/api/orders'].includes(pathname)) {
        if (!scope) authenticate(req);
        const data = await readJsonBody(req);
        const reconcile = pathname === '/api/pos/offline-reconcile';
        const body = reconcile ? data?.checkout : data;
        const requestKey = req.headers['idempotency-key'];
        resolveCheckoutIdempotencyKey(body?.idempotencyKey, requestKey);
        const auth = authorize(req, 'POS_SELL');
        const requestedRedeem = Number(body?.redeemPoints ?? body?.pointsRedeemed ?? 0);
        if (Number.isFinite(requestedRedeem) && requestedRedeem > 0 && !auth.permissions.includes('LOYALTY_VIEW')) {
          try {
            repos.auditLogs?.append({
              actor: auth.user,
              action: 'SECURITY_BLOCKED',
              entityType: 'Order',
              entityId: 'NEW_CHECKOUT',
              detail: `Tài khoản "${auth.user.username}" không có quyền LOYALTY_VIEW nhưng cố đổi ${requestedRedeem} điểm tại POS.`,
            });
          } catch {
            // Do not mask ForbiddenException if logging fails
          }
          throw new ForbiddenException('Bạn không có quyền sử dụng tính năng quy đổi điểm khách hàng.');
        }
        const offlineReconciliation = reconcile
          ? await posControlService.authorizeOfflineReconciliation(auth.user, data?.approval)
          : null;
        const result = salesService.checkout(auth.user, body, {
          idempotencyKey: requestKey,
          offlineReconciliation,
        });
        if (result && result.idempotentReplay) {
          const { idempotentReplay, ...item } = result;
          return sendJson(res, 200, { item, idempotentReplay });
        }
        return sendJson(res, 201, { item: result });
      }

      if (method === 'GET' && pathname === '/api/orders') {
        const auth = authorize(req, 'ORDER_VIEW');
        const result = salesService.listOrders(
          {
            pagination: readPage(urlObj.searchParams),
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
            paymentMethod: urlObj.searchParams.get('paymentMethod') || '',
            customerId: urlObj.searchParams.get('customerId') || '',
            fromDate: urlObj.searchParams.get('fromDate') || '',
            toDate: urlObj.searchParams.get('toDate') || '',
          },
          { actor: auth.user },
        );
        return sendJson(res, 200, result);
      }

      const orderPayMatch = /^\/api\/orders\/([^/]+)\/pay$/.exec(pathname);
      if (method === 'POST' && orderPayMatch) {
        const auth = authorize(req, 'POS_SELL');
        salesService.payOrder(auth.user, decodeURIComponent(orderPayMatch[1]));
      }

      const orderIdMatch = /^\/api\/orders\/([^/]+)$/.exec(pathname);
      if (orderIdMatch) {
        const targetId = decodeURIComponent(orderIdMatch[1]);
        if (method === 'GET') {
          const auth = authorize(req, 'ORDER_VIEW');
          const item = salesService.getOrder(targetId, {
            canViewCost: auth.permissions.includes('PRODUCT_COST_VIEW'),
          });
          return sendJson(res, 200, { item });
        }
        if (['PUT', 'PATCH', 'DELETE'].includes(method)) {
          authorize(req, 'ORDER_VIEW');
          salesService.forbidOrderMutation(targetId);
        }
      }

      // ─── M4: CUSTOMER RETURNS (Trả hàng trong hạn — BR-05 & BR-06) ─────────
      if (pathname === '/api/returns') {
        if (method === 'GET') {
          authorize(req, 'RETURN_CREATE');
          const result = salesService.listReturns({
            pagination: readPage(urlObj.searchParams),
            search: urlObj.searchParams.get('search') || '',
            status: urlObj.searchParams.get('status') || '',
            orderId: urlObj.searchParams.get('orderId') || '',
            fromDate: urlObj.searchParams.get('fromDate') || '',
            toDate: urlObj.searchParams.get('toDate') || '',
          });
          return sendJson(res, 200, result);
        }
        if (method === 'POST') {
          const auth = authorize(req, 'RETURN_CREATE');
          const body = await readJsonBody(req);
          const item = salesService.createReturn(auth.user, body);
          return sendJson(res, 201, { item });
        }
      }

      const returnApproveMatch = /^\/api\/returns\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && returnApproveMatch) {
        const auth = authorize(req, 'RETURN_APPROVE');
        const body = await readJsonBody(req);
        const item = salesService.approveReturn(auth.user, decodeURIComponent(returnApproveMatch[1]), {
          refundShiftId: body?.refundShiftId || '',
        });
        return sendJson(res, 200, { item });
      }

      const returnRejectMatch = /^\/api\/returns\/([^/]+)\/reject$/.exec(pathname);
      if (method === 'POST' && returnRejectMatch) {
        const auth = authorize(req, 'RETURN_APPROVE');
        const body = await readJsonBody(req);
        const item = salesService.rejectReturn(
          auth.user,
          decodeURIComponent(returnRejectMatch[1]),
          body.reason || '',
        );
        return sendJson(res, 200, { item });
      }

      const returnIdMatch = /^\/api\/returns\/([^/]+)$/.exec(pathname);
      if (returnIdMatch) {
        const targetId = decodeURIComponent(returnIdMatch[1]);
        if (method === 'GET') {
          authorize(req, 'RETURN_CREATE');
          const item = salesService.getReturn(targetId);
          return sendJson(res, 200, { item });
        }
        if (method === 'DELETE') {
          authorize(req, 'RETURN_APPROVE');
          throw new ForbiddenException(
            'Không cho phép xóa cứng phiếu trả hàng. Hãy dùng chức năng Từ chối (TuChoi) nếu phiếu đang Chờ duyệt.',
          );
        }
      }

      // ─── M5: DASHBOARD, FINANCIAL & INVENTORY REPORTS (BR-08 + RBAC) ───────
      if (method === 'GET' && pathname === '/api/reports/dashboard') {
        authorize(req, 'DASHBOARD_VIEW');
        authorize(req, 'REPORT_VIEW');
        authorize(req, 'REPORT_PROFIT');
        const result = reportService.getDashboard({
          days: urlObj.searchParams.get('days') || 7,
          fromDate: urlObj.searchParams.get('fromDate') || '',
          toDate: urlObj.searchParams.get('toDate') || '',
        });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/reports/sales') {
        authorize(req, 'REPORT_VIEW');
        authorize(req, 'REPORT_PROFIT');
        const result = reportService.getSalesReport({
          fromDate: urlObj.searchParams.get('fromDate') || '',
          toDate: urlObj.searchParams.get('toDate') || '',
          categoryCode: urlObj.searchParams.get('categoryCode') || '',
          groupBy: urlObj.searchParams.get('groupBy') || 'day',
        });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/reports/inventory') {
        const auth = authorize(req, 'INVENTORY_VIEW');
        const canViewValuation =
          auth.permissions.includes('REPORT_VIEW') &&
          auth.permissions.includes('REPORT_PROFIT') &&
          auth.permissions.includes('PRODUCT_COST_VIEW');
        const result = reportService.getInventoryReport(
          { categoryCode: urlObj.searchParams.get('categoryCode') || '' },
          { canViewValuation, actor: auth.user },
        );
        return sendJson(res, 200, result);
      }

      throw new NotFoundException(`Đường dẫn API không tồn tại: ${method} ${pathname}`);
    } catch (err) {
      return sendError(res, err);
    }
  }

  async function handleApiRequest(req, res, urlObj) {
    try {
      if (!req.headers.authorization || ['/api/auth/login', '/api/health', '/api/store-config', WEBHOOK_PATH].includes(urlObj.pathname)) {
        return await dispatch(req, res, urlObj, null);
      }
      const auth = authenticate(req, { allowMustChangePassword: true });
      const scope = branchService.context(auth.user, req.headers['x-branch-id'], req.headers['x-register-id']);
      req.branchId = scope.branchId;
      return await withBranchScope(scope, () => dispatch(req, res, urlObj, scope));
    } catch (error) {
      return sendError(res, error);
    }
  }
  handleApiRequest.b2bTransport = b2b.transport;
  return handleApiRequest;
}

module.exports = { createApiRouter };
