'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');
const { createServer } = require('../server');
const { openDatabase } = require('../src/server/dal/database');
const { openStorage } = require('../src/server/dal/dbAdapter');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { acquireStockAdvisoryLocks } = require('../src/server/dal/pgLocks');
const { signToken } = require('../src/server/bll/security');

const created = '2024-01-01T00:00:00.000Z';
const sealDate = '2099-01-01';

test(
  'P8–P11: real operations API, lock ordering and atomic ledgers',
  { timeout: 120000 },
  async (t) => {
    const sqlite = openStorage(':memory:');
    const adapter = createAsyncAdapter({
      engine: 'postgres',
      pool: new Pool({
        host: 'postgres',
        database: 'retailflow_erp',
        user: 'retailflow_erp_app',
        password: process.env.ERP_PASSWORD,
        max: 12,
        connectionTimeoutMillis: 5000,
      }),
    });
    const servers = [];
    const global = (fn) => withBranchScope(adapter, { global: true }, fn);
    const one = (sql, args) => global((tx) => tx.queryOne(sql, args));
    const rows = (sql, args) => global((tx) => tx.queryMany(sql, args));
    let local, pg;
    try {
      const template = openDatabase(':memory:');
      try {
        for (const { sql } of template
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
          )
          .all())
          sqlite.exec(sql);
      } finally {
        template.close();
      }
      await global(async (tx) => {
        async function seed(table, fields) {
          const names = Object.keys(fields),
            values = Object.values(fields);
          sqlite
            .prepare(
              'INSERT INTO ' +
                table +
                ' (' +
                names.join(',') +
                ') VALUES (' +
                names.map(() => '?') +
                ')',
            )
            .run(...values.map((v) => (typeof v === 'boolean' ? Number(v) : v)));
          await tx.execute(
            'INSERT INTO ' +
              table +
              ' (' +
              names.join(',') +
              ') VALUES (' +
              names.map((_, i) => '$' + (i + 1)) +
              ') ON CONFLICT DO NOTHING',
            values,
          );
        }
        for (const id of ['CN01', 'O-B', 'CN02']) {
          await seed('branches', { id, code: id, name: id, address: 'VN', created_at: created });
          await seed('registers', {
            id: id === 'CN01' ? 'POS-01' : id === 'CN02' ? 'CN02-POS' : 'OPS-B',
            code: 'POS-01',
            name: 'POS',
            branch_id: id,
          });
        }
        await seed('registers', {
          id: 'OPS-ALT',
          code: 'OPS-ALT',
          name: 'Second',
          branch_id: 'CN01',
        });
        for (const role of ['MANAGER', 'WAREHOUSE'])
          await seed('roles', { code: role, display_name: role, short_name: role });
        for (const code of [
          'POS_SELL',
          'SHIFT_MANAGE',
          'RETURN_CREATE',
          'RETURN_APPROVE',
          'INVENTORY_VIEW',
          'PURCHASE_CREATE',
          'PURCHASE_APPROVE',
        ]) {
          await seed('permissions', { code, module: 'ops' });
          for (const role of ['MANAGER', 'WAREHOUSE'])
            await seed('role_permissions', { role_code: role, permission_code: code });
        }
        for (const code of ['ORDER_VIEW', 'PAYABLE_MANAGE']) {
          await seed('permissions', { code, module: 'ops' });
          await seed('role_permissions', { role_code: 'MANAGER', permission_code: code });
        }
        for (const [id, role, hq] of [
          ['OPS-A', 'MANAGER', true],
          ['OPS-B', 'MANAGER', true],
          ['OPS-W', 'WAREHOUSE', false],
          ['OPS-D', 'MANAGER', false],
        ])
          await seed('users', {
            id,
            username: id.toLowerCase(),
            full_name: id,
            role_code: role,
            password_hash: 'fixture',
            created_at: created,
            updated_at: created,
            branch_id: id === 'OPS-D' ? 'CN02' : 'CN01',
            is_hq: hq,
          });
        await seed('categories', { code: 'OPS', name: 'OPS', created_at: created });
        await seed('units', { code: 'OPS', name: 'OPS', created_at: created });
        await seed('suppliers', {
          id: 'OPS',
          name: 'Supplier OPS',
          created_at: created,
          payment_terms_days: 17,
        });
        for (const [id, stock, cost] of [
          ['OPS-RETURN', 8, 21000],
          ['OPS-STO', 10, 1000],
          ['OPS-GRN', 3, 1001],
        ]) {
          await seed('products', {
            id,
            sku: id,
            name: id,
            barcode: id,
            sale_price: 40000,
            cost_price: cost,
            stock_qty: stock,
            category_code: 'OPS',
            unit_code: 'OPS',
            supplier_id: 'OPS',
            created_at: created,
            updated_at: created,
          });
          await seed('product_batches', {
            id: 'L-' + id,
            batch_code: 'L-' + id,
            product_id: id,
            initial_qty: stock,
            qty_remaining: stock,
            unit_cost: cost,
            expiry_date: sealDate,
            created_at: created,
          });
        }
        await seed('branch_inventory', {
          branch_id: 'O-B',
          product_id: 'OPS-STO',
          stock_qty: 10,
          cost_price: 2440,
        });
        await seed('product_batches', {
          id: 'L-REMOTE',
          batch_code: 'L-REMOTE',
          product_id: 'OPS-STO',
          initial_qty: 10,
          qty_remaining: 10,
          unit_cost: 2440,
          expiry_date: sealDate,
          branch_id: 'O-B',
          created_at: created,
        });
        await seed('customers', {
          id: 'OPS',
          name: 'OPS',
          phone: '0000000017',
          created_at: created,
        });
        for (const id of ['PO-OPS', 'PO-FAULT']) {
          await seed('purchases', {
            id,
            created_by: 'OPS-A',
            supplier_id: 'OPS',
            status: 'DaThongNhat',
            created_at: created,
          });
          await seed('purchase_items', {
            id: id === 'PO-OPS' ? 9001 : 9002,
            purchase_id: id,
            product_id: 'OPS-GRN',
            qty: 2,
            unit_cost: 2002,
            expiry_date: sealDate,
          });
        }
        await seed('stock_audits', {
          id: 'AUDIT-OPS',
          created_by: 'OPS-A',
          status: 'ChoDuyet',
          is_blind: true,
          created_at: created,
        });
        await seed('stock_audit_items', {
          audit_id: 'AUDIT-OPS',
          product_id: 'OPS-GRN',
          system_qty: 3,
          actual_qty: 3,
          diff_qty: 0,
        });
      });
      for (const db of [sqlite, adapter]) {
        const server = createServer({
          db,
          b2bRuntime: { autoStart: false },
          pgRetry: { lockTimeoutMs: 1500, maxAttempts: 2 },
        });
        servers.push(server);
        await new Promise((ok, fail) => {
          server.once('error', fail);
          server.listen(0, '127.0.0.1', ok);
        });
      }
      [local, pg] = servers.map((s) => 'http://127.0.0.1:' + s.address().port);
      const tokens = Object.fromEntries(
        ['A', 'B', 'W', 'D'].map((s) => [s, signToken({ sub: 'OPS-' + s, tv: 1 }).token]),
      );
      async function post(url, path, body = {}, actor = 'A', branch = 'CN01', extra = {}) {
        const resp = await fetch(url + path, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + tokens[actor],
            'Content-Type': 'application/json',
            'X-Branch-Id': branch,
            ...extra,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        return { status: resp.status, body: await resp.json() };
      }
      function expected(r, status) {
        assert.equal(r.status, status, JSON.stringify(r.body));
        return r.body.item ?? r.body;
      }
      function parityValue(value) {
        if (Array.isArray(value)) return value.map(parityValue);
        if (value === null || typeof value !== 'object') return value;
        return Object.fromEntries(
          Object.entries(value).map(([key, v]) => {
            if (typeof v === 'string' && /^(\w+At|\w+_at)$/.test(key)) {
              assert.equal(new Date(v).toISOString(), v);
              return [key, '<ISO UTC>'];
            }
            if (typeof v === 'string' && v.startsWith('STO-')) return [key, '<STO document>'];
            if (typeof v === 'string' && /^(RF-)?(CA|HD)\d+$/.test(v))
              return [key, v.replace(/\d+$/, '<sequence>')];
            if (key === 'id' && typeof v === 'number' && Object.hasOwn(value, 'paidLineTotal')) {
              assert.ok(Number.isSafeInteger(v) && v > 0);
              return [key, '<sale line identity>'];
            }
            return [key, parityValue(v)];
          }),
        );
      }
      async function both(path, body, status, actor = 'A', branch = 'CN01') {
        const results = await Promise.all(
          [local, pg].map((url, i) =>
            post(
              url,
              Array.isArray(path) ? path[i] : path,
              Array.isArray(body) ? body[i] : body,
              actor,
              branch,
            ),
          ),
        );
        const values = results.map((r) => expected(r, status));
        assert.deepEqual(parityValue(values[0]), parityValue(values[1]), path);
        return values;
      }
      const stockTotals = `SELECT sum(qty_remaining) AS quantity,sum(qty_remaining*unit_cost) AS value
      FROM product_batches WHERE product_id='OPS-STO'`;
      const carrying = `SELECT (SELECT stock_qty*cost_price FROM products WHERE id='OPS-STO')+
      (SELECT stock_qty*cost_price FROM branch_inventory WHERE product_id='OPS-STO' AND branch_id='O-B') AS value`;
      const shift = (await both('/api/shifts/open', { openingCash: 100000 }, 201, 'A'))[1];
      const payingBoth = await both('/api/shifts/open', { openingCash: 100000 }, 201, 'B');
      const paying = payingBoth[1];
      const receipts = await both(
        '/api/pos/checkout',
        { items: [{ productId: 'OPS-RETURN', qty: 2 }], cashReceived: 90000, customerId: 'OPS' },
        201,
      );
      const receipt = receipts[1];
      const returnBody = {
        orderId: receipt.id,
        items: [{ productId: 'OPS-RETURN', qty: 2 }],
        reason: 'hàng trả nguyên vẹn',
      };
      const returned = (
        await both(
          '/api/returns',
          receipts.map((r) => ({ ...returnBody, orderId: r.id })),
          201,
        )
      )[1];
      const refundPath = '/api/returns/' + returned.id + '/approve';
      const before = await one("SELECT qty_remaining FROM product_batches WHERE id='L-OPS-RETURN'");
      assert.equal(before.qty_remaining, '6');
      expected(await post(pg, refundPath, { refundShiftId: paying.id }), 403);
      assert.deepEqual(
        await one("SELECT qty_remaining FROM product_batches WHERE id='L-OPS-RETURN'"),
        before,
      );
      const approved = (
        await both(
          refundPath,
          payingBoth.map((sh) => ({ refundShiftId: sh.id })),
          200,
          'B',
        )
      )[1];
      expected(await post(pg, refundPath, { refundShiftId: paying.id }, 'B'), 409);
      assert.equal(approved.refundShiftId, paying.id);
      assert.equal(approved.cashRefundAmount, 86400);
      assert.equal(approved.pointsClawback, 4);
      const returnLedger = `SELECT b.qty_remaining AS lot,a.returned_qty AS allocation,c.loyalty_points AS points,
      (SELECT sum(delta_points) FROM customer_point_transactions WHERE customer_id='OPS') AS point_ledger
      FROM product_batches b JOIN order_item_batches a ON a.batch_id=b.id CROSS JOIN customers c
      WHERE b.id='L-OPS-RETURN' AND c.id='OPS' AND a.order_id=$1`;
      const ret = await one(returnLedger, [receipt.id]);
      assert.deepEqual(ret, { lot: '8', allocation: '2', points: '0', point_ledger: '0' });
      assert.deepEqual(
        { ...sqlite.prepare(returnLedger.replace('$1', '?')).get(receipts[0].id) },
        Object.fromEntries(Object.entries(ret).map(([k, v]) => [k, Number(v)])),
      );
      const payingClose = payingBoth.map((sh) => '/api/shifts/' + sh.id + '/close');
      const payingSnapshot = (await both(payingClose, { actualCash: 13600 }, 200, 'B'))[1];
      assert.equal(payingSnapshot.cashRefunds, 86400);

      const transfers = '/api/stock-transfers';
      const dispatch = (id) => transfers + '/' + id + '/dispatch';
      const arrive = (id) => transfers + '/' + id + '/receive';
      const items = [{ productId: 'OPS-STO', quantity: 2 }];
      const spoof = await post(pg, transfers, { destinationBranchId: 'CN01', items }, 'W', 'O-B');
      assert.equal(expected(spoof, 403).error.code, 'BRANCH_ACCESS_DENIED');
      expected(await post(pg, transfers, { destinationBranchId: 'O-B', items }, 'W'), 409);
      const pair = await both(transfers, { destinationBranchId: 'O-B', items }, 201);
      const off = await Promise.all([local, pg].map((url, i) => post(url, dispatch(pair[i].id))));
      assert.deepEqual(...off.map((r) => parityValue(expected(r, 200))));
      const on = await Promise.all(
        [local, pg].map((url, i) => post(url, arrive(pair[i].id), { items }, 'B', 'O-B')),
      );
      assert.deepEqual(...on.map((r) => parityValue(expected(r, 200))));
      const parityStock = await one(stockTotals);
      assert.deepEqual(
        { quantity: Number(parityStock.quantity), value: Number(parityStock.value) },
        { ...sqlite.prepare(stockTotals).get() },
      );

      // Receive two units in each direction; both destination WACs are whole VND.
      const balanceBefore = await one(stockTotals);
      const carryingBefore = Number((await one(carrying)).value);
      const a = expected(await post(pg, transfers, { destinationBranchId: 'O-B', items }), 201);
      const b = expected(
        await post(pg, transfers, { destinationBranchId: 'CN01', items }, 'B', 'O-B'),
        201,
      );
      async function waitForBoth(hold, requests) {
        let pending;
        try {
          await global(async (tx) => {
            await hold(tx);
            pending = Promise.all(requests());
            const deadline = Date.now() + 1000;
            do {
              const state = await adapter.queryOne(
                "SELECT count(DISTINCT pid) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND state='active'",
              );
              if (Number(state.n) >= 2) return;
              await new Promise((resolve) => setTimeout(resolve, 8));
            } while (Date.now() < deadline);
            assert.fail('two PostgreSQL backends waiting for locks were not observed');
          });
        } finally {
          if (pending) await pending;
        }
        return pending;
      }
      const lockPair = (tx) =>
        acquireStockAdvisoryLocks(tx, [
          { branchId: 'CN01', productId: 'OPS-STO' },
          { branchId: 'O-B', productId: 'OPS-STO' },
        ]);
      const shipments = await waitForBoth(lockPair, () => [
        post(pg, dispatch(a.id)),
        post(pg, dispatch(b.id), {}, 'B', 'O-B'),
      ]);
      shipments.forEach((r) => expected(r, 200));
      const arrivals = await waitForBoth(lockPair, () => [
        post(pg, arrive(a.id), { items }, 'B', 'O-B'),
        post(pg, arrive(b.id), { items }),
      ]);
      arrivals.forEach((r) => expected(r, 200));
      assert.deepEqual(await one(stockTotals), balanceBefore);
      const totalAfter = Number((await one(carrying)).value);
      assert.equal(totalAfter, carryingBefore);
      assert.equal(
        (await one("SELECT count(*) AS n FROM stock_transfers WHERE status='InTransit'")).n,
        '0',
      );
      console.log(
        'P9 opposing concurrent transfers, two blocked backends per phase, lot totals',
        balanceBefore,
        'carrying before/after',
        carryingBefore,
        totalAfter,
      );

      const second = expected(await post(pg, '/api/shifts/open', {}, 'B'), 201);
      const anotherSale = expected(
        await post(pg, '/api/pos/checkout', {
          items: [{ productId: 'OPS-RETURN', qty: 1 }],
          cashReceived: 50000,
          customerId: 'OPS',
        }),
        201,
      );
      const r2 = expected(
        await post(pg, '/api/returns', {
          ...returnBody,
          orderId: anotherSale.id,
          items: [{ productId: 'OPS-RETURN', qty: 1 }],
        }),
        201,
      );
      const raced = await waitForBoth(
        (tx) => tx.queryOne('SELECT id FROM cashier_shifts WHERE id=$1 FOR UPDATE', [second.id]),
        () => [
          post(
            pg,
            '/api/shifts/' + second.id + '/close',
            { actualCash: 0, note: 'đếm và kiểm tra két' },
            'B',
          ),
          post(pg, '/api/returns/' + r2.id + '/approve', { refundShiftId: second.id }, 'B'),
        ],
      );
      const closeResult = expected(raced[0], 200);
      assert.ok([200, 409].includes(raced[1].status), JSON.stringify(raced[1]));
      const refundRow = await one('SELECT refund_shift_id,status FROM returns WHERE id=$1', [
        r2.id,
      ]);
      if (raced[1].status === 200) {
        assert.equal(refundRow.refund_shift_id, second.id);
        assert.equal(closeResult.cashRefunds, 43200);
      } else {
        assert.equal(refundRow.refund_shift_id, null);
        assert.equal(refundRow.status, 'ChoDuyet');
        assert.equal(closeResult.cashRefunds, 0);
      }
      console.log(
        'P10 self-approval=403, refund shift',
        approved.refundShiftId,
        'cash',
        approved.cashRefundAmount,
        'clawback',
        approved.pointsClawback,
        'close race',
        raced.map((r) => r.status),
      );

      const grnBody = {
        purchaseId: 'PO-OPS',
        items: [
          {
            productId: 'OPS-GRN',
            receivedQty: 2,
            rejectedQty: 1,
            unitCost: 2002,
            expiryDate: sealDate,
          },
        ],
      };
      expected(await post(pg, '/api/grns', grnBody, 'W'), 409);
      await global((tx) =>
        tx.execute("UPDATE stock_audits SET is_blind=false WHERE id='AUDIT-OPS'"),
      );
      sqlite.exec("UPDATE stock_audits SET is_blind=0 WHERE id='AUDIT-OPS'");
      const grn = (await both('/api/grns', grnBody, 201, 'W'))[1];
      expected(await post(pg, '/api/grns/' + grn.id + '/confirm', {}, 'W'), 403);
      const confirmed = (await both('/api/grns/' + grn.id + '/confirm', {}, 200, 'B'))[1];
      assert.equal(confirmed.totalReceivedAmount, 4004);
      assert.equal(confirmed.totalRejectedQty, 1);
      const grnLedger = `SELECT p.stock_qty,p.cost_price,r.status,s.total_amount,s.balance_amount,s.due_date,
      (SELECT sum(qty_remaining) FROM product_batches WHERE purchase_id=r.id) AS received
      FROM products p CROSS JOIN purchases r JOIN supplier_payables s ON s.purchase_id=r.id WHERE p.id='OPS-GRN' AND r.id=$1`;
      const g = await one(grnLedger, ['PO-OPS']);
      assert.equal(g.cost_price, '1401.0000');
      assert.equal(g.stock_qty, '5');
      assert.equal(g.received, '2');
      assert.equal(g.total_amount, '4004');
      const sq = sqlite.prepare(grnLedger.replace('$1', '?')).get('PO-OPS');
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(g).map(([k, v]) => [
            k,
            k === 'due_date'
              ? new Date(v).toISOString().slice(0, 10)
              : k === 'status'
                ? v
                : Number(v),
          ]),
        ),
        { ...sq },
      );
      console.log(
        'P8 SQLite and PG return, transfer and GRN JSON match with generated transfer IDs and timestamps normalized. Three ledgers match.',
      );
      const fault = expected(
        await post(pg, '/api/grns', { ...grnBody, purchaseId: 'PO-FAULT' }),
        201,
      );
      const target = '/api/grns/' + fault.id + '/confirm';
      const snapshot = () =>
        one(
          `SELECT (SELECT stock_qty FROM products WHERE id='OPS-GRN') AS qty,
      (SELECT cost_price FROM products WHERE id='OPS-GRN') AS cost,
      (SELECT count(*) FROM product_batches WHERE purchase_id='PO-FAULT') AS lots,
      (SELECT count(*) FROM supplier_payables WHERE purchase_id='PO-FAULT') AS ap,
      (SELECT count(*) FROM stock_movements WHERE doc_id=$1) AS moves,
      (SELECT status FROM purchase_receipts WHERE id=$1) AS status`,
          [fault.id],
        );
      const pre = await snapshot();
      await adapter.execute(`CREATE FUNCTION fixture_fail_ap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'fixture AP rollback'; END $$;
      CREATE TRIGGER fixture_fail_ap BEFORE INSERT ON supplier_payables FOR EACH ROW EXECUTE FUNCTION fixture_fail_ap()`);
      try {
        expected(await post(pg, target, {}, 'B'), 500);
      } finally {
        await adapter.execute(
          'DROP TRIGGER fixture_fail_ap ON supplier_payables; DROP FUNCTION fixture_fail_ap()',
        );
      }
      assert.deepEqual(await snapshot(), pre);
      const grant = { 'Idempotency-Key': 'ops-approved-once' };
      expected(await post(pg, target, {}, 'B', 'CN01', grant), 200);
      const replay = await post(pg, target, {}, 'B', 'CN01', grant);
      expected(replay, 200);
      assert.equal(replay.body.idempotentReplay, true);
      expected(await post(pg, target, {}, 'B'), 409);
      assert.deepEqual(await snapshot(), {
        qty: '7',
        cost: '1573.0000',
        lots: '1',
        ap: '1',
        moves: '1',
        status: 'DaDuyet',
      });
      console.log(
        'P11 blind=true blocks 409; false allows; self-approval 403, AP fault rolled back, then one batch/AP/movement',
      );
      assert.ok(shift.id);

      const draft = { destinationBranchId: 'CN02', items };
      const key = { 'Idempotency-Key': 'warehouse-transfer' };
      const create = (fields, headers) =>
        post(pg, transfers, fields, 'W', 'CN01', { ...key, ...headers });
      const sent = expected(await create(draft), 201);
      assert.equal(expected(await create(draft), 200).id, sent.id);
      for (const conflict of [
        await create(draft, { 'X-Register-Id': 'OPS-ALT' }),
        await create({ ...draft, note: 'changed' }),
      ])
        assert.equal(expected(conflict, 409).error.code, 'IDEMPOTENCY_KEY_CONFLICT');
      assert.equal(
        (await one("SELECT count(*)::int AS n FROM stock_transfers WHERE created_by='OPS-W'")).n,
        1,
      );
      const denied = await post(pg, dispatch(sent.id), {}, 'D', 'CN02');
      assert.equal(expected(denied, 403).error.code, 'BRANCH_ACCESS_DENIED');
      const stockBefore = await one(stockTotals);
      expected(await post(pg, dispatch(sent.id), {}, 'W'), 200);
      const received = expected(await post(pg, arrive(sent.id), { items }, 'D', 'CN02'), 200);
      assert.equal(received.status, 'Received');
      assert.equal(received.received_by, 'OPS-D');
      assert.deepEqual(await one(stockTotals), stockBefore);
      console.log(
        'RF-COLD-02 non-HQ CN01 warehouse -> CN02 manager, wrong dispatch=403, register/payload conflict=409, drafts=1',
      );
    } finally {
      for (const server of servers)
        if (server.listening) await new Promise((resolve) => server.close(resolve));
      sqlite.close();
      await adapter.close();
    }
  },
);
