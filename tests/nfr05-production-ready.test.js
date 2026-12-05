'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createServer } = require('../server.js');
const { escapeCsvCell, formatCsv } = require('../src/server/bll/staffService.js');

async function startServer(options = {}) {
  const server = createServer({ dbPath: ':memory:', ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function reqRaw(method, path, { token = '', body = null, headers: extra = {} } = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, buf, text, data: json };
  }

  async function loginAs(username, password = '123456') {
    const res = await reqRaw('POST', '/api/auth/login', { body: { username, password } });
    assert.equal(res.status, 200, `Login failed for ${username}: ${res.text}`);
    return res.data;
  }

  async function openShift(token, openingCash = 500000) {
    const res = await reqRaw('POST', '/api/shifts/open', { token, body: { openingCash } });
    assert.equal(res.status, 201, `openShift failed: ${res.text}`);
    return res.data.item;
  }

  return {
    db: server.db,
    baseUrl,
    reqRaw,
    loginAs,
    openShift,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          server.db.close();
          resolve();
        });
      }),
  };
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

test('PROD-01: HTTP security headers on static HTML and API responses (without blocking iframe)', async () => {
  const srv = await startServer();
  try {
    const htmlRes = await srv.reqRaw('GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(htmlRes.headers.get('permissions-policy') || '', /camera=\(self\)/);
    assert.match(htmlRes.headers.get('permissions-policy') || '', /microphone=\(\)/);
    assert.equal(htmlRes.headers.get('x-frame-options'), null);

    const apiRes = await srv.reqRaw('GET', '/api/health');
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(apiRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(apiRes.headers.get('cache-control'), 'no-store');

    const cfgRes = await srv.reqRaw('GET', '/api/store-config');
    assert.equal(cfgRes.status, 200);
    assert.equal(typeof cfgRes.data.storeConfig.demoMode, 'boolean');
  } finally {
    await srv.close();
  }
});

test('PROD-02: Sliding-window login rate limiter blocks brute force with 429 + Retry-After and resets on success', async () => {
  const srv = await startServer({ rateLimit: { maxFailedAttempts: 5, lockMs: 60000, windowMs: 60000 } });
  try {
    // 2 wrong attempts -> 1 right attempt -> resets user counter
    for (let i = 0; i < 2; i++) {
      const bad = await srv.reqRaw('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong' } });
      assert.equal(bad.status, 401);
    }
    const okReset = await srv.reqRaw('POST', '/api/auth/login', { body: { username: 'admin', password: '123456' } });
    assert.equal(okReset.status, 200);

    // 5 consecutive wrong attempts lock the (ip, admin) bucket
    for (let i = 0; i < 5; i++) {
      const bad = await srv.reqRaw('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong' } });
      assert.equal(bad.status, 401);
    }

    // 6th attempt even with valid password must return 429 + Retry-After
    const blocked = await srv.reqRaw('POST', '/api/auth/login', { body: { username: 'admin', password: '123456' } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data?.error?.code, 'TOO_MANY_REQUESTS');
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `Expected positive Retry-After, got ${retryAfter}`);

    // Different username is not falsely locked by admin's bucket
    const otherOk = await srv.reqRaw('POST', '/api/auth/login', { body: { username: 'thungan', password: '123456' } });
    assert.equal(otherOk.status, 200);
  } finally {
    await srv.close();
  }
});

test('PROD-03: must_change_password blocks protected APIs with 403 MUST_CHANGE_PASSWORD until changed', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const createRes = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: {
        fullName: 'Nhân viên đổi MK',
        username: 'nv_force_pw',
        password: 'TempPassword1',
        role: 'CASHIER',
        status: 'ACTIVE',
        mustChangePassword: true,
      },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.item.mustChangePassword, true);

    const loginRes = await srv.loginAs('nv_force_pw', 'TempPassword1');
    assert.equal(loginRes.user.mustChangePassword, true);

    // Protected endpoints must return 403 MUST_CHANGE_PASSWORD
    const blockedProducts = await srv.reqRaw('GET', '/api/products', { token: loginRes.token });
    assert.equal(blockedProducts.status, 403);
    assert.equal(blockedProducts.data?.error?.code, 'MUST_CHANGE_PASSWORD');

    const blockedProfilePatch = await srv.reqRaw('PATCH', '/api/auth/me', {
      token: loginRes.token,
      body: { fullName: 'Đổi tên trước khi đổi MK' },
    });
    assert.equal(blockedProfilePatch.status, 403);
    assert.equal(blockedProfilePatch.data?.error?.code, 'MUST_CHANGE_PASSWORD');

    // GET /api/auth/me remains allowed so client can display profile/forced modal
    const meRes = await srv.reqRaw('GET', '/api/auth/me', { token: loginRes.token });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.user.mustChangePassword, true);

    // Changing password lifts the restriction immediately and rotates JWT (revoking old token)
    const cpRes = await srv.reqRaw('POST', '/api/auth/change-password', {
      token: loginRes.token,
      body: {
        currentPassword: 'TempPassword1',
        newPassword: 'StrongPassword99',
        confirmPassword: 'StrongPassword99',
      },
    });
    assert.equal(cpRes.status, 200);
    assert.ok(cpRes.data?.token, 'change-password must return a rotated JWT token');

    // Old pre-change JWT must be revoked (401)
    const revokedOld = await srv.reqRaw('GET', '/api/products', { token: loginRes.token });
    assert.equal(revokedOld.status, 401);

    // Newly rotated JWT succeeds immediately
    const allowedProducts = await srv.reqRaw('GET', '/api/products', { token: cpRes.data.token });
    assert.equal(allowedProducts.status, 200);
    const meAfter = await srv.reqRaw('GET', '/api/auth/me', { token: cpRes.data.token });
    assert.equal(meAfter.data.user.mustChangePassword, false);
  } finally {
    await srv.close();
  }
});

test('PROD-04: FR-20 Self-profile PATCH /api/auth/me updates contact info and blocks privilege escalation', async () => {
  const srv = await startServer();
  try {
    const cashier = await srv.loginAs('thungan');

    const okUpdate = await srv.reqRaw('PATCH', '/api/auth/me', {
      token: cashier.token,
      body: {
        fullName: 'Lê Thu Ngân Updated',
        phone: '0909888777',
        email: 'thungan.updated@retailflow.vn',
      },
    });
    assert.equal(okUpdate.status, 200);
    assert.equal(okUpdate.data.user.fullName, 'Lê Thu Ngân Updated');
    assert.equal(okUpdate.data.user.phone, '0909888777');
    assert.equal(okUpdate.data.user.email, 'thungan.updated@retailflow.vn');
    assert.equal(okUpdate.data.user.role, 'CASHIER');

    // Attempt privilege/status escalation -> must fail 403
    for (const badBody of [
      { role: 'ADMIN' },
      { role_code: 'ADMIN' },
      { status: 'LOCKED' },
      { mustChangePassword: false },
      { supplierId: 'NCC001' },
    ]) {
      const escRes = await srv.reqRaw('PATCH', '/api/auth/me', {
        token: cashier.token,
        body: badBody,
      });
      assert.equal(escRes.status, 403, `Expected 403 for escalation payload ${JSON.stringify(badBody)}`);
    }

    const me = await srv.reqRaw('GET', '/api/auth/me', { token: cashier.token });
    assert.equal(me.data.user.role, 'CASHIER');
    assert.equal(me.data.user.status, 'ACTIVE');

    // Audit log recorded AUTH_UPDATE_PROFILE
    const auditRow = srv.db
      .prepare("SELECT * FROM audit_logs WHERE action = 'AUTH_UPDATE_PROFILE' AND entity_id = ?")
      .get(cashier.user.id);
    assert.ok(auditRow, 'Expected AUTH_UPDATE_PROFILE audit log');
  } finally {
    await srv.close();
  }
});

test('PROD-05: FR-37 Staff CSV export includes UTF-8 BOM, neutralizes formula injection, and omits password hashes', async () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);
  assert.equal(escapeCsvCell('+1+2'), `"'+1+2"`);
  assert.equal(escapeCsvCell('-cmd'), `"'-cmd"`);
  assert.equal(escapeCsvCell('@HYPERLINK("x")'), `"'@HYPERLINK(""x"")"`);
  assert.ok(formatCsv([['A', '=B']]).startsWith('\uFEFF'));

  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const cashier = await srv.loginAs('thungan');

    // Non-admin blocked
    const forbidden = await srv.reqRaw('GET', '/api/staff/export', { token: cashier.token });
    assert.equal(forbidden.status, 403);

    // Create a staff with formula-injection-like full name
    const createRes = await srv.reqRaw('POST', '/api/staff', {
      token: admin.token,
      body: {
        fullName: '=CMD|calc!A0',
        username: 'csv_test_user',
        password: 'Password123',
        role: 'CASHIER',
      },
    });
    assert.equal(createRes.status, 201);

    const csvRes = await srv.reqRaw('GET', '/api/staff/export', { token: admin.token });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') || '', /text\/csv/i);
    assert.equal(csvRes.buf[0], 0xef, 'CSV wire bytes must start with UTF-8 BOM (0xEF)');
    assert.equal(csvRes.buf[1], 0xbb, 'CSV wire bytes must start with UTF-8 BOM (0xBB)');
    assert.equal(csvRes.buf[2], 0xbf, 'CSV wire bytes must start with UTF-8 BOM (0xBF)');
    assert.ok(csvRes.text.includes(`"'=CMD|calc!A0"`), 'Formula payload must be neutralized with leading quote');
    assert.ok(!csvRes.text.includes('scrypt$'), 'CSV must never expose password hashes');
  } finally {
    await srv.close();
  }
});

test('PROD-06: Atomic Backup & Restore round-trip + corrupted FK rollback + immutable trigger preservation', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.loginAs('admin');
    const manager = await srv.loginAs('quanly');

    // Non-Admin cannot restore
    const nonAdminRes = await srv.reqRaw('POST', '/api/system/restore', {
      token: manager.token,
      body: {},
    });
    assert.equal(nonAdminRes.status, 403);

    // 1) Export full v2 snapshot
    const backupRes = await srv.reqRaw('GET', '/api/system/backup', { token: admin.token });
    assert.equal(backupRes.status, 200);
    const snapshot = backupRes.data;
    assert.equal(snapshot.schemaVersion, 'retailflow-sqlite-v2');
    assert.ok(snapshot.counts.products > 0);
    assert.ok(snapshot.counts.productBatches > 0);
    const originalStoreName = snapshot.storeConfig.name;
    const originalProductCount = snapshot.counts.products;

    // 2) Mutate live database
    const mutateRes = await srv.reqRaw('PUT', '/api/tham-so', {
      token: admin.token,
      body: { items: [{ maThamSo: 'TenCuaHang', giaTri: 'Mutated Temp Store Name' }] },
    });
    assert.equal(mutateRes.status, 200);
    assert.equal(mutateRes.data.storeConfig.name, 'Mutated Temp Store Name');

    // 3) Reject disallowed table injection (e.g. users) & unknown column injection
    const badTableSnap = structuredClone(snapshot);
    badTableSnap.data.users = [];
    const badTableRes = await srv.reqRaw('POST', '/api/system/restore', {
      token: admin.token,
      body: badTableSnap,
    });
    assert.equal(badTableRes.status, 400);
    assert.equal(badTableRes.data?.error?.code, 'INVALID_BACKUP_TABLE');

    const badColSnap = structuredClone(snapshot);
    badColSnap.data.products[0].injected_col = 'evil';
    const badColRes = await srv.reqRaw('POST', '/api/system/restore', {
      token: admin.token,
      body: badColSnap,
    });
    assert.equal(badColRes.status, 400);
    assert.equal(badColRes.data?.error?.code, 'INVALID_BACKUP_COLUMN');

    // 4) Corrupted FK snapshot must atomically ROLLBACK (keep mutated store name & triggers intact)
    const badFkSnap = structuredClone(snapshot);
    const baseItem = structuredClone(badFkSnap.data.orderItems[0]);
    baseItem.id = 999999;
    baseItem.order_id = 'HD-NONEXISTENT-99999';
    badFkSnap.data.orderItems = [baseItem];
    const fkFailRes = await srv.reqRaw('POST', '/api/system/restore', {
      token: admin.token,
      body: badFkSnap,
    });
    assert.equal(fkFailRes.status, 400);
    assert.equal(fkFailRes.data?.error?.code, 'INVALID_BACKUP_FK');

    // Verify rollback preserved live mutated store name AND immutable stock_movements trigger
    const cfgAfterRollback = await srv.reqRaw('GET', '/api/store-config');
    assert.equal(cfgAfterRollback.data.storeConfig.name, 'Mutated Temp Store Name');
    assert.throws(() => {
      srv.db.prepare('DELETE FROM stock_movements WHERE id = (SELECT id FROM stock_movements LIMIT 1)').run();
    }, /append-only|bất biến/i);

    // 5) Valid restore succeeds atomically
    const restoreRes = await srv.reqRaw('POST', '/api/system/restore', {
      token: admin.token,
      body: snapshot,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.data.storeConfig.name, originalStoreName);
    assert.equal(restoreRes.data.counts.products, originalProductCount);

    // Verify immutable triggers on stock_movements AND audit_logs are STILL enforced after restore
    assert.throws(() => {
      srv.db.prepare('DELETE FROM stock_movements WHERE id = (SELECT id FROM stock_movements LIMIT 1)').run();
    }, /append-only|bất biến/i);
    assert.throws(() => {
      srv.db.prepare('DELETE FROM audit_logs WHERE id = (SELECT id FROM audit_logs LIMIT 1)').run();
    }, /append-only|bất biến/i);

    // Verify SYSTEM_RESTORE audit log was appended
    const restoreLog = srv.db.prepare("SELECT * FROM audit_logs WHERE action = 'SYSTEM_RESTORE'").get();
    assert.ok(restoreLog, 'Expected SYSTEM_RESTORE audit entry');
  } finally {
    await srv.close();
  }
});

test('PROD-07 (NFR-05): Concurrent multi-terminal POS FEFO checkout prevents oversell & meets p95 <= 500ms benchmark', async () => {
  const srv = await startServer();
  try {
    const manager = await srv.loginAs('quanly');
    const cashier = await srv.loginAs('thungan');
    await srv.openShift(cashier.token);

    // Pick a product and set exact limited stock = 5 in a single FEFO batch
    const prodList = (await srv.reqRaw('GET', '/api/products?status=DangKinhDoanh', { token: cashier.token })).data.items;
    const targetProd = prodList.find((p) => p.salePrice >= 10000);
    assert.ok(targetProd, 'Expected at least one active product');

    const futureDate = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
    srv.db.prepare('UPDATE product_batches SET qty_remaining = 0, status = ? WHERE product_id = ?').run('DaHet', targetProd.id);
    srv.db
      .prepare(
        `INSERT INTO product_batches (id, batch_code, product_id, mfg_date, expiry_date, initial_qty, qty_remaining, unit_cost, status, created_at)
         VALUES (?, ?, ?, '', ?, 5, 5, ?, 'ConHan', datetime('now'))`,
      )
      .run('LOT-CONC-01', 'CONC-LOT-01', targetProd.id, futureDate, targetProd.costPrice || 5000);
    srv.db.prepare('UPDATE products SET stock_qty = 5 WHERE id = ?').run(targetProd.id);

    const movementsBefore = srv.db
      .prepare('SELECT COUNT(*) AS cnt FROM stock_movements WHERE product_id = ?')
      .get(targetProd.id).cnt;

    // Fire 12 concurrent POS checkouts competing for 5 units
    const concurrentCalls = Array.from({ length: 12 }, (_, idx) =>
      srv.reqRaw('POST', '/api/pos/checkout', {
        token: cashier.token,
        body: {
          paymentMethod: 'CASH',
          cashReceived: targetProd.salePrice * 2,
          items: [{ productId: targetProd.id, qty: 1 }],
          note: `Concurrent terminal #${idx + 1}`,
        },
      }),
    );
    const results = await Promise.all(concurrentCalls);
    const succeeded = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 400 || r.status === 409);

    assert.equal(succeeded.length, 5, `Expected exactly 5 successful checkouts, got ${succeeded.length}`);
    assert.equal(rejected.length, 7, `Expected 7 rejected checkouts, got ${rejected.length}`);

    const finalStock = srv.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(targetProd.id).stock_qty;
    const finalBatchQty = srv.db.prepare('SELECT qty_remaining FROM product_batches WHERE id = ?').get('LOT-CONC-01').qty_remaining;
    const movementsAfter = srv.db
      .prepare('SELECT COUNT(*) AS cnt FROM stock_movements WHERE product_id = ?')
      .get(targetProd.id).cnt;

    assert.equal(finalStock, 0, 'Final product stock must be exactly 0 (no negative stock / oversell)');
    assert.equal(finalBatchQty, 0, 'Final FEFO batch qty_remaining must be exactly 0');
    assert.equal(movementsAfter - movementsBefore, 5, 'Exactly 5 stock_movements entries must be recorded');

    // Latency benchmark (NFR-05): 40 requests across catalog, checkout, dashboard, sales report, inventory report
    const benchProd = prodList.find((p) => p.id !== targetProd.id && p.stockQty >= 20);
    assert.ok(benchProd, 'Expected a well-stocked product for latency benchmark');

    const timings = [];
    const measure = async (fn) => {
      const t0 = performance.now();
      const res = await fn();
      const dt = performance.now() - t0;
      timings.push(dt);
      return res;
    };

    for (let i = 0; i < 8; i++) {
      const r1 = await measure(() => srv.reqRaw('GET', '/api/products?status=DangKinhDoanh', { token: cashier.token }));
      assert.equal(r1.status, 200);
      const r2 = await measure(() =>
        srv.reqRaw('POST', '/api/pos/checkout', {
          token: cashier.token,
          body: {
            paymentMethod: 'CASH',
            cashReceived: benchProd.salePrice * 2,
            items: [{ productId: benchProd.id, qty: 1 }],
          },
        }),
      );
      assert.equal(r2.status, 201);
      const r3 = await measure(() => srv.reqRaw('GET', '/api/reports/dashboard?days=7', { token: manager.token }));
      assert.equal(r3.status, 200);
      const r4 = await measure(() => srv.reqRaw('GET', '/api/reports/sales', { token: manager.token }));
      assert.equal(r4.status, 200);
      const r5 = await measure(() => srv.reqRaw('GET', '/api/reports/inventory', { token: manager.token }));
      assert.equal(r5.status, 200);
    }

    timings.sort((a, b) => a - b);
    const p50 = percentile(timings, 50);
    const p95 = percentile(timings, 95);
    assert.ok(p95 <= 500, `NFR-05 violated: p95 latency was ${p95.toFixed(1)}ms (> 500ms)`);
    console.log(`[NFR-05 Benchmark] n=${timings.length} requests | p50=${p50.toFixed(1)}ms | p95=${p95.toFixed(1)}ms | max=${timings[timings.length - 1].toFixed(1)}ms`);
  } finally {
    await srv.close();
  }
});
