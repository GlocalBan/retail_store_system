'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { completeStaffOnboarding } = require('./complete-staff-onboarding.cjs');
const { createServer } = require('../server.js');

async function startServer() {
  const server = createServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const db = server.db;

  async function reqRaw(method, urlPath, { token, body, headers: extra = {} } = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, headers: res.headers, data };
  }

  async function loginAs(username, password = '123456') {
    const res = await reqRaw('POST', '/api/auth/login', { body: { username, password } });
    assert.equal(res.status, 200, `Login ${username} failed: ${JSON.stringify(res.data)}`);
    return res.data;
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(() => {
        db.close();
        resolve();
      });
    });
  }

  return { server, db, baseUrl, reqRaw, loginAs, close };
}

function addDaysYmd(days) {
  return new Date(Date.now() + 7 * 3600000 + days * 86400000).toISOString().slice(0, 10);
}

test('SEC-01: Static file allowlist blocks server source, package.json, tests & dotfiles with 403/404', async () => {
  const srv = await startServer();
  try {
    const blocked = [
      '/server.js',
      '/package.json',
      '/src/server/routes/api.js',
      '/src/server/dal/database.js',
      '/tests/m1-rbac-api.test.js',
      '/data/retailflow.sqlite',
      '/.env',
    ];
    for (const p of blocked) {
      const res = await srv.reqRaw('GET', p);
      assert.ok(res.status === 403 || res.status === 404, `Expected 403/404 for ${p}, got ${res.status}`);
    }
    const allowedIndex = await srv.reqRaw('GET', '/');
    assert.equal(allowedIndex.status, 200);
    const allowedClient = await srv.reqRaw('GET', '/src/core/api.js');
    assert.equal(allowedClient.status, 200);
  } finally {
    await srv.close();
  }
});

test('SEC-02: JWT token_version revokes active tokens immediately on password change, role change, or account lock', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const created = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: {
        fullName: 'Nhân viên kiểm thử JWT',
        username: 'jwt_rev_user',
        password: 'Password123',
        role: 'CASHIER',
        status: 'ACTIVE',
      },
    });
    assert.equal(created.status, 201);
    const staffId = created.data.item.id;

    // 1. Login -> change password -> old token revoked (401), rotated token works (200)
    const s1 = await srv.loginAs('jwt_rev_user', 'Password123');
    const cp = await srv.reqRaw('POST', '/api/auth/change-password', {
      token: s1.token,
      body: { currentPassword: 'Password123', newPassword: 'NewPassword456', confirmPassword: 'NewPassword456' },
    });
    assert.equal(cp.status, 200);
    assert.ok(cp.data.token);
    assert.equal((await srv.reqRaw('GET', '/api/auth/me', { token: s1.token })).status, 401);
    assert.equal((await srv.reqRaw('GET', '/api/auth/me', { token: cp.data.token })).status, 200);

    // 2. Role change bumps token_version -> rotated token revoked (401)
    const roleChg = await srv.reqRaw('PUT', `/api/staff/${staffId}`, {
      token: admin.token,
      body: { role: 'WAREHOUSE' },
    });
    assert.equal(roleChg.status, 200);
    assert.equal((await srv.reqRaw('GET', '/api/auth/me', { token: cp.data.token })).status, 401);

    // 3. Re-login -> Admin locks account -> token revoked (401)
    const s2 = await srv.loginAs('jwt_rev_user', 'NewPassword456');
    const lockRes = await srv.reqRaw('PATCH', `/api/staff/${staffId}/status`, {
      token: admin.token,
      body: { status: 'LOCKED' },
    });
    assert.equal(lockRes.status, 200);
    assert.equal((await srv.reqRaw('GET', '/api/auth/me', { token: s2.token })).status, 401);
  } finally {
    await srv.close();
  }
});

test('SEC-03: RBAC guards on BACKUP_MANAGE, SUPPLIER-only PO /respond, Draft PO isolation & SUPPLIER role binding', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const warehouse = await srv.loginAs('kho');
    const supplier = await srv.loginAs('ncc01');

    // Non-admin cannot access backup/restore
    assert.equal((await srv.reqRaw('GET', '/api/system/backup', { token: manager.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', '/api/system/restore', { token: manager.token, body: { data: {} } })).status, 403);

    // Creating a SUPPLIER account without a valid supplierId must fail 400
    const badSupUser = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: { fullName: 'NCC Lỗi', username: 'bad_ncc_user', password: 'Password123', role: 'SUPPLIER', status: 'ACTIVE' },
    });
    assert.equal(badSupUser.status, 400);

    // Create Draft PO for NCC003
    const poRes = await srv.reqRaw('POST', '/api/purchases', {
      token: warehouse.token,
      body: {
        supplierId: 'NCC003',
        note: 'Draft PO isolation test',
        items: [{ productId: 'SP006', qty: 5, unitCost: 45000, expiryDate: addDaysYmd(180) }],
      },
    });
    assert.equal(poRes.status, 201);
    const poId = poRes.data.item.id;

    // Supplier MUST NOT be able to view Draft PO before it is sent (404)
    assert.equal((await srv.reqRaw('GET', `/api/supplier-portal/purchases/${poId}`, { token: supplier.token })).status, 404);

    // Send PO to supplier
    assert.equal((await srv.reqRaw('POST', `/api/purchases/${poId}/send`, { token: warehouse.token, body: {} })).status, 200);

    // Internal roles (WAREHOUSE / MANAGER / ADMIN) MUST NOT be able to impersonate supplier on /respond (403)
    assert.equal(
      (await srv.reqRaw('POST', `/api/purchases/${poId}/respond`, { token: warehouse.token, body: { action: 'ACCEPT' } })).status,
      403,
    );
    assert.equal(
      (await srv.reqRaw('POST', `/api/purchases/${poId}/respond`, { token: manager.token, body: { action: 'ACCEPT' } })).status,
      403,
    );

    // Supplier responding with unitCost=0 must be rejected (400)
    const zeroCost = await srv.reqRaw('POST', `/api/purchases/${poId}/respond`, {
      token: supplier.token,
      body: { action: 'COUNTER', items: [{ productId: 'SP006', qty: 5, unitCost: 0 }] },
    });
    assert.equal(zeroCost.status, 400);
  } finally {
    await srv.close();
  }
});

test('SEC-04: Purchase & Supplier Return SoD + pending write-off/return batch over-reservation guard', async () => {
  const srv = await startServer();
  try {
    const manager = await srv.loginAs('quanly');
    const admin = await srv.loginAs('admin');
    const createMgr2 = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: { fullName: 'Quản lý 2', username: 'quanly2_sec', password: 'password123', role: 'MANAGER', status: 'ACTIVE' },
    });
    assert.equal(createMgr2.status, 201);
    const initialManager2 = await srv.loginAs('quanly2_sec', 'password123');
    const manager2 = await completeStaffOnboarding(srv.reqRaw, initialManager2.token, 'password123');

    // Manager creates Draft PO -> self-confirm MUST fail 403 SoD; Admin blocked 403; Manager2 confirms -> 200
    const poRes = await srv.reqRaw('POST', '/api/purchases', {
      token: manager.token,
      body: {
        supplierId: 'NCC003',
        note: 'SoD PO test',
        items: [{ productId: 'SP006', qty: 4, unitCost: 45000, expiryDate: addDaysYmd(180) }],
      },
    });
    assert.equal(poRes.status, 201);
    const poId = poRes.data.item.id;
    assert.equal((await srv.reqRaw('POST', `/api/purchases/${poId}/confirm`, { token: manager.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', `/api/purchases/${poId}/confirm`, { token: admin.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', `/api/purchases/${poId}/confirm`, { token: manager2.token })).status, 200);

    // Pending write-off + supplier return double-reservation guard
    const prodRes = await srv.reqRaw('POST', '/api/products', {
      token: manager.token,
      body: {
        name: 'SP Kiểm thử giữ chỗ lô',
        sku: 'SEC-RES-001',
        barcode: '8939990001119',
        categoryCode: 'DM01',
        unitCode: 'DVT01',
        supplierId: 'NCC001',
        salePrice: 30000,
        costPrice: 20000,
        stockQty: 5,
        minStock: 2,
        expiryDate: addDaysYmd(90),
      },
    });
    assert.equal(prodRes.status, 201);
    const batch = srv.db.prepare('SELECT id FROM product_batches WHERE product_id = ?').get(prodRes.data.item.id);

    // Reserve 3 of 5 units in a pending write-off
    const wo1 = await srv.reqRaw('POST', '/api/writeoffs', {
      token: manager.token,
      body: { reason: 'Hư hỏng đợt 1', items: [{ batchId: batch.id, qty: 3 }] },
    });
    assert.equal(wo1.status, 201);

    // Trying to reserve 3 more in a pending supplier return (> remaining 2 unreserved) MUST fail 400/409
    const srOver = await srv.reqRaw('POST', '/api/supplier-returns', {
      token: manager.token,
      body: { supplierId: 'NCC001', reason: 'Trả vượt tồn chưa giữ chỗ', items: [{ batchId: batch.id, qty: 3 }] },
    });
    assert.ok(srOver.status === 400 || srOver.status === 409, `Expected 400/409, got ${srOver.status}`);

    // Reserving 2 units succeeds -> manager self-approval MUST fail 403 SoD; admin blocked 403; manager2 succeeds 200
    const srOk = await srv.reqRaw('POST', '/api/supplier-returns', {
      token: manager.token,
      body: { supplierId: 'NCC001', reason: 'Trả phần còn lại', items: [{ batchId: batch.id, qty: 2 }] },
    });
    assert.equal(srOk.status, 201);
    assert.equal((await srv.reqRaw('POST', `/api/supplier-returns/${srOk.data.item.id}/approve`, { token: manager.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', `/api/supplier-returns/${srOk.data.item.id}/approve`, { token: admin.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', `/api/supplier-returns/${srOk.data.item.id}/approve`, { token: manager2.token })).status, 200);
  } finally {
    await srv.close();
  }
});

test('SEC-05: THAM_SO range validation, backup invariant rejection, supplier deactivation guard & product badge enrichment', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');

    // 1. Out-of-range THAM_SO values rejected with 400
    const badTs = await srv.reqRaw('PUT', '/api/tham-so', {
      token: admin.token,
      body: { items: [{ maThamSo: 'SoNgayCanhBaoCanDate', giaTri: -5 }] },
    });
    assert.equal(badTs.status, 400);
    const badAuditThresh = await srv.reqRaw('PUT', '/api/tham-so', {
      token: admin.token,
      body: { items: [{ maThamSo: 'NguongDuyetKiemKeAdmin', giaTri: -100 }] },
    });
    assert.equal(badAuditThresh.status, 400);

    // 2. Backup restore rejects tampered negative stock (CHECK constraint) AND salable batch drift (INVALID_BACKUP_INVARIANT)
    const backup = await srv.reqRaw('GET', '/api/system/backup', { token: admin.token });
    assert.equal(backup.status, 200);
    const tamperedNeg = structuredClone(backup.data);
    tamperedNeg.data.products[0].stock_qty = -10;
    const restoreNeg = await srv.reqRaw('POST', '/api/system/restore', { token: admin.token, body: tamperedNeg });
    assert.equal(restoreNeg.status, 400);

    const tamperedDrift = structuredClone(backup.data);
    tamperedDrift.data.products[0].stock_qty = Number(tamperedDrift.data.products[0].stock_qty || 0) + 50;
    const restoreDrift = await srv.reqRaw('POST', '/api/system/restore', { token: admin.token, body: tamperedDrift });
    assert.equal(restoreDrift.status, 400);
    assert.equal(restoreDrift.data?.error?.code, 'INVALID_BACKUP_INVARIANT');

    // 3. Supplier with active sent PO cannot be deactivated (409)
    const poRes = await srv.reqRaw('POST', '/api/purchases', {
      token: manager.token,
      body: {
        supplierId: 'NCC003',
        note: 'Open PO blocks supplier deactivation',
        items: [{ productId: 'SP006', qty: 2, unitCost: 45000, expiryDate: addDaysYmd(120) }],
      },
    });
    assert.equal(poRes.status, 201);
    assert.equal(
      (await srv.reqRaw('POST', `/api/purchases/${poRes.data.item.id}/send`, { token: manager.token, body: {} })).status,
      200,
    );
    assert.equal(
      (await srv.reqRaw('PATCH', '/api/suppliers/NCC003/status', { token: admin.token, body: { status: 'NgungHopTac' } })).status,
      403,
    );
    const deactSup = await srv.reqRaw('PATCH', '/api/suppliers/NCC003/status', {
      token: manager.token,
      body: { status: 'NgungHopTac' },
    });
    assert.equal(deactSup.status, 409);

    // 4. PRODUCT-scoped promo requires >= 1 productId
    const emptyProdPromo = await srv.reqRaw('POST', '/api/promotions', {
      token: manager.token,
      body: {
        code: 'EMPTYPROD',
        name: 'KM rỗng SP',
        scope: 'PRODUCT',
        productIds: [],
        discountType: 'PERCENT',
        discountValue: 10,
        startDate: addDaysYmd(-1),
        endDate: addDaysYmd(10),
        usageLimit: 10,
      },
    });
    assert.equal(emptyProdPromo.status, 400);

    // 5. Walk-in voucher with per-customer cap and multi-use pool requires customer selection
    const vc = await srv.reqRaw('POST', '/api/vouchers', {
      token: manager.token,
      body: {
        code: 'MEMONLY20',
        name: 'Voucher chỉ khách thành viên',
        discountType: 'FIXED',
        discountValue: 10000,
        minOrderAmount: 20000,
        startDate: addDaysYmd(-1),
        endDate: addDaysYmd(10),
        usageLimit: 50,
        maxUsesPerCustomer: 1,
      },
    });
    assert.equal(vc.status, 201);
    const walkInVal = await srv.reqRaw('POST', '/api/vouchers/validate', {
      token: cashier.token,
      body: { code: 'MEMONLY20', subtotal: 50000, customerId: null },
    });
    assert.equal(walkInVal.status, 400);

    // 6. Products endpoint enriches near-expiry / promo metadata fields
    const prodList = await srv.reqRaw('GET', '/api/products?status=DangKinhDoanh', { token: cashier.token });
    assert.equal(prodList.status, 200);
    assert.ok(prodList.data.items.length > 0);
    const first = prodList.data.items[0];
    assert.equal(typeof first.isNearExpiry, 'boolean');
    assert.equal(typeof first.nearExpiryQty, 'number');
    assert.equal(typeof first.expiredBatchQty, 'number');
    assert.ok('activePromo' in first);
  } finally {
    await srv.close();
  }
});

test('SEC-06: Expired batch sweep appends HET_HAN_KHOA_LO ledger movement & inventory valuation respects REPORT_PROFIT', async () => {
  const srv = await startServer();
  try {
    const manager = await srv.loginAs('quanly');
    const warehouse = await srv.loginAs('kho');

    // Create a product then backdate its batch expiry to yesterday so sweep quarantines it
    const created = await srv.reqRaw('POST', '/api/products', {
      token: manager.token,
      body: {
        name: 'Sữa tươi hết hạn sweep',
        sku: 'SEC-SWEEP-01',
        barcode: '8939990002222',
        categoryCode: 'DM01',
        unitCode: 'DVT01',
        supplierId: 'NCC001',
        salePrice: 25000,
        costPrice: 18000,
        stockQty: 6,
        minStock: 2,
        expiryDate: addDaysYmd(30),
      },
    });
    assert.equal(created.status, 201);
    const pid = created.data.item.id;
    srv.db
      .prepare('UPDATE product_batches SET expiry_date = ? WHERE product_id = ?')
      .run(addDaysYmd(-2), pid);

    // Trigger sweep via near-expiry endpoint
    const sweepRes = await srv.reqRaw('GET', '/api/batches/near-expiry', { token: manager.token });
    assert.equal(sweepRes.status, 200);

    // Product salable stock becomes 0 AND immutable HET_HAN_KHOA_LO movement is recorded
    const afterProd = srv.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(pid);
    assert.equal(afterProd.stock_qty, 0);
    const sweepMove = srv.db
      .prepare("SELECT * FROM stock_movements WHERE product_id = ? AND doc_type = 'HET_HAN_KHOA_LO'")
      .get(pid);
    assert.ok(sweepMove, 'sweepExpiredBatches must append HET_HAN_KHOA_LO stock movement');
    assert.equal(sweepMove.stock_before, 6);
    assert.equal(sweepMove.delta, -6);
    assert.equal(sweepMove.stock_after, 0);

    // WAREHOUSE can read stock quantities on /api/reports/inventory (200) but cost valuation is stripped (no REPORT_PROFIT), and /api/reports/dashboard is forbidden (403)
    const whInv = await srv.reqRaw('GET', '/api/reports/inventory', { token: warehouse.token });
    assert.equal(whInv.status, 200);
    assert.equal(whInv.data.summary.totalCostValue, undefined);
    assert.equal(whInv.data.items[0]?.costPrice, undefined);
    assert.equal(whInv.data.canViewValuation, false);
    assert.equal((await srv.reqRaw('GET', '/api/reports/dashboard', { token: warehouse.token })).status, 403);
  } finally {
    await srv.close();
  }
});
