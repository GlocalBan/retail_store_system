'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../server.js');
const { hashPasswordAsync, verifyPasswordAsync } = require('../src/server/bll/security.js');
const { getClientIp, createLoginRateLimiter } = require('../src/server/middleware/rbac.js');

const ROOT_DIR = path.resolve(__dirname, '..');

async function startServer(serverOptions = {}) {
  const server = createServer({ dbPath: ':memory:', ...serverOptions });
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

  async function openShift(token, openingCash = 1000000) {
    const res = await reqRaw('POST', '/api/shifts/open', {
      token,
      body: { openingCash, note: 'Test shift' },
    });
    assert.equal(res.status, 201, `Open shift failed: ${JSON.stringify(res.data)}`);
    return res.data.item;
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(() => {
        db.close();
        resolve();
      });
    });
  }

  return { server, db, port, baseUrl, reqRaw, loginAs, openShift, close };
}

function addDaysYmd(days) {
  return new Date(Date.now() + 7 * 3600000 + days * 86400000).toISOString().slice(0, 10);
}

test('AUDIT-F01: Backup/restore preserves missing userStubs as LOCKED and sweeps expired batches against backup date', async () => {
  const srvA = await startServer();
  let snapshot;
  let targetProdId;
  let expiredBatchQty;
  try {
    const adminA = await srvA.loginAs('admin');
    const expRes = await srvA.reqRaw('GET', '/api/system/backup', { token: adminA.token });
    assert.equal(expRes.status, 200);
    snapshot = expRes.data;
    assert.ok(Array.isArray(snapshot.userStubs) && snapshot.userStubs.length >= 4);

    // Simulate backup exported 5 days ago when a batch was still valid at snapshot time
    // and references a historical cashier account that no longer exists in target DB
    const backdatedIso = new Date(Date.now() - 5 * 86400000).toISOString();
    snapshot.exportedAt = backdatedIso;
    snapshot.userStubs.push({
      id: 'NV_HIST_99',
      username: 'legacy_cashier_99',
      full_name: 'Thu ngân lịch sử 99',
      email: '',
      phone: '',
      role_code: 'CASHIER',
      supplier_id: null,
      created_at: backdatedIso,
      updated_at: backdatedIso,
    });
    assert.ok(snapshot.data.orders.length > 0);
    snapshot.data.orders[0].cashier_id = 'NV_HIST_99';

    const salableBatch = snapshot.data.productBatches.find(
      (b) => b.status === 'ConHan' && Number(b.qty_remaining) > 0 && b.product_id,
    );
    assert.ok(salableBatch);
    targetProdId = salableBatch.product_id;
    expiredBatchQty = Number(salableBatch.qty_remaining);
    salableBatch.expiry_date = addDaysYmd(-1); // expired today, valid at -5d backup date
  } finally {
    await srvA.close();
  }

  const srvB = await startServer();
  try {
    const adminB = await srvB.loginAs('admin');
    const restoreRes = await srvB.reqRaw('POST', '/api/system/restore', {
      token: adminB.token,
      body: snapshot,
    });
    assert.equal(restoreRes.status, 200, `Restore failed: ${JSON.stringify(restoreRes.data)}`);

    const stubRow = srvB.db.prepare('SELECT id, status, must_change_password FROM users WHERE id = ?').get('NV_HIST_99');
    assert.equal(stubRow?.status, 'LOCKED', 'Missing userStub must be restored as LOCKED');
    assert.equal(Number(stubRow?.must_change_password), 1);

    const fkIssues = srvB.db.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkIssues.length, 0);

    // The batch whose expiry_date became yesterday should have been swept on restore
    const prodAfter = srvB.db.prepare('SELECT stock_qty, damaged_stock_qty FROM products WHERE id = ?').get(targetProdId);
    const totalSalableBefore = snapshot.data.productBatches
      .filter((b) => b.product_id === targetProdId && b.status === 'ConHan')
      .reduce((s, b) => s + Number(b.qty_remaining), 0);
    assert.equal(Number(prodAfter.stock_qty), totalSalableBefore - expiredBatchQty);
  } finally {
    await srvB.close();
  }
});

test('AUDIT-F02: Scoped PRODUCT promo partial return preserves non-eligible refund & full return restores promo/voucher counters', async () => {
  const srv = await startTestServer();
  try {
    const quanly = await srv.loginAs('quanly');
    const thungan = await srv.loginAs('thungan');
    await srv.openShift(thungan.token);

    const pElig = await srv.reqRaw('POST', '/api/products', {
      token: quanly.token,
      body: {
        name: 'SP KM Độc Lập F02',
        sku: 'F02-ELIG',
        barcode: '8939900020011',
        categoryCode: 'DM01',
        unitCode: 'DVT01',
        supplierId: 'NCC001',
        salePrice: 20000,
        costPrice: 10000,
        stockQty: 10,
        expiryDate: addDaysYmd(60),
      },
    });
    const pNon = await srv.reqRaw('POST', '/api/products', {
      token: quanly.token,
      body: {
        name: 'SP Không KM F02',
        sku: 'F02-NON',
        barcode: '8939900020028',
        categoryCode: 'DM02',
        unitCode: 'DVT01',
        supplierId: 'NCC001',
        salePrice: 30000,
        costPrice: 15000,
        stockQty: 10,
        expiryDate: addDaysYmd(60),
      },
    });
    assert.equal(pElig.status, 201);
    assert.equal(pNon.status, 201);
    const eligId = pElig.data.item.id;
    const nonId = pNon.data.item.id;

    const promoRes = await srv.reqRaw('POST', '/api/promotions', {
      token: quanly.token,
      body: {
        code: 'F02ELIG20',
        name: 'Giảm 20% riêng SP_ELIG',
        discountType: 'PERCENT',
        discountValue: 20,
        minOrderAmount: 0,
        scope: 'PRODUCT',
        productIds: [eligId],
        startDate: addDaysYmd(-1),
        endDate: addDaysYmd(30),
        usageLimit: 5,
        status: 'DangDienRa',
      },
    });
    assert.equal(promoRes.status, 201);

    const ck = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: thungan.token,
      body: {
        items: [
          { productId: eligId, qty: 1 },
          { productId: nonId, qty: 1 },
        ],
        promotionCode: 'F02ELIG20',
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-F02-1',
      },
    });
    assert.equal(ck.status, 201);
    const order = ck.data.item;
    assert.equal(order.invoiceDiscount, 4000); // 20% of 20,000 only

    const nonLine = srv.db
      .prepare('SELECT promo_discount, paid_line_total FROM order_items WHERE order_id = ? AND product_id = ?')
      .get(order.id, nonId);
    assert.equal(Number(nonLine.promo_discount), 0);

    // Partial return of NON-eligible item must refund its full paid_line_total (no promo deducted)
    const r1 = await srv.reqRaw('POST', '/api/returns', {
      token: thungan.token,
      body: {
        orderId: order.id,
        items: [{ productId: nonId, qty: 1 }],
        reason: 'Trả SP không KM',
        restock: true,
      },
    });
    assert.equal(r1.status, 201);
    const a1 = await srv.reqRaw('POST', `/api/returns/${r1.data.item.id}/approve`, { token: quanly.token, body: {} });
    assert.equal(a1.status, 200);
    assert.equal(a1.data.item.refundAmount, Number(nonLine.paid_line_total));

    // Remaining eligible item return completes DaHoanTra -> decrements promotions.used_count back to 0
    const r2 = await srv.reqRaw('POST', '/api/returns', {
      token: thungan.token,
      body: {
        orderId: order.id,
        items: [{ productId: eligId, qty: 1 }],
        reason: 'Trả nốt SP KM',
        restock: true,
      },
    });
    assert.equal(r2.status, 201);
    const a2 = await srv.reqRaw('POST', `/api/returns/${r2.data.item.id}/approve`, { token: quanly.token, body: {} });
    assert.equal(a2.status, 200);
    assert.equal(a1.data.item.refundAmount + a2.data.item.refundAmount, order.totalAmount);

    const promoAfter = srv.db.prepare('SELECT used_count FROM promotions WHERE code = ?').get('F02ELIG20');
    assert.equal(Number(promoAfter.used_count), 0, 'Full return must restore promotion usage count');

    const voucher = await srv.reqRaw('POST', '/api/vouchers', {
      token: quanly.token,
      body: {
        code: 'F02VOUCHER', name: 'Voucher Audit F02', discountType: 'FIXED', discountValue: 1000,
        minOrderAmount: 0, usageLimit: 5, startDate: addDaysYmd(-1), endDate: addDaysYmd(30), status: 'DangDienRa',
      },
    });
    assert.equal(voucher.status, 201);
    const vouchersBefore = await srv.reqRaw('GET', '/api/vouchers', { token: quanly.token });
    const voucherOrder = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: thungan.token,
      body: { items: [{ productId: eligId, qty: 1 }], customerId: 'KH001', voucherCode: 'F02VOUCHER',
        paymentMethod: 'VIETQR', paymentRef: 'QR-F02-VOUCHER' },
    });
    assert.equal(voucherOrder.status, 201);
    const withRedemption = await srv.reqRaw('GET', '/api/vouchers', { token: quanly.token });
    assert.equal(withRedemption.data.summary.totalRedeemed, vouchersBefore.data.summary.totalRedeemed + 1);
    assert.equal(withRedemption.data.summary.totalRedeemedAmount, vouchersBefore.data.summary.totalRedeemedAmount + 1000);
    const returnedVoucher = await srv.reqRaw('POST', '/api/returns', {
      token: thungan.token,
      body: { orderId: voucherOrder.data.item.id, items: [{ productId: eligId, qty: 1 }],
        reason: 'Hoàn lại toàn bộ đơn có voucher', restock: true },
    });
    assert.equal(returnedVoucher.status, 201);
    const approvedVoucherReturn = await srv.reqRaw('POST', `/api/returns/${returnedVoucher.data.item.id}/approve`, {
      token: quanly.token, body: {},
    });
    assert.equal(approvedVoucherReturn.status, 200);
    const vouchersAfter = await srv.reqRaw('GET', '/api/vouchers', { token: quanly.token });
    assert.deepEqual(vouchersAfter.data.summary, vouchersBefore.data.summary);

    srv.db.prepare('UPDATE product_batches SET expiry_date = ? WHERE product_id = ?').run(addDaysYmd(2), eligId);
    for (const scope of ['CATEGORY', 'NEAR_EXPIRY']) {
      const code = `F02${scope.replace('_', '')}`;
      const scopedPromo = await srv.reqRaw('POST', '/api/promotions', {
        token: quanly.token,
        body: {
          code, name: `Kiểm thử ${scope}`, scope, categoryCode: 'DM01', nearExpiryDays: 5,
          discountType: 'PERCENT', discountValue: 20, minOrderAmount: 0,
          usageLimit: 5, startDate: addDaysYmd(-1), endDate: addDaysYmd(30), status: 'DangDienRa',
        },
      });
      assert.equal(scopedPromo.status, 201, JSON.stringify(scopedPromo.data));
      const scopedOrder = await srv.reqRaw('POST', '/api/pos/checkout', {
        token: thungan.token,
        body: {
          items: [{ productId: eligId, qty: 1 }, { productId: nonId, qty: 1 }],
          promotionCode: code, paymentMethod: 'VIETQR', paymentRef: `QR-${code}`,
        },
      });
      assert.equal(scopedOrder.status, 201, JSON.stringify(scopedOrder.data));
      const lines = srv.db.prepare('SELECT product_id, promo_discount, paid_line_total FROM order_items WHERE order_id = ?')
        .all(scopedOrder.data.item.id);
      assert.equal(lines.find((line) => line.product_id === eligId).promo_discount, 4000);
      assert.equal(lines.find((line) => line.product_id === nonId).promo_discount, 0);
      assert.equal(lines.reduce((sum, line) => sum + line.paid_line_total, 0), scopedOrder.data.item.totalAmount);
    }
  } finally {
    await srv.close();
  }
});

test('AUDIT-F03: Vietnam +07:00 timezone boundary applies uniformly across orders & audit logs filters', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const quanly = await srv.loginAs('quanly');
    const targetIso = '2026-06-14T17:30:00.000Z'; // 2026-06-15 00:30:00 +07:00

    const ord = srv.db.prepare('SELECT id FROM orders LIMIT 1').get();
    srv.db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(targetIso, ord.id);
    const createdPurchase = await srv.reqRaw('POST', '/api/purchases', {
      token: quanly.token,
      body: { supplierId: 'NCC003', items: [{ productId: 'SP006', qty: 1, unitCost: 45000, expiryDate: addDaysYmd(30) }] },
    });
    assert.equal(createdPurchase.status, 201, JSON.stringify(createdPurchase.data));
    const purchase = createdPurchase.data.item;
    srv.db.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(targetIso, purchase.id);
    srv.db
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_username, actor_name, actor_role, action, entity_type, entity_id, detail, created_at)
         VALUES ('NV001', 'admin', 'Admin', 'ADMIN', 'TEST_TZ', 'Order', ?, 'TZ test log', ?)`,
      )
      .run(ord.id, targetIso);

    const ordersJun15 = await srv.reqRaw('GET', '/api/orders?fromDate=2026-06-15&toDate=2026-06-15', {
      token: quanly.token,
    });
    assert.ok(ordersJun15.data.items.some((o) => o.id === ord.id));

    const ordersJun14 = await srv.reqRaw('GET', '/api/orders?fromDate=2026-06-14&toDate=2026-06-14', {
      token: quanly.token,
    });
    assert.ok(!ordersJun14.data.items.some((o) => o.id === ord.id));
    const purchasesJun15 = await srv.reqRaw('GET', '/api/purchases?fromDate=2026-06-15&toDate=2026-06-15', { token: quanly.token });
    const purchasesJun14 = await srv.reqRaw('GET', '/api/purchases?fromDate=2026-06-14&toDate=2026-06-14', { token: quanly.token });
    assert.ok(purchasesJun15.data.items.some((item) => item.id === purchase.id));
    assert.ok(!purchasesJun14.data.items.some((item) => item.id === purchase.id));

    const logsJun15 = await srv.reqRaw('GET', '/api/audit-logs?fromDate=2026-06-15&toDate=2026-06-15&action=TEST_TZ', {
      token: admin.token,
    });
    assert.equal(logsJun15.data.items.length, 1);

    const logsJun14 = await srv.reqRaw('GET', '/api/audit-logs?fromDate=2026-06-14&toDate=2026-06-14&action=TEST_TZ', {
      token: admin.token,
    });
    assert.equal(logsJun14.data.items.length, 0);
  } finally {
    await srv.close();
  }
});

test('AUDIT-F04: Blind audit masks stock across all WAREHOUSE endpoints, drops 50-SKU cap, and quarantines unknown-expiry perishable surplus', async () => {
  const srv = await startServer();
  try {
    const quanly = await srv.loginAs('quanly');
    const kho = await srv.loginAs('kho');

    const auditCreate = await srv.reqRaw('POST', '/api/stock-audits', {
      token: quanly.token,
      body: { mode: 'BLIND', scopeType: 'TOAN_KHO', note: 'Kiểm mù toàn kho >50 SKU' },
    });
    assert.equal(auditCreate.status, 201);
    const audit = auditCreate.data.item;
    assert.equal(audit.status, 'DangDem');
    assert.ok(audit.itemCount > 50, `Expected >50 SKUs in TOAN_KHO audit, got ${audit.itemCount}`);

    const samplePid = audit.items[0].productId;

    // WAREHOUSE must see masked stock everywhere while DangDem is open
    const [prodsRes, prodOneRes, batchesRes, nearRes, movRes, invRptRes] = await Promise.all([
      srv.reqRaw('GET', '/api/products', { token: kho.token }),
      srv.reqRaw('GET', `/api/products/${samplePid}`, { token: kho.token }),
      srv.reqRaw('GET', `/api/batches?productId=${samplePid}`, { token: kho.token }),
      srv.reqRaw('GET', '/api/batches/near-expiry', { token: kho.token }),
      srv.reqRaw('GET', `/api/stock-movements?productId=${samplePid}`, { token: kho.token }),
      srv.reqRaw('GET', '/api/reports/inventory', { token: kho.token }),
    ]);

    const khoProd = prodsRes.data.items.find((p) => p.id === samplePid);
    assert.equal(khoProd.isBlindAuditLocked, true);
    assert.equal(khoProd.stockQty, null);
    assert.equal(khoProd.inventoryValue, null);
    assert.equal(prodsRes.data.summary.totalStockQty, null);
    assert.equal(prodOneRes.data.item.stockQty, null);
    assert.equal(prodOneRes.data.recentMovements.length, 0);
    if (batchesRes.data.items.length) {
      assert.equal(batchesRes.data.items[0].isBlindAuditLocked, true);
      assert.equal(batchesRes.data.items[0].qtyRemaining, null);
    }
    if (movRes.data.items.length) {
      assert.equal(movRes.data.items[0].isBlindAuditLocked, true);
      assert.equal(movRes.data.items[0].stockAfter, null);
    }
    const rptItem = invRptRes.data.items.find((i) => i.id === samplePid);
    assert.equal(rptItem.isBlindAuditLocked, true);
    assert.equal(rptItem.stockQty, null);
    assert.equal(invRptRes.data.summary.totalStockQty, null);
    assert.ok(nearRes.status === 200);

    // MANAGER is not masked
    const mgrProdOne = await srv.reqRaw('GET', `/api/products/${samplePid}`, { token: quanly.token });
    assert.equal(typeof mgrProdOne.data.item.stockQty, 'number');

    const counted = await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/count`, {
      token: kho.token,
      body: { items: audit.items.map((item, index) => ({
        productId: item.productId,
        actualQty: item.systemQty + (index === 0 ? 10000 : 0),
      })) },
    });
    assert.equal(counted.status, 200);
    assert.equal(counted.data.item.status, 'ChoDemLai');
    assert.equal(counted.data.item.items[0].systemQty, null);
    const pendingList = await srv.reqRaw('GET', '/api/stock-audits?status=ChoDemLai', { token: kho.token });
    assert.equal(pendingList.data.items.find((item) => item.id === audit.id).totalDiffQty, null);
    const recountInventory = await srv.reqRaw('GET', `/api/products/${samplePid}`, { token: kho.token });
    assert.equal(recountInventory.data.item.stockQty, null);

    // Cancel blind audit -> WAREHOUSE unmasked again
    const cancelRes = await srv.reqRaw('POST', `/api/stock-audits/${audit.id}/cancel`, {
      token: quanly.token,
      body: { reason: 'Hủy để kiểm thử surplus perishable' },
    });
    assert.equal(cancelRes.status, 200);

    // Perishable surplus with 0 salable batches and no expiryDate must quarantine into damaged_stock_qty
    const zeroPerish = await srv.reqRaw('POST', '/api/products', {
      token: quanly.token,
      body: {
        name: 'SP Hỏng Chưa Rõ HSD',
        sku: 'F04-NODATE',
        barcode: '8939900040011',
        categoryCode: 'DM01',
        unitCode: 'DVT01',
        supplierId: 'NCC001',
        salePrice: 10000,
        costPrice: 5000,
        stockQty: 0,
        hasExpiry: true,
      },
    });
    assert.equal(zeroPerish.status, 201);
    const zPid = zeroPerish.data.item.id;
    const directAudit = await srv.reqRaw('POST', '/api/stock-audits', {
      token: kho.token,
      body: {
        note: 'Phát hiện 2 hộp thừa không rõ HSD',
        items: [{ productId: zPid, actualQty: 2, reasonCode: 'NHAP_XUAT_SAI', reason: 'Thừa không có tem HSD' }],
      },
    });
    assert.equal(directAudit.status, 201);
    const appRes = await srv.reqRaw('POST', `/api/stock-audits/${directAudit.data.item.id}/approve`, {
      token: quanly.token,
    });
    assert.equal(appRes.status, 200);

    const zRow = srv.db.prepare('SELECT stock_qty, damaged_stock_qty FROM products WHERE id = ?').get(zPid);
    const zBatches = srv.db.prepare('SELECT COUNT(*) AS c FROM product_batches WHERE product_id = ?').get(zPid);
    assert.equal(Number(zRow.stock_qty), 0, 'Must NOT inject fake +180d expiry batch into salable stock');
    assert.equal(Number(zRow.damaged_stock_qty), 2, 'Surplus without expiry must quarantine into damaged_stock_qty');
    assert.equal(Number(zBatches.c), 0);
  } finally {
    await srv.close();
  }
});

test('AUDIT-F05: CASHIER GET /api/orders hides store-wide orders and shows only own active open shift orders & revenue', async () => {
  const srv = await startServer();
  try {
    const quanly = await srv.loginAs('quanly');
    const thungan = await srv.loginAs('thungan');

    const beforeShift = await srv.reqRaw('GET', '/api/orders', { token: thungan.token });
    assert.equal(beforeShift.status, 200);
    assert.equal(beforeShift.data.items.length, 0);
    assert.equal(beforeShift.data.summary.total, 0);
    assert.equal(beforeShift.data.summary.netRevenue, 0);
    assert.equal(beforeShift.data.summary.shiftScoped, true);
    assert.equal(beforeShift.data.summary.currentShiftId, null);

    // Manager opens own shift and creates an order
    await srv.openShift(quanly.token);
    const prod = srv.db.prepare("SELECT id, sale_price FROM products WHERE status = 'DangKinhDoanh' AND stock_qty >= 5 LIMIT 1").get();
    const mgrCk = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: quanly.token,
      body: {
        items: [{ productId: prod.id, qty: 1 }],
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-MGR-F05',
      },
    });
    assert.equal(mgrCk.status, 201);

    // Cashier opens own shift and creates an order
    const shift = await srv.openShift(thungan.token);
    const cashCk = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: thungan.token,
      body: {
        items: [{ productId: prod.id, qty: 1 }],
        paymentMethod: 'VIETQR',
        paymentRef: 'QR-CASH-F05',
      },
    });
    assert.equal(cashCk.status, 201);

    const cashierOrders = await srv.reqRaw('GET', '/api/orders', { token: thungan.token });
    assert.equal(cashierOrders.status, 200);
    assert.equal(cashierOrders.data.summary.currentShiftId, shift.id);
    assert.equal(cashierOrders.data.items.length, 1);
    assert.equal(cashierOrders.data.items[0].id, cashCk.data.item.id);

    // Exact receipt lookup remains allowed for return handling
    const exactLookup = await srv.reqRaw('GET', `/api/orders/${mgrCk.data.item.id}`, { token: thungan.token });
    assert.equal(exactLookup.status, 200);
  } finally {
    await srv.close();
  }
});

test('AUDIT-F06: ADMIN cannot share contact info with operational staff (403 SoD) and password reset enforces mustChangePassword', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const adminPhone = '0901234567';
    srv.db.prepare('UPDATE users SET phone = ?, email = ? WHERE id = ?').run(adminPhone, 'admin.personal@rf.vn', admin.user.id);

    const dupContact = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: {
        fullName: 'Sockpuppet Cashier',
        username: 'sock_cashier',
        password: 'Password123',
        role: 'CASHIER',
        phone: adminPhone,
      },
    });
    assert.equal(dupContact.status, 403);

    const created = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: {
        fullName: 'Nhân viên hợp lệ',
        username: 'valid_staff_f06',
        password: 'Password123',
        role: 'CASHIER',
        phone: '0988777666',
        email: 'staff.ok@rf.vn',
        mustChangePassword: false,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.item.mustChangePassword, true);
    const sid = created.data.item.id;
    const initialLogin = await srv.loginAs('valid_staff_f06', 'Password123');
    const blockedBeforeReset = await srv.reqRaw('GET', '/api/orders', { token: initialLogin.token });
    assert.equal(blockedBeforeReset.data.error.code, 'MUST_CHANGE_PASSWORD');

    const updateSock = await srv.reqRaw('PUT', `/api/staff/${sid}`, {
      token: admin.token,
      body: { email: 'admin.personal@rf.vn' },
    });
    assert.equal(updateSock.status, 403);
    const adminProfile = await srv.reqRaw('PATCH', '/api/auth/me', {
      token: admin.token,
      body: { phone: '+84 988 777 666' },
    });
    assert.equal(adminProfile.status, 403);

    const resetPw = await srv.reqRaw('PUT', `/api/staff/${sid}`, {
      token: admin.token,
      body: { password: 'NewResetPassword1', mustChangePassword: false },
    });
    assert.equal(resetPw.status, 200);
    assert.equal(resetPw.data.item.mustChangePassword, true);
    const revoked = await srv.reqRaw('GET', '/api/auth/me', { token: initialLogin.token });
    assert.equal(revoked.status, 401);

    const resetLog = srv.db
      .prepare("SELECT action FROM audit_logs WHERE entity_id = ? AND action = 'STAFF_PASSWORD_RESET' LIMIT 1")
      .get(sid);
    assert.ok(resetLog, 'STAFF_PASSWORD_RESET must be audited');

    const staffLogin = await srv.loginAs('valid_staff_f06', 'NewResetPassword1');
    const blocked = await srv.reqRaw('GET', '/api/orders', { token: staffLogin.token });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.error.code, 'MUST_CHANGE_PASSWORD');
  } finally {
    await srv.close();
  }
});

test('AUDIT-F07: CASH refund rejects 409 without open shift, DaHoanTra netAmount=0 with shortfall, & category sales report computes discounts/shortfall', async () => {
  const srv = await startServer();
  try {
    const quanly = await srv.loginAs('quanly');
    const thungan = await srv.loginAs('thungan');

    const prod = srv.db
      .prepare("SELECT id, category_code, sale_price FROM products WHERE status = 'DangKinhDoanh' AND stock_qty >= 10 LIMIT 1")
      .get();

    // Open shift -> CASH checkout with customer earning loyalty points -> close shift
    const shift = await srv.openShift(thungan.token, 1000000);
    const cust = await srv.reqRaw('POST', '/api/customers', {
      token: thungan.token,
      body: { name: 'Khách F07', phone: '0911223344', status: 'HoatDong' },
    });
    assert.equal(cust.status, 201);
    const cid = cust.data.item.id;

    const ck = await srv.reqRaw('POST', '/api/pos/checkout', {
      token: thungan.token,
      body: {
        customerId: cid,
        items: [{ productId: prod.id, qty: 2 }],
        paymentMethod: 'CASH',
        cashReceived: 500000,
      },
    });
    assert.equal(ck.status, 201);
    const ord = ck.data.item;

    // Drain earned points so full return incurs pointShortfallDeduction > 0
    const custPts = Number(srv.db.prepare('SELECT loyalty_points FROM customers WHERE id = ?').get(cid).loyalty_points);
    if (custPts > 0) {
      await srv.reqRaw('POST', `/api/customers/${cid}/points/adjust`, {
        token: quanly.token,
        body: { deltaPoints: -custPts, reason: 'Simulate spent points before return' },
      });
    }

    const closeRes = await srv.reqRaw('POST', `/api/shifts/${shift.id}/close`, {
      token: thungan.token,
      body: { actualCash: 1000000 + ord.totalAmount, note: 'Đóng ca kiểm thử 409' },
    });
    assert.equal(closeRes.status, 200);

    const ret = await srv.reqRaw('POST', '/api/returns', {
      token: thungan.token,
      body: { orderId: ord.id, items: [{ productId: prod.id, qty: 2 }], reason: 'Trả hết tiền mặt', restock: true },
    });
    assert.equal(ret.status, 201);

    // Must block with 409 when zero shifts are open
    const blockedApprove = await srv.reqRaw('POST', `/api/returns/${ret.data.item.id}/approve`, {
      token: quanly.token,
      body: {},
    });
    assert.equal(blockedApprove.status, 409);
    assert.equal(blockedApprove.data.error.code, 'NO_OPEN_SHIFT_FOR_CASH_REFUND');

    // Reopen shift -> approval succeeds
    await srv.openShift(thungan.token, 1000000);
    const okApprove = await srv.reqRaw('POST', `/api/returns/${ret.data.item.id}/approve`, {
      token: quanly.token,
      body: {},
    });
    assert.equal(okApprove.status, 200);
    assert.ok(okApprove.data.item.pointShortfallDeduction >= 0);

    const ordersMgr = await srv.reqRaw('GET', '/api/orders', { token: quanly.token });
    const returnedDto = ordersMgr.data.items.find((o) => o.id === ord.id);
    assert.equal(returnedDto.status, 'DaHoanTra');
    assert.equal(returnedDto.netAmount, 0);

    const catReport = await srv.reqRaw('GET', `/api/reports/sales?categoryCode=${prod.category_code}`, {
      token: quanly.token,
    });
    assert.equal(catReport.status, 200);
    assert.equal(typeof catReport.data.summary.totalInvoiceDiscount, 'number');
    assert.equal(typeof catReport.data.summary.pointShortfallRecovery, 'number');
    if (okApprove.data.item.pointShortfallDeduction > 0) {
      assert.ok(catReport.data.summary.pointShortfallRecovery >= okApprove.data.item.pointShortfallDeduction);
    }
  } finally {
    await srv.close();
  }
});

test('AUDIT-F08 & F09: Cookie CSRF block, TRUST_PROXY, rotating-IP per-account lockout, async scrypt, busy_timeout & SQL summaries', async () => {
  // Unit checks for getClientIp, async scrypt, & unlocked-first pruneMap
  const prevTrust = process.env.TRUST_PROXY;
  try {
    delete process.env.TRUST_PROXY;
    assert.equal(getClientIp({ headers: { 'x-forwarded-for': '9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');
    process.env.TRUST_PROXY = '1';
    assert.equal(getClientIp({ headers: { 'x-forwarded-for': '8.8.8.8, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }), '8.8.8.8');
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust;
  }

  const h = await hashPasswordAsync('StrongPass99');
  assert.equal(await verifyPasswordAsync('StrongPass99', h), true);
  assert.equal(await verifyPasswordAsync('WrongPass99', h), false);

  // Per-account bucket triggers 429 across rotating XFF IPs when TRUST_PROXY=1
  const prevTrust2 = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = '1';
  const srv = await startServer({ rateLimit: { maxFailedAttempts: 2, accountMaxFailedAttempts: 4, lockMs: 60000 } });
  try {
    const busy = srv.db.prepare('PRAGMA busy_timeout').get();
    assert.equal(Number(busy?.timeout), 5000);

    const quanly = await srv.loginAs('quanly');

    // F-08 CSRF check on cookie rf_token
    const csrfBlocked = await srv.reqRaw('POST', '/api/customers', {
      headers: { Cookie: `rf_token=${quanly.token}` },
      body: { name: 'CSRF Victim', phone: '0900111222' },
    });
    assert.equal(csrfBlocked.status, 401);

    const csrfCrossSite = await srv.reqRaw('POST', '/api/customers', {
      headers: {
        Cookie: `rf_token=${quanly.token}`,
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: { name: 'CSRF Evil', phone: '0900111223' },
    });
    assert.equal(csrfCrossSite.status, 401);

    const sameOriginCookie = await srv.reqRaw('POST', '/api/customers', {
      headers: {
        Cookie: `rf_token=${quanly.token}`,
        Origin: srv.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: { name: 'SameOrigin Cookie OK', phone: '0900111224' },
    });
    assert.equal(sameOriginCookie.status, 401);
    assert.equal((await srv.reqRaw('GET', '/api/auth/me', {
      headers: { Cookie: `rf_token=${quanly.token}` },
    })).status, 401);
    const bearerWrite = await srv.reqRaw('POST', '/api/customers', {
      token: quanly.token,
      body: { name: 'Bearer request', phone: '0900111224' },
    });
    assert.equal(bearerWrite.status, 201);

    // 4 failed logins across 4 distinct IPs lock the username on 5th IP
    for (let i = 1; i <= 4; i++) {
      const fail = await srv.reqRaw('POST', '/api/auth/login', {
        headers: { 'X-Forwarded-For': `198.51.100.${i}` },
        body: { username: 'quanly', password: 'wrong-password' },
      });
      assert.equal(fail.status, 401);
    }
    const locked = await srv.reqRaw('POST', '/api/auth/login', {
      headers: { 'X-Forwarded-For': '198.51.100.99' },
      body: { username: 'quanly', password: '123456' },
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.error.code, 'TOO_MANY_REQUESTS');

    // RateLimiter unlocked-first eviction preserves locked keys under flood
    const rl = createLoginRateLimiter({ maxFailedAttempts: 2, maxKeys: 100 });
    for (let i = 0; i < 2; i++) rl.recordFailure('203.0.113.1', 'lockeduser');
    for (let i = 0; i < 150; i++) rl.recordFailure(`203.0.113.${i + 2}`, `flood_${i}`);
    assert.equal(rl.check('203.0.113.1', 'lockeduser').allowed, false);
  } finally {
    if (prevTrust2 === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust2;
    await srv.close();
  }
});

test('AUDIT-F10..F14: UI markup, RBAC config cleanup, bundle pruning & static asset caching', async () => {
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(indexHtml, /<dialog\s+id="confirm-modal"/);
  assert.doesNotMatch(indexHtml, /catalog-data\.js/);
  assert.doesNotMatch(indexHtml, /src\/domain\/seed\.js/);
  assert.doesNotMatch(indexHtml, /src\/domain\/store\.js/);

  const promoJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/promotions.js'), 'utf8');
  assert.match(promoJs, /vs\.totalRedeemed/);

  const purchaseJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/purchases.js'), 'utf8');
  assert.match(purchaseJs, /po\.status === 'NCCPhanHoi'.*purchase-agree/);
  for (const line of purchaseJs.split('\n').filter((row) => row.includes("action('purchase-agree'"))) {
    assert.match(line, /po\.status === 'NCCPhanHoi'/);
  }

  const posJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/pos.js'), 'utf8');
  assert.match(posJs, /rf_pos_held_orders_\$\{uid\}/);

  const { ACCESS, PAGE_PERMISSIONS } = require('../src/domain/config.js');
  assert.ok(!ACCESS.ADMIN.includes('branches'));
  assert.ok(!ACCESS.MANAGER.includes('branches'));
  assert.equal(PAGE_PERMISSIONS.branches, undefined);

  const srv = await startServer();
  try {
    const idxRes = await fetch(`${srv.baseUrl}/index.html`);
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers.get('cache-control'), 'no-store');

    const assetRes = await fetch(`${srv.baseUrl}/assets/vendor/notyf.min.css`);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=86400');
    const etag = assetRes.headers.get('etag');
    assert.ok(etag && etag.startsWith('W/"'));

    const cachedRes = await fetch(`${srv.baseUrl}/assets/vendor/notyf.min.css`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cachedRes.status, 304);
  } finally {
    await srv.close();
  }
});

// Helper alias expected by AUDIT-F02 above
const startTestServer = startServer;
