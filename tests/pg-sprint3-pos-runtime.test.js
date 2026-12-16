'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { randomInt } = require('node:crypto');
const { createServer } = require('../server');
const { openDatabase } = require('../src/server/dal/database');
const { openStorage } = require('../src/server/dal/dbAdapter');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { acquireStockAdvisoryLocks, acquireIdempotencyLock } = require('../src/server/dal/pgLocks');
const { signToken, hashPasswordAsync } = require('../src/server/bll/security');
const now = '2024-01-01T00:00:00.000Z';

test(
  'Wave 3A real POS HTTP, PostgreSQL transactions and SQLite parity',
  { timeout: 120000 },
  async (t) => {
    const db = createAsyncAdapter({
      engine: 'postgres',
      pool: new Pool({
        host: 'postgres',
        database: 'retailflow_erp',
        user: 'retailflow_erp_app',
        password: process.env.ERP_PASSWORD,
        max: 12,
        connectionTimeoutMillis: 3000,
      }),
    });
    const sql = openStorage(':memory:');
    const servers = [];
    const scoped = (fn) => withBranchScope(db, { branchId: 'CN01' }, fn);
    const one = (q, args) => scoped((tx) => tx.queryOne(q, args));
    const pin = String(randomInt(100000, 1000000));
    try {
      const template = openDatabase(':memory:');
      try {
        for (const { sql: ddl } of template
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
          )
          .all())
          sql.exec(ddl);
      } finally {
        template.close();
      }
      await withBranchScope(db, { global: true }, async (tx) => {
        async function seed(table, values) {
          const cols = Object.keys(values),
            args = Object.values(values);
          sql
            .prepare(
              'INSERT INTO ' + table + ' (' + cols + ') VALUES (' + cols.map(() => '?') + ')',
            )
            .run(...args);
          await tx.execute(
            'INSERT INTO ' +
              table +
              ' (' +
              cols +
              ') VALUES (' +
              cols.map((_, i) => '$' + (i + 1)) +
              ') ON CONFLICT DO NOTHING',
            args,
          );
        }
        for (const id of ['CN01', 'CN02'])
          await seed('branches', { id, code: id, name: id, address: 'VN', created_at: now });
        for (const id of ['POS-01', 'POS-02'])
          await seed('registers', { id, code: id, name: id, branch_id: 'CN01' });
        for (const role of ['CASHIER', 'MANAGER'])
          await seed('roles', { code: role, display_name: role, short_name: role });
        for (const code of ['POS_SELL', 'SHIFT_MANAGE', 'LOYALTY_VIEW']) {
          await seed('permissions', { code, module: 'POS' });
          await seed('role_permissions', { role_code: 'CASHIER', permission_code: code });
        }
        for (const id of ['S3-A', 'S3-B', 'S3-M'])
          await seed('users', {
            id,
            username: id.toLowerCase(),
            full_name: id,
            role_code: id === 'S3-M' ? 'MANAGER' : 'CASHIER',
            password_hash: 'fixture',
            created_at: now,
            updated_at: now,
            supervisor_pin_hash:
              id === 'S3-M' ? await hashPasswordAsync('RetailFlow POS ' + pin) : null,
          });
        await seed('categories', { code: 'S3', name: 'S3', created_at: now });
        await seed('units', { code: 'S3', name: 'S3', created_at: now });
        await seed('suppliers', { id: 'S3', name: 'S3', created_at: now });
        for (const [id, n] of [
          ['SALE', 20],
          ['LAST', 2],
          ['ALT', 10],
        ]) {
          await seed('products', {
            id,
            sku: id,
            name: id,
            barcode: id,
            sale_price: 40000,
            cost_price: 15001,
            stock_qty: n,
            category_code: 'S3',
            unit_code: 'S3',
            supplier_id: 'S3',
            created_at: now,
            updated_at: now,
          });
          for (const [suffix, qty] of [
            ['1', 1],
            ['2', n - 1],
          ])
            await seed('product_batches', {
              id: id + suffix,
              batch_code: id + suffix,
              product_id: id,
              initial_qty: qty,
              qty_remaining: qty,
              unit_cost: 15001,
              expiry_date: '2099-01-0' + suffix,
              created_at: now,
            });
        }
        await seed('customers', { id: 'S3', name: 'S3', phone: '0123456789', created_at: now });
        const offer = {
          id: 'S3',
          code: 'S3',
          name: 'S3',
          discount_type: 'FIXED',
          discount_value: 1000,
          start_date: '2024-01-01',
          end_date: '2099-01-01',
          created_at: now,
        };
        await seed('promotions', offer);
        await seed('vouchers', { ...offer, usage_limit: 1 });
      });
      const urls = [];
      for (const storage of [sql, db]) {
        const s = createServer({
          db: storage,
          b2bRuntime: { autoStart: false },
          pgRetry: { lockTimeoutMs: 200, maxAttempts: 2 },
        });
        servers.push(s);
        await new Promise((ok, fail) => {
          s.once('error', fail);
          s.listen(0, '127.0.0.1', ok);
        });
        urls.push('http://127.0.0.1:' + s.address().port);
      }
      const [sqlite, pg] = urls;
      const tokens = Object.fromEntries(
        ['A', 'B'].map((u) => [u, signToken({ sub: 'S3-' + u, tv: 1 }).token]),
      );
      async function request(url, path, body, user = 'A', extra = {}) {
        const r = await fetch(url + path, {
          method: body == null ? 'GET' : 'POST',
          headers: {
            Authorization: 'Bearer ' + tokens[user],
            'x-register-id': user === 'A' ? 'POS-01' : 'POS-02',
            'content-type': 'application/json',
            ...extra,
          },
          body: body == null ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        return { status: r.status, data: await r.json(), retry: r.headers.get('retry-after') };
      }
      function expect(r, status) {
        assert.equal(r.status, status, JSON.stringify(r.data));
        return r.data;
      }
      async function parity(path, body, status) {
        const results = await Promise.all(urls.map((url) => request(url, path, body)));
        const values = results.map((r) => expect(r, status));
        assert.deepEqual(values[0], values[1]);
        return values[1];
      }
      const order = '/api/pos/checkout',
        open = '/api/shifts/open';
      const sale = (id = 'SALE', key) => ({
        items: [{ productId: id, qty: 1 }],
        cashReceived: 50000,
        ...(key ? { idempotencyKey: key } : {}),
      });
      const totalsSql = `SELECT (SELECT count(*) FROM orders) AS orders,(SELECT count(*) FROM order_items) AS lines,
      (SELECT count(*) FROM order_payments) AS payments,(SELECT sum(qty_remaining) FROM product_batches WHERE product_id IN ('SALE','LAST','ALT')) AS remaining,
      (SELECT coalesce(sum(qty),0) FROM order_item_batches) AS allocations,
      (SELECT coalesce(sum(delta),0) FROM stock_movements WHERE doc_type='BAN_HANG') AS moved,
      (SELECT coalesce(sum(amount),0) FROM order_payments) AS paid,
      (SELECT coalesce(sum(total_amount),0) FROM orders) AS billed,
      (SELECT loyalty_points FROM customers WHERE id='S3') AS points,
      (SELECT coalesce(sum(delta_points),0) FROM customer_point_transactions WHERE customer_id='S3') AS point_ledger`;
      async function totals() {
        return Object.fromEntries(
          Object.entries(await one(totalsSql)).map(([k, v]) => [k, Number(v)]),
        );
      }
      function tied(s) {
        assert.equal(s.orders, s.lines);
        assert.equal(s.orders, s.payments);
        assert.equal(s.allocations, -s.moved);
        assert.equal(s.allocations, 32 - s.remaining);
        assert.equal(s.paid, s.billed);
        assert.equal(s.points, s.point_ledger);
      }
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const first = (await parity(open, { openingCash: 2000 }, 201)).item;
      const till = '/api/shifts/' + first.id + '/movements';
      await parity(till, { type: 'PAID_IN', amount: 300, reason: 'tiền lẻ' }, 201);
      for (const url of urls) {
        const grant = expect(
          await request(url, '/api/auth/supervisor-override', {
            action: 'PAID_OUT',
            supervisorUsername: 's3-m',
            pin,
          }),
          201,
        );
        const movement = {
          type: 'PAID_OUT',
          amount: 300,
          reason: 'trả tiền lẻ',
          overrideToken: grant.token,
        };
        expect(await request(url, till, movement), 201);
        expect(await request(url, till, movement), 403);
      }
      await parity(
        '/api/promotions/validate',
        { code: 'S3', items: sale().items, subtotal: 40000 },
        200,
      );
      const p1 = (await parity(order, { ...sale(), promotionCode: 'S3', customerId: 'S3' }, 201))
        .item;
      assert.equal(p1.totalAmount, 42120);
      assert.equal(p1.taxAmount, 3120);
      assert.equal(p1.pointsEarned, 2);
      const closed = (
        await parity(
          '/api/shifts/' + first.id + '/close',
          { actualCash: 44000, note: 'đếm két' },
          200,
        )
      ).item;
      assert.equal(closed.variance, -120);
      t.mock.timers.reset();
      const balances = await totals();
      assert.deepEqual({ ...sql.prepare(totalsSql).get() }, balances);
      tied(balances);
      console.log(
        'P1 SQLite=PG receipt, VAT, promotion, loyalty, shift variance',
        p1.totalAmount,
        p1.taxAmount,
        balances.points,
        closed.variance,
      );
      const a = expect(await request(pg, open, {}), 201).item;
      expect(await request(pg, open, {}, 'B'), 201);
      async function contend(hold, requests) {
        let pending;
        try {
          await scoped(async (tx) => {
            await hold(tx);
            pending = Promise.all(requests());
            const deadline = Date.now() + 3000;
            do {
              const { n } = await db.queryOne(
                "SELECT count(DISTINCT pid) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND state='active'",
              );
              if (Number(n) >= 2) {
                console.log('Observed two PostgreSQL backends waiting');
                return;
              }
              await new Promise((done) => setTimeout(done, 5));
            } while (Date.now() < deadline);
            assert.fail('two PostgreSQL waiters were not observed');
          });
        } finally {
          if (pending) await pending;
        }
        return pending;
      }
      const race = await contend(
        (tx) => acquireStockAdvisoryLocks(tx, [{ branchId: 'CN01', productId: 'LAST' }]),
        () =>
          ['A', 'B'].map((u) =>
            request(
              pg,
              order,
              {
                ...sale('LAST'),
                items: [{ productId: 'LAST', qty: 2 }],
                cashReceived: 90000,
                customerId: u === 'A' ? 'S3' : null,
              },
              u,
            ),
          ),
      );
      assert.deepEqual(race.map((r) => r.status).sort(), [201, 400]);
      assert.equal(race.find((r) => r.status === 400).data.error.code, 'INSUFFICIENT_STOCK');
      const both = await Promise.all(
        ['SALE', 'ALT'].map((id, i) => request(pg, order, sale(id), i ? 'B' : 'A')),
      );
      both.forEach((r) => expect(r, 201));
      assert.notEqual(both[0].data.item.id, both[1].data.item.id);
      assert.equal(
        (await one('SELECT batch_id FROM order_item_batches WHERE order_id=$1', [p1.id])).batch_id,
        'SALE1',
      );
      const stock = await scoped((tx) =>
        tx.queryMany(`SELECT p.id,p.stock_qty,sum(b.qty_remaining)::bigint AS lots
      FROM products p JOIN product_batches b ON p.id=b.product_id WHERE p.id IN ('SALE','LAST','ALT') GROUP BY p.id ORDER BY p.id`),
      );
      for (const r of stock) assert.equal(r.stock_qty, r.lots);
      for (const user of ['A', 'B']) {
        const shift = expect(await request(pg, '/api/shifts/current', null, user), 200).shift;
        const counts = await one('SELECT count(*) AS n FROM orders WHERE shift_id=$1', [shift.id]);
        assert.equal(shift.orderCount, Number(counts.n));
      }
      const last = await one(
        "SELECT min(qty_remaining) AS min,sum(qty_remaining) AS remaining FROM product_batches WHERE product_id='LAST'",
      );
      assert.deepEqual(last, { min: '0', remaining: '0' });
      tied(await totals());
      console.log(
        'P2 last stock',
        race.map((r) => r.status),
        'distinct receipts',
        both.map((r) => r.data.item.id),
        await totals(),
      );
      const v = await contend(
        (tx) => tx.queryOne("SELECT id FROM vouchers WHERE id='S3' FOR UPDATE"),
        () => ['A', 'B'].map((u) => request(pg, order, { ...sale(), voucherCode: 'S3' }, u)),
      );
      assert.deepEqual(v.map((r) => r.status).sort(), [201, 400]);
      assert.deepEqual(
        await one(
          "SELECT used_count,(SELECT count(*) FROM voucher_redemptions WHERE voucher_id='S3') AS uses FROM vouchers WHERE id='S3'",
        ),
        { used_count: '1', uses: '1' },
      );
      console.log(
        'P3 voucher',
        v.map((r) => r.status),
        'uses=1',
      );
      const simultaneous = await contend(
        (tx) => tx.queryOne('SELECT id FROM cashier_shifts WHERE id=$1 FOR UPDATE', [a.id]),
        () => [
          request(pg, '/api/shifts/' + a.id + '/close', { actualCash: 0, note: 'đếm két' }),
          request(pg, order, sale()),
        ],
      );
      const closing = expect(simultaneous[0], 200).item;
      if (simultaneous[1].status !== 201)
        assert.equal(expect(simultaneous[1], 409).error.code, 'OPEN_SHIFT_REQUIRED');
      assert.equal(
        closing.cashSales,
        Number(
          (
            await one('SELECT coalesce(sum(total_amount),0) AS n FROM orders WHERE shift_id=$1', [
              a.id,
            ])
          ).n,
        ),
      );
      assert.equal(expect(await request(pg, order, sale()), 409).error.code, 'OPEN_SHIFT_REQUIRED');
      console.log(
        'P4 close/checkout',
        simultaneous.map((r) => r.status),
        'closed cash=',
        closing.cashSales,
      );
      const current = expect(await request(pg, open, {}), 201).item;
      const before5 = await totals();
      const branchB = () =>
        withBranchScope(db, { branchId: 'CN02' }, (tx) =>
          tx.queryOne(
            'SELECT (SELECT count(*) FROM orders) AS orders,(SELECT count(*) FROM cashier_shifts) AS shifts,(SELECT count(*) FROM stock_movements) AS movements',
          ),
        );
      const untouchedBranch = await branchB();
      expect(await request(pg, order, sale(), 'A', { 'x-branch-id': 'CN02' }), 403);
      await assert.rejects(
        scoped((tx) =>
          tx.execute("UPDATE cashier_shifts SET branch_id='CN02' WHERE id=$1", [current.id]),
        ),
        { code: '42501' },
      );
      assert.deepEqual(await totals(), before5);
      assert.deepEqual(await branchB(), untouchedBranch);
      console.log('P5 HTTP 403, SQLSTATE 42501, unchanged ledgers');
      const off = {
        ...sale('ALT', 's3-offline'),
        offlineReceiptId: 'CN01-POS-01-000001',
        offlineSoldAt: new Date().toISOString(),
        offlineQuote: {
          shiftId: current.id,
          totalAmount: 43200,
          lines: [
            {
              productId: 'ALT',
              unitPrice: 40000,
              conversionFactor: 1,
              taxRate: 8,
              taxCategory: 'TAXABLE',
            },
          ],
        },
      };
      const dupe = await contend(
        (tx) => acquireIdempotencyLock(tx, 'checkout', off.idempotencyKey),
        () => [request(pg, order, off), request(pg, order, off)],
      );
      assert.deepEqual(dupe.map((r) => r.status).sort(), [200, 201]);
      assert.deepEqual(dupe[0].data.item, dupe[1].data.item);
      assert.equal(expect(await request(pg, order, off), 200).idempotentReplay, true);
      expect(await request(pg, order, { ...off, cashReceived: 60000 }), 409);
      const after6 = await totals();
      assert.equal(after6.orders, before5.orders + 1);
      tied(after6);
      await db.execute(`CREATE FUNCTION fixture_stop_sale() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
       RAISE EXCEPTION 'fixture after deduction'; END $$;
       CREATE TRIGGER fixture_stop_sale AFTER UPDATE OF qty_remaining ON product_batches FOR EACH ROW EXECUTE FUNCTION fixture_stop_sale()`);
      try {
        expect(await request(pg, order, { ...sale(), customerId: 'S3' }), 500);
      } finally {
        await db.execute(
          'DROP TRIGGER fixture_stop_sale ON product_batches; DROP FUNCTION fixture_stop_sale()',
        );
      }
      assert.deepEqual(await totals(), after6);
      console.log(
        'P6 duplicate',
        dupe.map((r) => r.status),
        'replay 200 conflict 409 fault 500, rollback exact',
        after6,
      );
      await scoped(async (tx) => {
        await acquireStockAdvisoryLocks(tx, [{ branchId: 'CN01', productId: 'SALE' }]);
        const busy = await request(pg, order, sale('SALE', 'busy'));
        assert.equal(expect(busy, 503).error.code, 'DB_BUSY_RETRYABLE');
        assert.equal(busy.retry, '1');
      });
      assert.deepEqual(await totals(), after6);
      console.log('P7 HTTP 503 DB_BUSY_RETRYABLE Retry-After: 1, unchanged ledgers');
      const ended = expect(
        await request(pg, '/api/shifts/' + current.id + '/close', { actualCash: 43200 }),
        200,
      ).item;
      const cardSale = (paymentRef) => ({ ...sale('ALT'), paymentMethod: 'CARD', paymentRef });
      const sameRef = await contend(
        (tx) => acquireIdempotencyLock(tx, 'payment', 's3-parallel'),
        () => ['s3-parallel', ' S3-PARALLEL '].map((ref) => request(pg, order, cardSale(ref), 'B')),
      );
      assert.deepEqual(sameRef.map((r) => r.status).sort(), [201, 409]);
      assert.equal(sameRef.find((r) => r.status === 409).data.error.code, 'DUPLICATE_PAYMENT_REF');
      const beforeReview = await totals();
      assert.equal(beforeReview.orders, after6.orders + 1);
      assert.equal(beforeReview.remaining, after6.remaining - 1);
      const adjusted = {
        ...off,
        offlineReceiptId: 'CN01-POS-01-000002',
        idempotencyKey: 's3-adjustment',
      };
      const mixed = {
        ...adjusted,
        offlineReceiptId: 'CN01-POS-01-000003',
        idempotencyKey: 's3-mixed',
        payments: [
          { method: 'CARD', amount: 42200, paymentRef: 's3-card' },
          { method: 'CASH', amount: 1000 },
        ],
      };
      const conflict = async (body, headers) =>
        expect(await request(pg, order, body, 'A', headers), 409).error.code;
      assert.equal(await conflict(adjusted), 'OFFLINE_SHIFT_CONFLICT');
      assert.equal(await conflict(mixed), 'OFFLINE_SHIFT_CONFLICT');
      for (const paymentMethod of ['CARD', 'VIETQR']) {
        assert.equal(
          await conflict({ ...adjusted, paymentMethod, paymentRef: 's3-ref' }),
          'OPEN_SHIFT_REQUIRED',
        );
      }
      assert.equal(await conflict(adjusted, { 'x-register-id': 'POS-02' }), 'OPEN_SHIFT_REQUIRED');
      assert.equal(
        expect(await request(pg, order, adjusted, 'B', { 'x-register-id': 'POS-01' }), 409).error
          .code,
        'OPEN_SHIFT_REQUIRED',
      );
      assert.equal(
        await conflict({ ...adjusted, offlineSoldAt: '2099-01-01T00:00:00.000Z' }),
        'OPEN_SHIFT_REQUIRED',
      );
      assert.equal(await conflict({ ...adjusted, idempotencyKey: '' }), 'OPEN_SHIFT_REQUIRED');
      assert.equal(
        await conflict({ ...adjusted, offlineSoldAt: '2020-01-01T00:00:00.000Z' }),
        'OPEN_SHIFT_REQUIRED',
      );
      assert.equal(
        await conflict({ ...adjusted, offlineQuote: { ...off.offlineQuote, shiftId: 'unknown' } }),
        'OPEN_SHIFT_REQUIRED',
      );
      assert.equal(
        await conflict({ ...mixed, offlineQuote: { ...off.offlineQuote, totalAmount: 43201 } }),
        'OFFLINE_PRICE_CONFLICT',
      );
      const short = { ...mixed, payments: [mixed.payments[0], { method: 'CASH', amount: 999 }] };
      assert.equal(
        expect(await request(pg, order, short), 400).error.code,
        'PAYMENT_TOTAL_MISMATCH',
      );
      assert.equal(
        await conflict({
          ...mixed,
          payments: [{ ...mixed.payments[0], paymentRef: 'S3-PARALLEL' }, mixed.payments[1]],
        }),
        'DUPLICATE_PAYMENT_REF',
      );
      assert.deepEqual(await totals(), beforeReview);
      assert.equal(
        (
          await one('SELECT count(*) AS n FROM shift_offline_adjustments WHERE shift_id=$1', [
            current.id,
          ])
        ).n,
        '0',
      );
      const envelope = {
        checkout: adjusted,
        approval: { supervisorUsername: 's3-m', pin, reason: 'đối chiếu' },
      };
      const reconcile = '/api/pos/offline-reconcile';
      const beforeMismatch = await one('SELECT count(*) AS n FROM audit_logs');
      const mismatch = await request(pg, reconcile, envelope, 'A', {
        'idempotency-key': 'different',
      });
      assert.equal(expect(mismatch, 409).error.code, 'IDEMPOTENCY_KEY_MISMATCH');
      assert.deepEqual(await one('SELECT count(*) AS n FROM audit_logs'), beforeMismatch);
      assert.equal(
        expect(
          await request(pg, reconcile, {
            ...envelope,
            approval: { ...envelope.approval, supervisorUsername: 's3-a' },
          }),
          403,
        ).error.code,
        'SUPERVISOR_PIN_INVALID',
      );
      expect(await request(pg, reconcile, envelope), 201);
      expect(await request(pg, reconcile, envelope), 200);
      const adjustment = await one(
        'SELECT count(*) AS n,sum(amount) AS amount FROM shift_offline_adjustments WHERE shift_id=$1',
        [current.id],
      );
      assert.deepEqual(adjustment, { n: '1', amount: '43200' });
      const splitEnvelope = { ...envelope, checkout: mixed };
      expect(await request(pg, reconcile, splitEnvelope), 201);
      assert.equal(expect(await request(pg, order, mixed), 200).idempotentReplay, true);
      const afterReview = await totals();
      assert.equal(afterReview.orders, beforeReview.orders + 2);
      assert.equal(afterReview.payments, beforeReview.payments + 3);
      assert.equal(afterReview.paid, beforeReview.paid + 86400);
      assert.equal(afterReview.remaining, beforeReview.remaining - 2);
      assert.deepEqual(
        await one(
          'SELECT count(*) AS n,sum(amount) AS amount FROM shift_offline_adjustments WHERE shift_id=$1',
          [current.id],
        ),
        { n: '2', amount: '44200' },
      );
      const snapshot = await one(
        'SELECT expected_cash,actual_cash,variance FROM cashier_shifts WHERE id=$1',
        [current.id],
      );
      assert.deepEqual(snapshot, {
        expected_cash: String(ended.expectedCash),
        actual_cash: String(ended.actualCash),
        variance: String(ended.variance),
      });
      console.log(
        'Manager-approved closed shift: one adjustment per receipt, only cash, original closing snapshot unchanged',
      );
    } finally {
      for (const server of servers)
        if (server.listening) await new Promise((ok) => server.close(ok));
      sql.close();
      await db.close();
    }
  },
);
