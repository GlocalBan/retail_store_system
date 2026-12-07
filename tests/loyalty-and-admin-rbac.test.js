'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { completeStaffOnboarding } = require('./complete-staff-onboarding.cjs');
const { createServer } = require('../server.js');

async function startServer(options = {}) {
  const server = createServer({ dbPath: ':memory:', ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const db = server.db;

  async function reqRaw(method, urlPath, { token, body, rawBody, headers: extra = {} } = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payloadBody;
    if (rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      payloadBody = rawBody;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payloadBody = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: payloadBody,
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

  async function openShift(token, openingCash = 500000) {
    const res = await reqRaw('POST', '/api/shifts/open', { token, body: { openingCash } });
    if (res.status === 409) return null;
    assert.equal(res.status, 201, `Open shift failed: ${JSON.stringify(res.data)}`);
    return res.data.item || res.data.shift;
  }

  async function createSecondManager(adminToken, username = 'quanly2') {
    const res = await reqRaw('POST', '/api/staff', {
      token: adminToken,
      body: {
        fullName: `Quản lý độc lập (${username})`,
        username,
        password: 'password123',
        role: 'MANAGER',
        status: 'ACTIVE',
      },
    });
    assert.equal(res.status, 201, `Create manager ${username} failed: ${JSON.stringify(res.data)}`);
    const login = await loginAs(username, 'password123');
    return completeStaffOnboarding(reqRaw, login.token, 'password123');
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(() => {
        db.close();
        resolve();
      });
    });
  }

  return { server, db, baseUrl, reqRaw, loginAs, openShift, createSecondManager, close };
}

function addDaysYmd(days) {
  return new Date(Date.now() + 7 * 3600000 + days * 86400000).toISOString().slice(0, 10);
}

test('LA-01 (AC-01..AC-03): Strict 4-permission ADMIN RBAC, SECURITY_BLOCKED logging & independent MANAGER audit approval', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const warehouse = await srv.loginAs('kho');
    const manager2 = await srv.createSecondManager(admin.token, 'quanly2_audit');

    assert.deepEqual([...admin.user.permissions].sort(), [
      'AUDIT_LOG_VIEW',
      'BACKUP_MANAGE',
      'STAFF_MANAGE',
      'THAM_SO_MANAGE',
    ]);

    // 4 allowed admin system routes -> 200
    for (const path of ['/api/staff', '/api/tham-so', '/api/audit-logs', '/api/system/backup']) {
      const okRes = await srv.reqRaw('GET', path, { token: admin.token });
      assert.equal(okRes.status, 200, `ADMIN should access ${path}, got ${okRes.status}`);
    }

    // Operational routes strictly forbidden (403) for ADMIN + SECURITY_BLOCKED logged
    const blockedRoutes = [
      ['GET', '/api/products'],
      ['POST', '/api/pos/checkout', { items: [] }],
      ['GET', '/api/orders'],
      ['GET', '/api/purchases'],
      ['GET', '/api/stock-audits'],
      ['GET', '/api/returns'],
      ['GET', '/api/customers'],
      ['GET', '/api/customers/KH001/points'],
      ['POST', '/api/customers/KH001/points/adjust', { deltaPoints: 5, reason: 'Kiểm thử phân quyền' }],
      ['GET', '/api/reports/dashboard'],
      ['GET', '/api/reports/sales'],
      ['GET', '/api/vouchers'],
      ['GET', '/api/supplier-portal/purchases'],
    ];
    for (const [method, urlPath, body] of blockedRoutes) {
      const r = await srv.reqRaw(method, urlPath, { token: admin.token, body });
      assert.equal(r.status, 403, `Expected ADMIN 403 on ${method} ${urlPath}, got ${r.status}`);
    }

    const secLogs = srv.db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'SECURITY_BLOCKED' AND actor_username = 'admin'")
      .get();
    assert.ok(secLogs.cnt >= blockedRoutes.length, 'Expected SECURITY_BLOCKED audit rows for blocked admin attempts');

    // High-value stock audit approval belongs to independent second MANAGER (not creator/recount, not ADMIN)
    const prod = (
      await srv.reqRaw('POST', '/api/products', {
        token: manager.token,
        body: {
          name: 'SP Kiểm kê phân quyền độc lập',
          sku: 'LA-AUD-001',
          barcode: '8939990009014',
          categoryCode: 'DM01',
          unitCode: 'DVT01',
          supplierId: 'NCC001',
          salePrice: 150000,
          costPrice: 120000,
          stockQty: 30,
          minStock: 2,
          expiryDate: addDaysYmd(120),
        },
      })
    ).data.item;

    const audit = (
      await srv.reqRaw('POST', '/api/stock-audits', {
        token: manager.token,
        body: {
          mode: 'BLIND',
          scopeType: 'MANUAL',
          assignedTo: 'NV004',
          note: 'Kiểm kê giá trị lớn',
          items: [{ productId: prod.id }],
        },
      })
    ).data.item;

    // 25 units missing * 120,000 = 3,000,000 >= NguongDuyetKiemKeAdmin (2,000,000)
    await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/count`, {
      token: warehouse.token,
      body: { items: [{ productId: prod.id, actualQty: 5, reasonCode: 'HU_HONG', reason: 'Hư hỏng vòng 1' }] },
    });
    const r2 = await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/recount`, {
      token: manager.token,
      body: { items: [{ productId: prod.id, actualQty: 5, reasonCode: 'HU_HONG', reason: 'Khớp vòng 2' }] },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.item.requiresAdminApproval, true);

    assert.equal((await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/approve`, { token: manager.token })).status, 403);
    assert.equal((await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/approve`, { token: admin.token })).status, 403);

    const okApprove = await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/approve`, { token: manager2.token });
    assert.equal(okApprove.status, 200, JSON.stringify(okApprove.data));
    assert.equal(okApprove.data.item.status, 'DaDuyet');
  } finally {
    await srv.close();
  }
});

test('LA-02 (AC-04..AC-06): Loyalty Pre-VAT redemption, Promo/Voucher stacking, earn math & guardrails', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');
    await srv.openShift(cashier.token);

    const cfgRes = await srv.reqRaw('GET', '/api/store-config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.storeConfig.loyaltyEnabled, true);
    assert.equal(cfgRes.data.storeConfig.loyaltyEarnAmountPerPoint, 20000);
    assert.equal(cfgRes.data.storeConfig.loyaltyPointValue, 1000);
    assert.equal(cfgRes.data.storeConfig.loyaltyMinRedeemPoints, 10);
    assert.equal(cfgRes.data.storeConfig.loyaltyMaxRedeemPct, 50);

    // Seeded KH001 starts with 50 pts
    const kh1PtsBefore = await srv.reqRaw('GET', '/api/customers/KH001/points', { token: cashier.token });
    assert.equal(kh1PtsBefore.status, 200);
    assert.equal(kh1PtsBefore.data.customer.loyaltyPoints, 50);
    assert.ok(kh1PtsBefore.data.items.some((tx) => tx.id === 'PT-SEED-KH001'));

    const prod = (
      await srv.reqRaw('POST', '/api/products', {
        token: manager.token,
        body: {
          name: 'SP Loyalty Stack',
          sku: 'LA-STK-001',
          barcode: '8939990009021',
          categoryCode: 'DM01',
          unitCode: 'DVT01',
          supplierId: 'NCC001',
          salePrice: 100000,
          costPrice: 60000,
          stockQty: 20,
          minStock: 2,
          expiryDate: addDaysYmd(120),
        },
      })
    ).data.item;

    const promo = (
      await srv.reqRaw('POST', '/api/promotions', {
        token: manager.token,
        body: {
          code: 'LOYAL10',
          name: 'Giảm 10k đơn hàng',
          scope: 'INVOICE',
          discountType: 'FIXED',
          discountValue: 10000,
          minOrderAmount: 50000,
          startDate: addDaysYmd(-1),
          endDate: addDaysYmd(10),
          usageLimit: 50,
          status: 'DangDienRa',
        },
      })
    ).data.item;

    // Guardrail checks:
    // 1. Below minRedeemPoints (5 < 10) -> 400
    assert.equal(
      (
        await srv.reqRaw('POST', '/api/pos/checkout', {
          token: cashier.token,
          body: {
            customerId: 'KH001',
            redeemPoints: 5,
            paymentMethod: 'VIETQR',
            paymentRef: 'QR-FAIL-MIN',
            items: [{ productId: prod.id, qty: 1 }],
          },
        })
      ).status,
      400,
    );
    const prod50k = (
      await srv.reqRaw('POST', '/api/products', {
        token: manager.token,
        body: {
          name: 'SP Loyalty 50k',
          sku: 'LA-STK-50K',
          barcode: '8939990009045',
          categoryCode: 'DM01',
          unitCode: 'DVT01',
          supplierId: 'NCC001',
          salePrice: 50000,
          costPrice: 30000,
          stockQty: 10,
          minStock: 2,
          expiryDate: addDaysYmd(120),
        },
      })
    ).data.item;

    // 2. Exceeds maxRedeemPct 50% (50k * 50% = 25k -> 30 pts <= 50 balance but > 25 cap) -> 400
    assert.equal(
      (
        await srv.reqRaw('POST', '/api/pos/checkout', {
          token: cashier.token,
          body: {
            customerId: 'KH001',
            redeemPoints: 30,
            paymentMethod: 'VIETQR',
            paymentRef: 'QR-FAIL-MAX',
            items: [{ productId: prod50k.id, qty: 1 }],
          },
        })
      ).status,
      400,
    );
    // 3. Insufficient points on KH002 (has 25 pts, tries 30 pts on 200k order) -> 409 INSUFFICIENT_POINTS
    const insuffRes = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      body: {
        customerId: 'KH002',
        redeemPoints: 30,
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-FAIL-INSUFF',
        items: [{ productId: prod.id, qty: 2 }],
      },
    });
    assert.equal(insuffRes.status, 409);
    assert.equal(insuffRes.data?.error?.code, 'INSUFFICIENT_POINTS');

    // Valid Checkout stacking Promotion (10k) + Points (20 pts = 20k) on subtotal 100k:
    // afterPromo = 90k -> pointsDiscount = 20k (<= 50% of 90k = 45k)
    // afterDiscount = 70k -> VAT 8% = 5,600 -> totalAmount = 75,600
    // pointsEarned = floor(75,600 / 20,000) = 3 pts
    const idemKey = `pos-loyal-${Date.now()}`;
    const ck = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      headers: { 'Idempotency-Key': idemKey },
      body: {
        customerId: 'KH001',
        promotionCode: promo.code,
        redeemPoints: 20,
        paymentMethod: 'CASH',
        cashReceived: 100000,
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(ck.status, 201, JSON.stringify(ck.data));
    const ord = ck.data.item;
    assert.equal(ord.subtotal, 100000);
    assert.equal(ord.invoiceDiscount, 10000);
    assert.equal(ord.pointsRedeemed, 20);
    assert.equal(ord.pointsDiscount, 20000);
    assert.equal(ord.taxAmount, 5600);
    assert.equal(ord.totalAmount, 75600);
    assert.equal(ord.pointsEarned, 3);
    assert.equal(ord.customerBalanceAfter, 33); // 50 - 20 + 3

    // Idempotency replay with exact same payload -> 200; differing redeemPoints -> 409 conflict
    const replay = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      headers: { 'Idempotency-Key': idemKey },
      body: {
        customerId: 'KH001',
        promotionCode: promo.code,
        redeemPoints: 20,
        paymentMethod: 'CASH',
        cashReceived: 100000,
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);

    const conflict = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      headers: { 'Idempotency-Key': idemKey },
      body: {
        customerId: 'KH001',
        promotionCode: promo.code,
        redeemPoints: 10,
        paymentMethod: 'CASH',
        cashReceived: 100000,
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(conflict.status, 409);

    // Disable loyalty via THAM_SO -> checkout with redeemPoints blocked 400; checkout without redeem earns 0 pts
    const disableRes = await srv.reqRaw('PUT', '/api/tham-so', {
      token: admin.token,
      body: { items: [{ maThamSo: 'TichDiemKichHoat', giaTri: 'false' }] },
    });
    assert.equal(disableRes.status, 200);
    assert.equal(
      (
        await srv.reqRaw('POST', '/api/pos/checkout', {
          token: cashier.token,
          body: {
            customerId: 'KH001',
            redeemPoints: 10,
            paymentMethod: 'VIETQR',
            paymentRef: 'QR-DISABLED-REDEEM',
            items: [{ productId: prod.id, qty: 1 }],
          },
        })
      ).status,
      400,
    );
    const ckNoEarn = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      body: {
        customerId: 'KH001',
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-DISABLED-EARN',
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(ckNoEarn.status, 201);
    assert.equal(ckNoEarn.data.item.pointsEarned, 0);
  } finally {
    await srv.close();
  }
});

test('LA-03 (AC-07..AC-10): Zero-loss return settlement (shortfall deduction), partial return pro-rata & NĐ 70/2025 reporting', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');
    await srv.openShift(cashier.token, 500000);

    // Isolate orders/returns for crisp report accounting verification
    srv.db.exec('DELETE FROM return_items; DELETE FROM returns; DELETE FROM order_items; DELETE FROM orders;');

    const prod = (
      await srv.reqRaw('POST', '/api/products', {
        token: manager.token,
        body: {
          name: 'SP ZeroLoss Return',
          sku: 'LA-RET-001',
          barcode: '8939990009038',
          categoryCode: 'DM01',
          unitCode: 'DVT01',
          supplierId: 'NCC001',
          salePrice: 200000,
          costPrice: 120000,
          stockQty: 20,
          minStock: 2,
          expiryDate: addDaysYmd(120),
        },
      })
    ).data.item;

    // Fresh customer with 0 pts buys 1 unit (200k + 8% VAT = 216,000 -> earns 10 pts)
    const custRes = await srv.reqRaw('POST', '/api/customers', {
      token: cashier.token,
      body: { name: 'Khách Thiếu Điểm', phone: '0988777666', email: 'thieudiem@test.vn' },
    });
    assert.equal(custRes.status, 201);
    const cust = custRes.data.item;

    const ck1 = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      body: {
        customerId: cust.id,
        paymentMethod: 'CASH',
        cashReceived: 250000,
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(ck1.status, 201);
    assert.equal(ck1.data.item.totalAmount, 216000);
    assert.equal(ck1.data.item.pointsEarned, 10);
    assert.equal(ck1.data.item.customerBalanceAfter, 10);

    // Simulate customer spent 6 of the 10 earned pts via manager adjust (-6), leaving only 4 pts
    await srv.reqRaw('POST', `/api/customers/${cust.id}/points/adjust`, {
      token: manager.token,
      body: { deltaPoints: -6, reason: 'Khách đã tiêu 6 điểm trước khi trả hàng' },
    });

    // Cashier creates return for full order (216,000 base refund); manager approves -> SoD 200
    // Should claw back 4 pts, shortfall = 6 pts * 1,000 = 6,000 ₫ -> cash refund = 210,000 ₫, customer balance = 0
    const ret1 = await srv.reqRaw('POST', '/api/returns', {
      token: cashier.token,
      body: {
        orderId: ck1.data.item.id,
        reason: 'Trả hàng sau khi đã tiêu bớt điểm',
        restock: true,
        items: [{ productId: prod.id, qty: 1 }],
      },
    });
    assert.equal(ret1.status, 201);
    const app1 = await srv.reqRaw('POST', `/api/returns/${ret1.data.item.id}/approve`, { token: manager.token });
    assert.equal(app1.status, 200, JSON.stringify(app1.data));
    assert.equal(app1.data.item.pointsClawback, 4);
    assert.equal(app1.data.item.pointShortfallDeduction, 6000);
    assert.equal(app1.data.item.baseRefundAmount, 216000);
    assert.equal(app1.data.item.refundAmount, 210000);

    const custPtsAfter = await srv.reqRaw('GET', `/api/customers/${cust.id}/points`, { token: cashier.token });
    assert.equal(custPtsAfter.data.customer.loyaltyPoints, 0);

    // Check Shift metrics (via MANAGER view, since CASHIER active shift masks figures for Blind Shift Close):
    const shiftsRes = await srv.reqRaw('GET', '/api/shifts', { token: manager.token });
    assert.equal(shiftsRes.status, 200);
    const activeShift = shiftsRes.data.items.find((s) => s.status === 'DangMo');
    assert.ok(activeShift);
    assert.equal(activeShift.cashSales, 216000);
    assert.equal(activeShift.cashRefunds, 210000);

    // Check Sales Report (NĐ 70/2025): revenue/VAT deducts full 216,000 base refund (200,000 preTax + 16,000 VAT -> net = 0!)
    const today = addDaysYmd(0);
    const rep = await srv.reqRaw('GET', `/api/reports/sales?fromDate=${today}&toDate=${today}`, {
      token: manager.token,
    });
    assert.equal(rep.status, 200);
    assert.equal(rep.data.summary.grossRevenuePreTax, 200000);
    assert.equal(rep.data.summary.refundPreTax, 200000);
    assert.equal(rep.data.summary.refundTax, 16000);
    assert.equal(rep.data.summary.netRevenuePreTax, 0);
    assert.equal(rep.data.summary.netTax, 0);
    assert.equal(rep.data.summary.pointShortfallRecovery, 6000);
    assert.equal(rep.data.summary.netCashRefund, 210000);
    assert.ok(rep.data.loyaltyLiability && typeof rep.data.loyaltyLiability.totalOutstandingPoints === 'number');

    // Partial return pro-rata restore/clawback: 2 units, redeem 20 pts on KH001 -> return 1 then 1
    // subtotal = 400k, pointsDiscount = 20k -> afterDiscount = 380k -> VAT 8% = 30,400 -> total = 410,400 -> earn = 20 pts
    const ck2 = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      body: {
        customerId: 'KH001',
        redeemPoints: 20,
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-PARTIAL-LOYAL',
        items: [{ productId: prod.id, qty: 2 }],
      },
    });
    assert.equal(ck2.status, 201);
    assert.equal(ck2.data.item.pointsEarned, 20);
    const balAfterCk2 = ck2.data.item.customerBalanceAfter; // 50 - 20 + 20 = 50

    const retP1 = (
      await srv.reqRaw('POST', '/api/returns', {
        token: cashier.token,
        body: {
          orderId: ck2.data.item.id,
          reason: 'Trả 1 cái lần 1',
          restock: true,
          items: [{ productId: prod.id, qty: 1 }],
        },
      })
    ).data.item;
    const appP1 = (await srv.reqRaw('POST', `/api/returns/${retP1.id}/approve`, { token: manager.token })).data.item;
    assert.equal(appP1.pointsRestored, 10);
    assert.equal(appP1.pointsClawback, 10);

    const retP2 = (
      await srv.reqRaw('POST', '/api/returns', {
        token: cashier.token,
        body: {
          orderId: ck2.data.item.id,
          reason: 'Trả 1 cái lần 2',
          restock: true,
          items: [{ productId: prod.id, qty: 1 }],
        },
      })
    ).data.item;
    const appP2 = (await srv.reqRaw('POST', `/api/returns/${retP2.id}/approve`, { token: manager.token })).data.item;
    assert.equal(appP2.pointsRestored, 10);
    assert.equal(appP2.pointsClawback, 10);

    const kh1Final = await srv.reqRaw('GET', '/api/customers/KH001/points', { token: admin ? manager.token : cashier.token });
    assert.equal(kh1Final.data.customer.loyaltyPoints, balAfterCk2); // net 0 change after full return
  } finally {
    await srv.close();
  }
});

test('LA-04 (AC-11..AC-12): Manual LOYALTY_ADJUST idempotency, RBAC & DB append-only triggers', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');

    // Only MANAGER can adjust points; CASHIER and ADMIN get 403
    assert.equal(
      (
        await srv.reqRaw('POST', '/api/customers/KH002/points/adjust', {
          token: cashier.token,
          body: { deltaPoints: 10, reason: 'Thu ngân thử cộng điểm' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await srv.reqRaw('POST', '/api/customers/KH002/points/adjust', {
          token: admin.token,
          body: { deltaPoints: 10, reason: 'Admin thử cộng điểm' },
        })
      ).status,
      403,
    );

    const idemKey = `adj-${Date.now()}`;
    const adj1 = await srv.reqRaw('POST', '/api/customers/KH002/points/adjust', {
      token: manager.token,
      headers: { 'Idempotency-Key': idemKey },
      body: { deltaPoints: 15, reason: 'Bù điểm sự cố POS' },
    });
    assert.equal(adj1.status, 201);
    assert.equal(adj1.data.customer.loyaltyPoints, 40); // 25 + 15
    assert.equal(adj1.data.transaction.type, 'ADJUST');

    // Replay returns 200 without double crediting
    const replay = await srv.reqRaw('POST', '/api/customers/KH002/points/adjust', {
      token: manager.token,
      headers: { 'Idempotency-Key': idemKey },
      body: { deltaPoints: 15, reason: 'Bù điểm sự cố POS' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);
    assert.equal(replay.data.customer.loyaltyPoints, 40);

    // Negative balance blocked with 409 INSUFFICIENT_POINTS
    const negRes = await srv.reqRaw('POST', '/api/customers/KH002/points/adjust', {
      token: manager.token,
      body: { deltaPoints: -999, reason: 'Thử trừ quá số dư' },
    });
    assert.equal(negRes.status, 409);
    assert.equal(negRes.data?.error?.code, 'INSUFFICIENT_POINTS');

    // DB append-only trigger blocks UPDATE and DELETE on customer_point_transactions
    assert.throws(() => {
      srv.db.prepare("UPDATE customer_point_transactions SET delta_points = 999 WHERE customer_id = 'KH002'").run();
    }, /append-only/);
    assert.throws(() => {
      srv.db.prepare("DELETE FROM customer_point_transactions WHERE customer_id = 'KH002'").run();
    }, /append-only/);
  } finally {
    await srv.close();
  }
});

test('LA-05 (AC-13..AC-15 & S1..S7): Mass Assignment, Anti-Point Skimming, Prototype Pollution, JWT alg:none, CSP, Rate Limit & Backup Invariants', async () => {
  const srv = await startServer({ rateLimit: { maxFailedAttempts: 3, ipMaxFailedAttempts: 10, windowMs: 60000, lockMs: 60000 } });
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');
    await srv.openShift(cashier.token);

    // S1: Mass Assignment on customer create/update -> 403 + SECURITY_BLOCKED
    const maCreate = await srv.reqRaw('POST', '/api/customers', {
      token: cashier.token,
      body: { name: 'Hacker Điểm', phone: '0911000111', loyaltyPoints: 99999 },
    });
    assert.equal(maCreate.status, 403);
    const maUpdate = await srv.reqRaw('PATCH', '/api/customers/KH001', {
      token: cashier.token,
      body: { name: 'KH001 Modified', loyalty_points: 5000 },
    });
    assert.equal(maUpdate.status, 403);

    // S2: Anti-Point Skimming (cashier phone/email match on customer) -> 403 + SECURITY_BLOCKED persisted outside TX
    const staffCust = (
      await srv.reqRaw('POST', '/api/customers', {
        token: manager.token,
        body: { name: 'Thu Ngân Giả Khách', phone: cashier.user.phone || '0901000003' },
      })
    ).data.item;
    const skimRes = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: cashier.token,
      body: {
        customerId: staffCust.id,
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-SKIM-01',
        items: [{ productId: 'SP001', qty: 1 }],
      },
    });
    assert.equal(skimRes.status, 403);
    const skimLog = srv.db
      .prepare("SELECT action, entity_id FROM audit_logs WHERE action = 'SECURITY_BLOCKED' AND entity_id = ?")
      .get(staffCust.id);
    assert.ok(skimLog, 'Anti-Point Skimming block must be persisted to audit_logs outside rolled-back TX');

    // S3: Prototype pollution payload stripped safely
    const ppRes = await srv.reqRaw('POST', '/api/customers', {
      token: manager.token,
      rawBody: '{"name":"Khách Bình Thường","phone":"0977888999","__proto__":{"isAdminBypass":true}}',
    });
    assert.equal(ppRes.status, 201);
    assert.equal(({}).isAdminBypass, undefined);

    // S4: JWT alg=none rejected with 401; CSP present without X-Frame-Options
    const headerNone = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payloadFake = Buffer.from(
      JSON.stringify({
        sub: admin.user.id,
        username: 'admin',
        role: 'ADMIN',
        tv: 1,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString('base64url');
    assert.equal(
      (await srv.reqRaw('GET', '/api/auth/me', { token: `${headerNone}.${payloadFake}.` })).status,
      401,
    );

    const indexRes = await fetch(`${srv.baseUrl}/index.html`);
    const csp = indexRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'self'/);
    assert.equal(indexRes.headers.get('x-frame-options'), null);

    // S5: Change-password rate limit -> 429 + AUTH_RATE_LIMITED
    for (let i = 0; i < 3; i++) {
      const badCp = await srv.reqRaw('POST', '/api/auth/change-password', {
        token: cashier.token,
        body: { currentPassword: 'wrong-password', newPassword: 'newpassword1', confirmPassword: 'newpassword1' },
      });
      assert.equal(badCp.status, 400);
    }
    const limitedCp = await srv.reqRaw('POST', '/api/auth/change-password', {
      token: cashier.token,
      body: { currentPassword: 'wrong-password', newPassword: 'newpassword1', confirmPassword: 'newpassword1' },
    });
    assert.equal(limitedCp.status, 429);
    const rateLog = srv.db
      .prepare("SELECT action FROM audit_logs WHERE action = 'AUTH_RATE_LIMITED'")
      .get();
    assert.ok(rateLog, 'AUTH_RATE_LIMITED must be logged on 429');

    // S6: Backup/restore preserves loyalty ledger & rejects negative/drift tampering
    const bk = await srv.reqRaw('GET', '/api/system/backup', { token: admin.token });
    assert.equal(bk.status, 200);
    assert.ok(Array.isArray(bk.data.data.customerPointTransactions));

    const badNeg = structuredClone(bk.data);
    badNeg.data.customers[0].loyalty_points = -5;
    assert.equal(
      (await srv.reqRaw('POST', '/api/system/restore', { token: admin.token, body: badNeg })).status,
      400,
    );

    const badDrift = structuredClone(bk.data);
    badDrift.data.customers[0].loyalty_points = Number(badDrift.data.customers[0].loyalty_points || 0) + 123;
    const driftRes = await srv.reqRaw('POST', '/api/system/restore', { token: admin.token, body: badDrift });
    assert.equal(driftRes.status, 400);
    assert.equal(driftRes.data?.error?.code, 'INVALID_BACKUP_INVARIANT');

    // Clean restore succeeds
    const cleanRestore = await srv.reqRaw('POST', '/api/system/restore', { token: admin.token, body: bk.data });
    assert.equal(cleanRestore.status, 200);
  } finally {
    await srv.close();
  }
});
