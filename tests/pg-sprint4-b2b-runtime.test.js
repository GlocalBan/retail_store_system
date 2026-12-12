'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { openDatabase } = require('../src/server/dal/database');
const { openStorage } = require('../src/server/dal/dbAdapter');
const { withBranchScope } = require('../src/server/dal/pgBranchScope');
const { signToken } = require('../src/server/bll/security');
const { PgTransport } = require('../src/server/b2b/pgTransport');
const { claim, complete } = require('../src/server/b2b/pgQueue');
const { signedHeaders, WEBHOOK_PATH } = require('../src/server/b2b/protocol');

const secret = randomBytes(32).toString('hex');
const password = randomBytes(24).toString('hex');
const settings = { partnerId: 'S4', secret, requestTimeoutMs: 10000 };
const branch = 'S4';
const date = '2025-01-01T00:00:00.000Z';
const globalTx = (db, fn) => withBranchScope(db, { global: true }, fn);
const one = (db, sql, args) => globalTx(db, (tx) => tx.queryOne(sql, args));
function connect(max = 6) {
  return createAsyncAdapter({
    engine: 'postgres',
    pool: new Pool({
      host: 'postgres',
      database: 'retailflow_erp',
      user: 'retailflow_erp_app',
      password: process.env.ERP_PASSWORD,
      max,
      connectionTimeoutMillis: 3000,
    }),
  });
}

async function seed(sqlite, db) {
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
  await globalTx(db, async (tx) => {
    async function add(table, values) {
      const keys = Object.keys(values);
      const prefix = 'INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (';
      sqlite
        .prepare(prefix + keys.map(() => '?') + ')')
        .run(...Object.values(values).map((v) => (typeof v === 'boolean' ? +v : v)));
      await tx.execute(
        prefix + keys.map((_, i) => '$' + (i + 1)) + ') ON CONFLICT DO NOTHING',
        Object.values(values),
      );
    }
    await add('branches', {
      id: branch,
      name: branch,
      code: branch,
      address: 'VN',
      created_at: date,
    });
    await add('registers', { id: 'S4-POS', branch_id: branch, code: 'POS-01', name: 'POS' });
    await add('suppliers', { id: 'S4', name: 'S4', created_at: date, payment_terms_days: 7 });
    for (const role of ['MANAGER', 'SUPPLIER'])
      await add('roles', { code: role, display_name: role, short_name: role });
    for (const code of ['PURCHASE_CREATE', 'PURCHASE_APPROVE', 'SUPPLIER_MANAGE']) {
      await add('permissions', { code, module: 'trade' });
      await add('role_permissions', { role_code: 'MANAGER', permission_code: code });
    }
    for (const id of ['S4-A', 'S4-B', 'S4-S']) {
      const supplier = id === 'S4-S';
      await add('users', {
        id,
        username: id.toLowerCase(),
        password_hash: 'fixture',
        full_name: id,
        role_code: supplier ? 'SUPPLIER' : 'MANAGER',
        supplier_id: supplier ? 'S4' : null,
        branch_id: branch,
        is_hq: id === 'S4-A',
        created_at: date,
        updated_at: date,
      });
    }
    for (const table of ['categories', 'units'])
      await add(table, { code: branch, name: branch, created_at: date });
    await add('products', {
      id: branch,
      name: branch,
      barcode: branch,
      sku: branch,
      category_code: branch,
      supplier_id: branch,
      unit_code: branch,
      sale_price: 2000,
      cost_price: 0,
      stock_qty: 0,
      created_at: date,
      updated_at: date,
    });
  });
}

async function listen(server, servers) {
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function request(url, token, body, status = 200, method = body ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method,
    signal: AbortSignal.timeout(10000),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(
    response.status,
    status,
    method + ' ' + new URL(url).pathname + ' ' + JSON.stringify(data.error),
  );
  return data;
}

async function webhook(url, body, mode = 'valid') {
  const event = JSON.parse(body);
  const headers = signedHeaders(
    event,
    body,
    secret,
    Date.now() - (mode === 'expired' ? 360000 : 0),
  );
  const response = await fetch(url + WEBHOOK_PATH, {
    method: 'POST',
    headers,
    body: mode === 'tampered' ? body + ' ' : body,
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.equal(response.status, mode === 'valid' ? 200 : 401, JSON.stringify(data.error));
  if (mode !== 'valid')
    assert.equal(
      data.error.code,
      mode === 'expired' ? 'REPLAY_WINDOW_EXCEEDED' : 'B2B_INVALID_SIGNATURE',
    );
  return data;
}

async function workers(db, config, gateway, url) {
  const adapters = [connect(1), connect(1)];
  const sent = [];
  const gate = Promise.withResolvers();
  const pending = [];
  const observed = [];
  try {
    const pids = await Promise.all(
      adapters.map(async (a) => (await a.queryOne('SELECT pg_backend_pid() AS pid')).pid),
    );
    assert.notEqual(pids[0], pids[1]);
    const pair = adapters.map(
      (a) =>
        new PgTransport(a, config, null, {
          send: async (_, init) => {
            const response = await fetch(url + WEBHOOK_PATH, init);
            sent.push(init.headers['X-B2B-Event-Id']);
            if (sent.length === 4) gate.resolve();
            await Promise.race([
              gate.promise,
              new Promise((_, reject) =>
                init.signal.addEventListener('abort', reject, { once: true }),
              ),
            ]);
            observed.push(
              await db.queryOne(
                `SELECT count(*)::int AS idle FROM pg_stat_activity
        WHERE pid=ANY($1) AND state='idle' AND xact_start IS NULL`,
                [pids],
              ),
            );
            await release.promise;
            return response;
          },
        }),
    );
    const release = Promise.withResolvers();
    const ids = [];
    await globalTx(db, async (tx) => {
      for (let i = 0; i < 5; i++)
        ids.push(
          await pair[0].enqueue(tx, 'PO_DISPATCHED', 'S4:WORK' + i, {
            branchId: branch,
            purchaseId: 'WORK' + i,
            revision: 1,
            status: 'GuiNCC',
            items: [
              { productId: branch, qty: 1, unitCost: 1000, sku: branch, productName: branch },
            ],
          }),
        );
    });
    // Hold the oldest head. Both workers must skip it and finish the other four.
    await globalTx(db, async (tx) => {
      await tx.queryOne('SELECT event_id FROM b2b_outbox_events WHERE event_id=$1 FOR UPDATE', [
        ids[0],
      ]);
      pending.push(...pair.map((worker) => worker.deliverBatch(2)));
      try {
        const signal = AbortSignal.timeout(8000);
        await Promise.race([
          gate.promise,
          Promise.all(pending),
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(Error('worker gate timeout')), {
              once: true,
            }),
          ),
        ]);
        assert.equal(sent.length, 4);
        assert.deepEqual(new Set(sent), new Set(ids.slice(1)));
        const state = await tx.queryOne(
          "SELECT count(*)::int AS active FROM b2b_outbox_events WHERE status='IN_PROGRESS'",
        );
        assert.equal(state.active, 4);
        while (observed.length < 4) {
          signal.throwIfAborted();
          await new Promise((ok) => setTimeout(ok, 5));
        }
        assert.ok(observed.every((row) => row.idle === 2));
      } finally {
        release.resolve();
        gate.resolve();
      }
    });
    const batches = await Promise.all(pending);
    assert.deepEqual(
      batches.map((b) => b.length),
      [2, 2],
    );
    assert.ok(batches.flat().every((result) => result.completed));
    assert.equal(
      (await one(db, "SELECT count(*)::int AS n FROM b2b_outbox_events WHERE status='DELIVERED'"))
        .n,
      4,
    );
    console.log(
      'S4-P1 PIDs',
      pids,
      'locked head skipped, 2+2 disjoint, HTTP=4, open worker transactions=0',
    );

    const [old] = await claim(adapters[0], config, 1);
    assert.equal(old.event_id, ids[0]);
    assert.equal((await webhook(url, old.raw_body)).duplicate, false);
    await globalTx(db, (tx) =>
      tx.execute(
        "UPDATE b2b_outbox_events SET lease_expires_at=now()-interval '1 second' WHERE event_id=$1",
        [old.event_id],
      ),
    );
    const [fresh] = await claim(adapters[1], config, 1);
    assert.equal(fresh.event_id, old.event_id);
    assert.equal(fresh.attempts, '2');
    assert.notEqual(fresh.lease_owner, old.lease_owner);
    assert.equal(await complete(adapters[0], config, old), false);
    assert.equal((await webhook(url, fresh.raw_body)).duplicate, true);
    assert.equal(await complete(adapters[1], config, fresh), true);
    assert.deepEqual(
      await gateway.db.queryOne(`SELECT (SELECT count(*)::int FROM gateway_orders) AS orders,
      (SELECT count(*)::int FROM b2b_inbox_events) AS inbox`),
      { orders: 5, inbox: 5 },
    );
    console.log('S4-P2 Gateway 5 orders, 5 inbox, stale owner false, new owner true, attempts=2');
  } finally {
    gate.resolve();
    await Promise.allSettled(pending);
    await Promise.all(adapters.map((a) => a.close()));
  }
}

async function flow(db, engine, servers) {
  const pg = engine === 'postgres';
  let erpUrl, gatewayUrl;
  const runtime = (target) => ({
    autoStart: false,
    send: (_, init) => fetch(target() + WEBHOOK_PATH, init),
  });
  const gateway = await createSupplierGateway({
    engine,
    dbPath: ':memory:',
    operatorPassword: password,
    gatewayDatabaseUrl: pg
      ? 'postgres://retailflow_gateway_app:' +
        process.env.GATEWAY_PASSWORD +
        '@postgres/retailflow_gateway'
      : undefined,
    b2b: { ...settings, url: 'http://erp' },
    b2bRuntime: runtime(() => erpUrl),
  });
  gatewayUrl = await listen(gateway, servers);
  const erp = createServer({
    db,
    b2b: { ...settings, url: 'http://gateway' },
    b2bRuntime: runtime(() => gatewayUrl),
  });
  erpUrl = await listen(erp, servers);
  const out = erp.b2bTransport,
    back = gateway.b2bTransport;
  if (pg) {
    assert.deepEqual(
      await gateway.db.queryOne(
        "SELECT current_database() AS db, to_regclass('purchases') AS other",
      ),
      { db: 'retailflow_gateway', other: null },
    );
    assert.deepEqual(
      await db.queryOne("SELECT current_database() AS db, to_regclass('gateway_orders') AS other"),
      { db: 'retailflow_erp', other: null },
    );
    await workers(db, out.config, gateway, gatewayUrl);
  }
  const operator = (await request(gatewayUrl + '/api/auth/login', null, { password })).token;
  const token = (id) => signToken({ sub: id, tv: 1 }).token;
  const api = (path, body, status, actor = 'S4-A', method) =>
    request(erpUrl + '/api/' + path, token(actor), body, status, method);
  const terms = (
    await api(
      'b2b/suppliers/S4/terms',
      {
        enabled: true,
        partnerId: 'S4',
        endpointUrl: 'http://gateway',
        catalog: [{ productId: 'S4', unitCost: 1000, minOrderQty: 2 }],
      },
      200,
      'S4-A',
      'PUT',
    )
  ).item;
  assert.equal(terms.paymentTermsDays, 7);
  const draft = (
    await api(
      'purchases',
      {
        supplierId: 'S4',
        items: [{ productId: 'S4', qty: 3, unitCost: 1000, expiryDate: '2099-02-01' }],
      },
      201,
    )
  ).item;
  const path = 'purchases/' + draft.id;
  const supplier = (action = '', body) =>
    request(gatewayUrl + '/api/orders/S4/' + draft.id + action, operator, body, body ? 202 : 200);
  const sent = (await api(path + '/send', {})).item;
  assert.equal(sent.status, 'GuiNCC');
  if (pg) {
    const { raw_body } = await one(
      db,
      'SELECT raw_body FROM b2b_outbox_events WHERE correlation_id=$1',
      [sent.b2b.correlationId],
    );
    for (const mode of ['tampered', 'expired']) await webhook(gatewayUrl, raw_body, mode);
    assert.equal(
      (await gateway.db.queryOne('SELECT count(*)::int AS n FROM b2b_inbox_events')).n,
      5,
    );
    const down = new PgTransport(db, out.config, null, {
      send: async () => new Response(null, { status: 503 }),
    });
    const eventId = JSON.parse(raw_body).eventId;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const [result] = await down.deliverBatch(1);
      assert.deepEqual(result, { eventId, completed: true });
      const state = await one(
        db,
        `SELECT status,attempts::int,last_error,lease_owner,lease_expires_at,
        next_attempt_at > now() AS delayed FROM b2b_outbox_events WHERE event_id=$1`,
        [eventId],
      );
      assert.deepEqual(state, {
        status: attempt === 5 ? 'DEAD_LETTER' : 'RETRYING',
        attempts: attempt,
        last_error: 'HTTP_503',
        lease_owner: null,
        lease_expires_at: null,
        delayed: true,
      });
      assert.equal(await down.deliverOne(), false);
      if (attempt < 5)
        await globalTx(db, (tx) =>
          tx.execute('UPDATE b2b_outbox_events SET next_attempt_at=now() WHERE event_id=$1', [
            eventId,
          ]),
        );
    }
    await api('b2b/outbox/' + eventId + '/replay', {});
    assert.equal(
      (await one(db, 'SELECT raw_body FROM b2b_outbox_events WHERE event_id=$1', [eventId]))
        .raw_body,
      raw_body,
    );
    console.log(
      'S4-P2 503 fixture: four delayed retries, dead letter, authorized replay retained original key and bytes',
    );
  }
  assert.equal(await out.deliverOne(), true);
  const initial = (await supplier()).item;
  assert.equal(initial.status, 'AWAITING_SUPPLIER');
  const ack = await supplier('/respond', { action: 'ACCEPT', revision: 1 });
  assert.ok(ack.eventId);
  if (pg) {
    const { raw_body } = await gateway.db.queryOne(
      'SELECT raw_body FROM b2b_outbox_events WHERE event_id=$1',
      [ack.eventId],
    );
    for (const mode of ['tampered', 'expired']) await webhook(erpUrl, raw_body, mode);
    assert.equal((await one(db, 'SELECT count(*)::int AS n FROM b2b_inbox_events')).n, 0);
    assert.equal((await api(path)).item.status, 'GuiNCC');
    const bad = JSON.parse(raw_body);
    bad.payload.revision++;
    const changed = JSON.stringify(bad);
    const failed = await fetch(erpUrl + WEBHOOK_PATH, {
      method: 'POST',
      body: changed,
      headers: signedHeaders(bad, changed, secret),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(failed.status, 409);
    assert.equal((await one(db, 'SELECT count(*)::int AS n FROM b2b_inbox_events')).n, 0);
    assert.equal((await db.queryOne('SELECT count(*)::int AS n FROM b2b_outbox_events')).n, 0);
  }
  assert.equal(await back.deliverOne(), true);
  const agreed = (await api(path)).item;
  assert.equal(agreed.status, 'DaThongNhat');
  if (pg) {
    const { raw_body } = await gateway.db.queryOne(
      'SELECT raw_body FROM b2b_outbox_events WHERE event_id=$1',
      [ack.eventId],
    );
    const duplicates = await Promise.all([webhook(erpUrl, raw_body), webhook(erpUrl, raw_body)]);
    assert.ok(duplicates.every((r) => r.duplicate));
    const changed = raw_body + ' ';
    const conflict = await fetch(erpUrl + WEBHOOK_PATH, {
      method: 'POST',
      body: changed,
      headers: signedHeaders(JSON.parse(raw_body), changed, secret),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, 'B2B_IDEMPOTENCY_CONFLICT');
    assert.deepEqual(
      await one(
        db,
        `SELECT (SELECT count(*)::int FROM b2b_inbox_events WHERE event_id=$1) AS inbox,
      (SELECT count(*)::int FROM purchase_negotiations WHERE purchase_id=$2 AND action='SUPPLIER_ACCEPT') AS accepted`,
        [ack.eventId, draft.id],
      ),
      { inbox: 1, accepted: 1 },
    );
    assert.equal(
      (
        await db.queryOne(`SELECT bool_and(relforcerowsecurity AND relrowsecurity) AS forced
      FROM pg_class WHERE relname IN ('purchases','b2b_inbox_events','b2b_outbox_events')`)
      ).forced,
      true,
    );
    console.log(
      'S4-P2 ERP repeated ACKs HTTP 200 duplicate=true, 1 inbox/accept, 0 aborted transactions',
    );
    console.log(
      'S4-P3 retailflow_erp -> retailflow_gateway -> ERP GuiNCC -> DaThongNhat, FORCE RLS true, HMAC+expired 401 x4, invalid revision 409 rolled back',
    );
  }
  assert.equal(await out.deliverOne(), true);
  assert.equal((await supplier()).item.status, 'AGREED');
  await supplier('/asns', {
    asnNo: 'ASN4',
    carrierName: 'Carrier',
    trackingNo: 'Tracking',
    expectedArrivalDate: '2030-01-01',
    lines: [
      {
        productId: 'S4',
        batchCode: 'LOT4',
        mfgDate: '2025-01-01',
        expiryDate: '2099-02-01',
        shippedQty: 3,
      },
    ],
  });
  await supplier('/invoices', {
    asnNo: 'ASN4',
    invoiceNo: 'INV4',
    invoiceDate: '2030-01-01',
    subtotal: 3000,
    vatAmount: 0,
    totalAmount: 3000,
    lines: [{ lineNo: 1, qty: 3, unitCost: 1000, vatAmount: 0 }],
  });
  assert.equal(await back.deliverOne(), true);
  assert.equal(await back.deliverOne(), true);
  assert.equal((await api(path)).item.b2b.asns[0].invoice_no, 'INV4');
  const grn = (
    await api(
      'grns',
      {
        purchaseId: draft.id,
        asnNo: 'ASN4',
        items: [
          {
            asnLineNo: 1,
            receivedQty: 2,
            rejectedQty: 1,
            qcNote: 'Damaged',
          },
        ],
      },
      201,
    )
  ).item;
  await api('grns/' + grn.id + '/confirm', {}, 403);
  await api('grns/' + grn.id + '/confirm', {}, 200, 'S4-B');
  assert.equal(await out.deliverOne(), true);
  assert.equal(await out.deliverOne(), true);
  const held = (await api(path)).item;
  assert.equal(held.payable.b2b_match_status, 'VARIANCE_HOLD');
  const note = (await supplier()).item.claims[0];
  assert.equal(note.amount, 1000);
  await supplier('/claims', {
    action: 'ACCEPT_CREDIT',
    debitNoteId: note.debitNoteId,
    creditRef: 'CREDIT4',
  });
  assert.equal(await back.deliverOne(), true);
  const final = (await api(path)).item;
  const mirror = (await supplier()).item;
  const sql = `SELECT count(*) AS ap, sum(total_amount) AS balance,
    (SELECT sum(qty_remaining) FROM product_batches WHERE purchase_id=?) AS units
    FROM supplier_payables WHERE purchase_id=? AND b2b_match_status='MATCHED'`;
  const row = pg
    ? await one(db, sql.replaceAll('?', '$1'), [draft.id])
    : db.prepare(sql).get(draft.id, draft.id);
  const ledger = [Number(row.ap), Number(row.balance), Number(row.units)];
  assert.deepEqual(ledger, [1, 2000, 2]);
  assert.equal(mirror.asns[0].receipt.lines[0].acceptedQty, 2);
  assert.equal(final.b2b.debitNotes[0].status, 'CREDIT_ACCEPTED');
  const events = (await api('b2b/outbox')).items.filter(
    (e) => e.correlationId === sent.b2b.correlationId,
  );
  assert.equal(events.length, 4);
  assert.ok(events.every((e) => e.status === 'DELIVERED' && e.attempts === 1));
  // Preserve object shapes and business values. Normalize only generated identifiers and times.
  const normalized = JSON.stringify(
    { terms, draft, sent, initial, agreed, grn, held, final, mirror, ledger },
    (key, value) => {
      if (value == null) return value;
      if (/^(createdAt|created_at|confirmedAt|confirmed_at|updated_at|resolved_at)$/.test(key))
        return '<timestamp>';
      if (
        /^(id|receipt_id|receiptId|asnId|asn_id|b2b_asn_id|debitNoteId)$/.test(key) &&
        !['S4', 'S4-A', 'S4-B', 'S4-S'].includes(value)
      )
        return typeof value === 'number' ? 0 : '<id>';
      if (typeof value === 'string')
        return value.replaceAll(draft.id, '<po>').replaceAll(grn.id, '<receipt>');
      return value;
    },
  );
  return JSON.parse(normalized);
}

test(
  'S4-P1..P4 signed dual-database trade, fencing and SQLite parity',
  { timeout: 120000 },
  async () => {
    const servers = [];
    const sqlite = openStorage(':memory:');
    const db = connect();
    try {
      await seed(sqlite, db);
      const pg = await flow(db, 'postgres', servers);
      const local = await flow(sqlite, 'sqlite', servers);
      assert.deepEqual(pg, local);
      console.log(
        'S4-P4 identical PO/ACK/ASN/invoice/GRN/credit JSON and ledgers: 1 AP, 2000 VND, 2 units, 1 rejection',
      );
    } finally {
      await Promise.all(
        servers.map(async (server) => {
          await server.b2bTransport.stop();
          if (server.listening) await new Promise((ok) => server.close(ok));
          if (server.db !== db && server.db !== sqlite) await server.db.close();
        }),
      );
      sqlite.close();
      await db.close();
    }
  },
);
