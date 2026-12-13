'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
const { lockFefoBatches } = require('../src/server/dal/pgLocks');
const { literalSearch } = require('../src/server/dal/catalogSearch');
const { readRetail, retailRoute } = require('../src/server/bll/pgRetailReads');
const { claimSql } = require('../src/server/b2b/pgQueue');
const { globalTx, urls, listen } = require('./pg-sprint5-fixtures.cjs');

const { randomBytes } = require('node:crypto');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server');
const { installShutdown } = require('../src/server/b2b/runtime');
const { verifyToken } = require('../src/server/bll/security');
const { setTimeout: delay } = require('node:timers/promises');

assert.match(process.env.PG_PROOF_PROJECT || '', /^rf-pg-test-[a-z0-9-]+$/);
// Observe driver failures on both pool callbacks and transaction promises,
// including failures recovered by a service before the HTTP response.
test.beforeEach((t) => {
  const { Client } = require('pg');
  const query = Client.prototype.query;
  let aborted = 0;
  const observe = (err) => {
    if (err?.code === '25P02') aborted++;
  };
  t.mock.method(Client.prototype, 'query', function (...args) {
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = function (err, ...rest) {
        observe(err);
        return callback.call(this, err, ...rest);
      };
    }
    const result = query.apply(this, args);
    if (result?.then)
      return result.catch((err) => {
        observe(err);
        throw err;
      });
    return result;
  });
  t.after(() => assert.equal(aborted, 0, 'aborted PostgreSQL transaction'));
});

function api(base) {
  return async (
    path,
    status = 200,
    { token, body, method = body ? 'POST' : 'GET', headers = {} } = {},
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...headers,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const data = await response.json();
    assert.equal(
      response.status,
      status,
      method + ' ' + path.split('?')[0] + ' ' + (data.error?.code || ''),
    );
    assert.ok(response.headers.get('x-request-id'));
    if (status === 429)
      assert.equal(
        Number(response.headers.get('retry-after')),
        data.error.details.retryAfterSeconds,
      );
    if (headers['X-Request-Id'])
      assert.equal(response.headers.get('x-request-id'), headers['X-Request-Id']);
    return data;
  };
}
const login = (call, username, password = '123456', status = 200) =>
  call('/api/auth/login', status, { body: { username, password } });

async function lifecycle(call, verifyRevoked) {
  const session = await login(call, ' THUNGAN ');
  const { token } = session;
  assert.ok(session.user.lastLoginAt);
  assert.ok(!Object.hasOwn(session.user, 'password_hash'));
  assert.equal(session.branchContext.branchId, 'CN01');
  assert.ok((await call('/api/products', 200, { token })).items.length > 0);
  await call('/api/shifts/current', 200, { token });
  const me = await call('/api/auth/me', 200, { token });
  assert.deepEqual(me.user, session.user);
  assert.deepEqual(me.branchContext, session.branchContext);
  assert.deepEqual((await call('/api/branch-context', 200, { token })).item, me.branchContext);
  assert.deepEqual((await call('/api/store-config')).storeConfig, me.storeConfig);
  await call('/api/auth/me', 403, { token, headers: { 'X-Branch-Id': 'CN02' } });
  await call('/api/auth/me', 403, { token, headers: { 'X-Register-Id': 'unknown' } });
  await call('/api/auth/me', 403, { token, method: 'PATCH', body: { role: 'ADMIN' } });
  await call('/api/auth/me', 403, {
    token,
    method: 'PATCH',
    body: { email: 'admin@retailflow.vn' },
  });
  const patch = await call('/api/auth/me', 200, {
    token,
    method: 'PATCH',
    body: { fullName: 'Kiểm thử ca', email: 'cashier@example.test' },
  });
  assert.equal(patch.user.fullName, 'Kiểm thử ca');
  await call('/api/auth/logout', 200, { token, method: 'POST' });
  await call('/api/products', 401, { token });
  if (verifyRevoked) await verifyRevoked(token);
  const old = (await login(call, 'thungan')).token;
  const other = (await login(call, 'thungan')).token;
  const newPassword = randomBytes(20).toString('hex');
  const body = { currentPassword: '123456', newPassword, confirmPassword: newPassword };
  await call('/api/auth/change-password', 400, {
    token: old,
    body: { ...body, currentPassword: 'wrong' },
  });
  const changed = await call('/api/auth/change-password', 200, { token: old, body });
  for (const invalid of [old, other]) await call('/api/auth/me', 401, { token: invalid });
  await call('/api/auth/me', 200, { token: changed.token });
  await login(call, 'thungan', '123456', 401);
  const renewed = await login(call, 'thungan', newPassword);
  await call('/api/auth/change-password', 200, {
    token: renewed.token,
    body: { currentPassword: newPassword, newPassword: '123456' },
  });
  for (let i = 0; i < 2; i++) await login(call, 'kho', 'incorrect', 401);
  const locked = await login(call, 'kho', '123456', 429);
  assert.equal(locked.error.code, 'TOO_MANY_REQUESTS');
  return { branch: me.branchContext, permissions: me.user.permissions, role: me.user.role };
}

test(
  'H-P1 SQLite and PostgreSQL auth lifecycle on independent connections',
  { timeout: 45000 },
  async () => {
    const opts = { rateLimit: { maxFailedAttempts: 2, lockMs: 60000 }, requestLogger: () => {} };
    const db = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
    const peer = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
    const servers = [];
    try {
      const sqlite = createServer({ ...opts, dbPath: ':memory:' });
      servers.push(sqlite);
      const pg = createServer({ ...opts, db });
      servers.push(pg);
      const second = createServer({ ...opts, db: peer });
      servers.push(second);
      const baseline = await lifecycle(api(await listen(sqlite)));
      const remote = api(await listen(second));
      const call = api(await listen(pg));
      const actual = await lifecycle(call, async (token) => {
        const { jti } = verifyToken(token);
        assert.equal(
          (await peer.queryOne('SELECT user_id FROM revoked_tokens WHERE jti=$1', [jti])).user_id,
          'NV003',
        );
        await remote('/api/auth/me', 401, { token });
      });
      assert.deepEqual(actual, baseline);
      assert.deepEqual(await peer.queryMany('SELECT action FROM audit_logs'), []);
      const rows = await globalTx(peer, tx => tx.queryMany("SELECT action FROM audit_logs WHERE action LIKE 'AUTH_%'"));
      for (const action of [
        'AUTH_LOGIN',
        'AUTH_LOGOUT',
        'AUTH_RATE_LIMITED',
        'AUTH_LOGIN_FAILED',
        'AUTH_CHANGE_PASSWORD',
        'AUTH_UPDATE_PROFILE',
      ])
        assert.ok(
          rows.some((r) => r.action === action),
          action,
        );
      await globalTx(db, (tx) =>
        tx.execute("UPDATE users SET must_change_password=true WHERE id='NV004'"),
      );
      const forced = await login(remote, 'kho');
      assert.equal(
        (await remote('/api/products', 403, { token: forced.token })).error.code,
        'MUST_CHANGE_PASSWORD',
      );
      await remote('/api/auth/me', 200, { token: forced.token });
      const renewed = await remote('/api/auth/change-password', 200, {
        token: forced.token,
        body: { currentPassword: '123456', newPassword: randomBytes(16).toString('hex') },
      });
      await globalTx(db, (tx) => tx.execute("UPDATE users SET status='LOCKED' WHERE id='NV004'"));
      await remote('/api/auth/me', 401, { token: renewed.token });
      console.log(
        'H-P1 login/catalog/POS 200, wrong branch/register 403, logout 200, revoked 401 on both pools, failed login 401/401/429, password revoked 2 sessions, forced change 403/200, SQLite parity',
      );
    } finally {
      await Promise.all(servers.map((s) => s.shutdown()));
      await Promise.all([peer.close(), db.close()]);
    }
  },
);

test(
  'H-P2 liveness, readiness, redacted JSON and role-scoped runtime data',
  { timeout: 30000 },
  async () => {
    const records = [];
    const requestLogger = (line) => records.push(JSON.parse(line));
    const db = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
    const marker = randomBytes(19).toString('hex');
    const servers = [];
    try {
      const gateway = await createSupplierGateway({
        engine: 'postgres',
        gatewayDatabaseUrl: urls.gateway,
        b2b: { partnerId: 'HP2', secret: marker, url: 'http://backend:3000' },
        operatorPassword: marker,
        requestLogger,
      });
      servers.push(gateway);
      const url = await listen(gateway);
      const supplier = api(url);
      await supplier('/healthz');
      await supplier('/readyz');
      const erp = createServer({ db, requestLogger, gatewayHealthUrl: url + '/api/health' });
      servers.push(erp);
      const call = api(await listen(erp));
      const headers = {
        'X-Request-Id': 'hp2-ok',
        Authorization: 'Bearer ' + marker,
        Cookie: marker,
        'X-B2B-Signature': marker,
      };
      await call('/healthz?token=' + marker, 200, { headers });
      const ready = await call('/readyz');
      assert.deepEqual(ready.checks, {
        database: true,
        migrations: true,
        worker: true,
        gateway: true,
      });
      await call('/api/auth/login', 401, {
        body: { username: 'unknown', password: marker, secret: marker },
      });
      const admin = await login(call, 'admin');
      const cashier = await login(call, 'thungan');
      const path = '/api/system/runtime-metrics';
      await call(path, 401);
      await call(path, 403, { token: cashier.token });
      // Include one row per state and a different branch in the same database.
      await globalTx(db, (tx) =>
        tx.execute(`
        INSERT INTO b2b_outbox_events(event_id,branch_id,partner_id,idempotency_key,correlation_id,event_type,
          raw_body,status,next_attempt_at,created_at,lease_owner,lease_expires_at)
        SELECT 'HP2-'||n,CASE WHEN n=5 THEN 'CN02' ELSE 'CN01' END,'METRICS','HP2-'||n,'M-'||n,
          'GRN_RECEIVED','{}',s,now(),now(),CASE WHEN s='IN_PROGRESS' THEN 'metrics' END,
          CASE WHEN s='IN_PROGRESS' THEN now()+interval '1 minute' END
        FROM unnest(ARRAY['PENDING','RETRYING','IN_PROGRESS','DEAD_LETTER','PENDING']) WITH ORDINALITY AS rows(s,n)`),
      );
      const m = await call(path, 200, { token: admin.token });
      assert.equal(m.db_client, 'postgres');
      assert.ok(m.memory.rss > 0 && m.uptime_seconds >= 0);
      assert.ok(m.pool.total >= 1 && m.pool.idle >= 0 && m.pool.waiting === 0);
      const counts = await globalTx(db, (tx) =>
        tx.queryMany(
          'SELECT status,count(*)::int AS n FROM b2b_outbox_events WHERE branch_id=$1 GROUP BY status',
          [m.branch_id],
        ),
      );
      for (const status of ['PENDING', 'DEAD_LETTER', 'IN_PROGRESS', 'RETRYING'])
        assert.equal(m.outbox[status], counts.find((row) => row.status === status)?.n ?? 0);
      assert.ok(Object.values(m.outbox).every((n) => n >= 1));
      await globalTx(db, (tx) =>
        tx.execute(
          "DELETE FROM b2b_outbox_events WHERE partner_id='METRICS' AND event_id LIKE 'HP2-%'",
        ),
      );
      // A future migration on disk or an extra version in the DB must prevent readiness.
      await db.execute("INSERT INTO schema_migrations(version) VALUES('fixture_future')");
      try {
        const skew = await call('/readyz', 503);
        assert.equal(skew.checks.migrations, false);
        await call('/healthz');
      } finally {
        await db.execute("DELETE FROM schema_migrations WHERE version='fixture_future'");
      }
      await call('/readyz');
      await gateway.shutdown();
      assert.equal((await call('/readyz', 503)).checks.gateway, false);
      await db.close();
      assert.equal((await call('/readyz', 503)).checks.database, false);
      await call('/healthz');
      await delay(10);
      assert.ok(records.some((r) => r.request_id === 'hp2-ok' && r.path === '/healthz'));
      assert.ok(records.some((r) => r.branch_id === 'CN01' && r.path === path && r.status === 200));
      for (const row of records)
        assert.ok(
          row.request_id && row.timestamp && row.db_client === 'postgres' && row.duration_ms >= 0,
        );
      const output = JSON.stringify([records, m]);
      for (const value of [
        marker,
        admin.token,
        cashier.token,
        process.env.JWT_SECRET,
        process.env.ERP_PASSWORD,
        process.env.GATEWAY_PASSWORD,
      ])
        assert.ok(!output.includes(value), 'credential leaked');
      assert.doesNotMatch(output, /authorization|cookie|password|token|secret|x-b2b-signature/i);
      console.log(
        'H-P2 liveness 200, readiness 200, migration/Gateway/DB 503, no sensitive fields, metrics 401/403/200',
        m.pool,
        m.outbox,
      );
    } finally {
      await Promise.all(servers.map((s) => s.shutdown()));
      await db.close();
    }
  },
);

// Start an actual HTTP request but hold the last bytes until both services drain.
async function activeRequest(server, url, body) {
  const ready = Promise.withResolvers();
  const finished = Promise.withResolvers();
  server.once('request', () => ready.resolve());
  const req = require('node:http').request(
    url + '/api/auth/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
    },
    (res) => {
      res.resume();
      res.on('end', () => finished.resolve(res.statusCode));
    },
  );
  req.on('error', () => {
    ready.resolve();
    finished.resolve(0);
  });
  req.write('{');
  await ready.promise;
  return { release: () => req.end(JSON.stringify(body).slice(1)), result: finished.promise };
}
test(
  'H-P3 drain HTTP and in-flight outbox lease before closing both PG pools',
  { timeout: 30000 },
  async () => {
    const id = 'hp3-' + randomBytes(8).toString('hex');
    const url = (track) => urls[track] + '?application_name=' + id;
    const db = createAsyncAdapter({ engine: 'postgres', connectionString: url('erp') });
    const release = Promise.withResolvers(),
      claimed = Promise.withResolvers();
    const secret = randomBytes(32).toString('hex');
    const opts = { drainMs: 400, requestLogger: () => {} };
    const servers = [],
      active = [],
      detach = [];
    const monitors = [];
    try {
      const gw = await createSupplierGateway({
        ...opts,
        engine: 'postgres',
        gatewayDatabaseUrl: url('gateway'),
        b2b: { partnerId: 'APEX', secret, url: 'http://backend:3000' },
        operatorPassword: secret,
      });
      servers.push(gw);
      const gatewayUrl = await listen(gw);
      const erp = createServer({
        ...opts,
        db,
        b2b: { partnerId: 'APEX', secret, allowedOrigins: [gatewayUrl], url: gatewayUrl, intervalMs: 100 },
        b2bRuntime: {
          send: async (_, init) => {
            const { eventId } = JSON.parse(init.body);
            claimed.resolve(eventId);
            await release.promise;
            return Response.json({ eventId });
          },
        },
      });
      servers.push(erp);
      const erpUrl = await listen(erp);
      await api(erpUrl)('/api/health');
      const eventId = await globalTx(db, (tx) =>
        erp.b2bTransport.enqueue(tx, 'GRN_RECEIVED', id, {
          branchId: 'CN01',
          purchaseId: 'S5-OLD',
        }),
      );
      const lease = () =>
        globalTx(db, (tx) =>
          tx.queryOne('SELECT status,lease_owner FROM b2b_outbox_events WHERE event_id=$1', [
            eventId,
          ]),
        );
      const timer = AbortSignal.timeout(6000);
      assert.equal(
        await Promise.race([
          claimed.promise,
          new Promise((done) => timer.addEventListener('abort', () => done(null), { once: true })),
        ]),
        eventId,
      );
      assert.equal((await lease()).status, 'IN_PROGRESS');
      active.push(await activeRequest(erp, erpUrl, { username: 'quanly', password: '123456' }));
      active.push(await activeRequest(gw, gatewayUrl, { password: secret }));
      for (const track of ['erp', 'gateway']) {
        const observer = createAsyncAdapter({ engine: 'postgres', connectionString: urls[track] });
        monitors.push(observer);
      }
      const count = (observer) =>
        observer
          .queryOne(
            'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1',
            [id],
          )
          .then((r) => r.n);
      for (const observer of monitors) assert.ok((await count(observer)) > 0);
      // Exercise the installed handlers without signalling the parent test runner.
      detach.push(installShutdown(erp, 'ERP'));
      const term = process.listeners('SIGTERM').at(-1);
      detach.push(installShutdown(gw, 'Gateway'));
      const interrupt = process.listeners('SIGINT').at(-1);
      const end = term();
      assert.equal(term(), end);
      const other = interrupt();
      for (const base of [erpUrl, gatewayUrl])
        assert.equal((await api(base)('/readyz', 503)).status, 'draining');
      active.forEach((r) => r.release());
      release.resolve();
      assert.deepEqual(await Promise.all(active.map((r) => r.result)), [200, 200]);
      await Promise.all([end, other]);
      for (const s of servers) {
        assert.equal(s.listening, false);
        assert.ok(!s.b2bTransport.pending && !s.b2bTransport.timer);
        assert.equal(s.db.poolStats().total, 0);
      }
      const final = await globalTx(monitors[0], (tx) =>
        tx.queryOne(
          'SELECT status,lease_owner,lease_expires_at FROM b2b_outbox_events WHERE event_id=$1',
          [eventId],
        ),
      );
      assert.deepEqual(final, { status: 'DELIVERED', lease_owner: null, lease_expires_at: null });
      for (const observer of monitors) {
        for (let i = 0; i < 50 && (await count(observer)); i++) await delay(20);
        assert.equal(await count(observer), 0);
      }
      console.log(
        'H-P3 SIGTERM/SIGINT handlers: draining 503/503, active HTTP 200/200, lease DELIVERED, timers 0, pg_stat_activity 0/0',
      );
    } finally {
      release.resolve();
      detach.forEach((fn) => fn());
      await Promise.all(servers.map((s) => s.shutdown()));
      await Promise.all([...monitors, db].map((s) => s.close()));
    }
  },
);

const scale = 8192;
test('Gateway direct close waits for the worker and releases its PostgreSQL pool', async () => {
  const marker = randomBytes(19).toString('hex');
  const gateway = await createSupplierGateway({
    engine: 'postgres',
    gatewayDatabaseUrl: urls.gateway,
    b2b: { partnerId: 'CLOSE', secret: marker, url: 'http://backend:3000' },
    b2bRuntime: { autoStart: false },
    operatorPassword: marker,
  });
  let release;
  try {
    await listen(gateway);
    gateway.b2bTransport.pending = new Promise((resolve) => {
      release = resolve;
    });
    await new Promise((resolve) => gateway.close(resolve));
    assert.equal((await gateway.db.queryOne('SELECT 1 AS n')).n, 1);
    release();
    for (let i = 0; i < 100 && gateway.db.poolStats().total; i++) await delay(20);
    assert.equal(gateway.db.poolStats().total, 0);
    await assert.rejects(gateway.db.queryOne('SELECT 1'), /Adapter is closed/);
    console.log('RF-COLD-06 direct close: worker drained, pool=0');
  } finally {
    release?.();
    if (gateway.listening) await gateway.shutdown();
    await gateway.db.close();
  }
});

async function populate(tx) {
  await tx.execute(`
 INSERT INTO products(id,sku,barcode,name,category_code,unit_code,supplier_id,sale_price,cost_price,created_at,updated_at)
 SELECT 'HP'||n,'BENCH-'||n,'BC'||n,'Probe '||n,p.category_code,p.unit_code,p.supplier_id,1000,500,now(),now()
 FROM generate_series(1,${scale}) n CROSS JOIN products p WHERE p.id='SP001';
 INSERT INTO branch_inventory(branch_id,product_id,stock_qty)
 SELECT 'CN02','HP'||n,1 FROM generate_series(1,${scale}) n;
 INSERT INTO product_batches(id,batch_code,product_id,initial_qty,qty_remaining,expiry_date,created_at,branch_id)
 SELECT 'HB'||n,'LOT'||n,'HP'||((n-1)%1024+1),1,1,'2099-10-20',now(),
 CASE WHEN n%2=0 THEN 'CN02' ELSE 'CN01' END FROM generate_series(1,${scale}) n;
 INSERT INTO stock_movements(id,product_id,stock_before,delta,stock_after,doc_type,doc_id,actor_name,created_at,branch_id)
 SELECT 'HM'||n,'HP'||n,0,1,1,'IN','GR'||n,'bench',now(),CASE WHEN n%2=0 THEN 'CN02' ELSE 'CN01' END
 FROM generate_series(1,${scale}) n;
 INSERT INTO cashier_shifts(id,cashier_id,opened_at,closed_at,status,branch_id)
 SELECT 'HS'||n,'NV002','2026-09-01 00:00+07','2026-09-01 23:59+07','DaDong',CASE WHEN n%2=0 THEN 'CN02' ELSE 'CN01' END
 FROM generate_series(1,256) n;
 INSERT INTO orders(id,cashier_id,shift_id,subtotal,total_amount,payment_method,created_at,branch_id)
 SELECT 'HO'||n,'NV002','HS'||((n-1)%256+1),1000,1000,'CASH',
 timestamptz '2026-09-01 00:00+07'+n*interval '1 second',CASE WHEN n%2=0 THEN 'CN02' ELSE 'CN01' END
 FROM generate_series(1,${scale}) n;
 INSERT INTO b2b_outbox_events(event_id,partner_id,branch_id,idempotency_key,correlation_id,event_type,raw_body,status,next_attempt_at,created_at)
 SELECT 'HE'||n,'BENCH',CASE WHEN n%2=0 THEN 'CN02' ELSE 'CN01' END,'HE'||n,'HC'||n,'GRN_RECEIVED','{}',
 CASE WHEN n%1024=0 THEN 'PENDING' ELSE 'DELIVERED' END,now(),now() FROM generate_series(1,${scale}) n;
 UPDATE b2b_outbox_events SET status='IN_PROGRESS',lease_owner='expired',lease_expires_at=now()-interval '1 minute'
 WHERE event_id='HE7';
 ANALYZE products; ANALYZE branch_inventory; ANALYZE product_batches; ANALYZE stock_movements; ANALYZE orders; ANALYZE b2b_outbox_events;`);
}
function flatten(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(flatten)];
}
async function explain(tx, sql, args) {
  const row = await tx.queryOne('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args);
  const info = row['QUERY PLAN'][0];
  const nodes = flatten(info.Plan);
  return {
    indexes: nodes.filter((n) => n['Index Name']).map((n) => n['Index Name']),
    scans: nodes.filter((n) => n['Node Type'] === 'Seq Scan').map((n) => n['Relation Name']),
    buffers: info.Plan['Shared Hit Blocks'] + info.Plan['Shared Read Blocks'],
    ms: info['Execution Time'],
    rows: info.Plan['Actual Rows'],
  };
}
async function report(tx, label, sql, args) {
  const samples = [];
  for (let j = 0; j < 5; j++) samples.push(await explain(tx, sql, args));
  const plan = samples.sort((a, b) => a.ms - b.ms)[2];
  console.log('H-P4', label, JSON.stringify(plan));
  return plan;
}
const shiftSql = `SELECT shift_id,count(*),sum(total_amount) FROM orders WHERE branch_id=$1 AND shift_id=$2
 AND created_at >= $3::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
 AND created_at < ($3::date+1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
 GROUP BY shift_id`;
const shiftParams = ['CN02', 'HS2', '2026-09-01'];
test('H-P4 scaled query plans in a rollback-only fixture', async () => {
  const db = createAsyncAdapter({ engine: 'postgres', connectionString: urls.erp });
  const end = new Error('discard benchmark');
  try {
    await assert.rejects(
      globalTx(db, async (tx) => {
        // Compare on identical rows with the normal planner, never on a persistent database.
        assert.match(process.env.PG_PROOF_PROJECT || '', /^rf-pg-test-[a-z0-9-]+$/);
        await tx.execute(
          'DROP INDEX idx_products_literal_search,idx_orders_branch_shift_time,idx_orders_branch_time',
        );
        await populate(tx);
        for (const [table, key, prefix] of [
          ['product_batches', 'id', 'HB'],
          ['orders', 'id', 'HO'],
          ['stock_movements', 'id', 'HM'],
          ['b2b_outbox_events', 'event_id', 'HE'],
        ]) {
          const row = await tx.queryOne(
            'SELECT count(*)::int AS n,count(distinct branch_id)::int AS branches FROM ' +
              table +
              ' WHERE ' +
              key +
              ' ~ $1',
            ['^' + prefix + '[0-9]+$'],
          );
          assert.deepEqual(row, { n: scale, branches: 2 });
        }
        console.log('H-P4 batches/orders/stock_movements/outbox', scale, 'each, branches=2');
        await tx.queryOne(
          "SELECT set_config('app.scope_mode','branch',true),set_config('app.current_branch_id','CN02',true)",
        );
        const fefo = await lockFefoBatches(
          { queryMany: (sql, args) => report(tx, 'FEFO', sql, args) },
          { branchId: 'CN02', productId: 'HP2' },
          '2026-09-01',
        );
        const searchArgs = ['CN02'];
        const filter = literalSearch(
          ['p.sku', 'p.id', 'p.name', 'p.barcode', 'p.brand'],
          'BENCH-7002',
          searchArgs,
          'postgres',
        );
        const searchSql = `SELECT p.id,b.stock_qty FROM products p LEFT JOIN branch_inventory b ON b.product_id=p.id AND b.branch_id=$1 WHERE ${filter}`;
        const search = await report(tx, 'ILIKE-before', searchSql, searchArgs);
        const sku = await report(
          tx,
          'SKU',
          `SELECT p.id,b.stock_qty FROM products p LEFT JOIN branch_inventory b ON b.product_id=p.id AND b.branch_id=$1 WHERE lower(p.sku)=lower($2)`,
          ['CN02', 'BENCH-7002'],
        );
        const shift = await report(tx, 'shift-before', shiftSql, shiftParams);
        await tx.queryOne("SELECT set_config('app.scope_mode','global',true)");
        await tx.execute(
          require('node:fs').readFileSync(
            require('node:path').resolve(__dirname, '../migrations/pg/erp/006_perf_indexes.sql'),
            'utf8',
          ),
        );
        await tx.queryOne("SELECT set_config('app.scope_mode','branch',true)");
        const afterSearch = await report(tx, 'ILIKE-after', searchSql, searchArgs);
        const afterShift = await report(tx, 'shift-after', shiftSql, shiftParams);
        for (const [plan, index, rows] of [
          [fefo, 'idx_product_batches_branch_fefo', 8],
          [sku, 'idx_products_sku_ci', 1],
          [afterShift, 'idx_orders_branch_shift_time', 1],
          [afterSearch, 'idx_products_literal_search', 1],
        ]) {
          assert.ok(plan.indexes.includes(index), index);
          assert.equal(plan.rows, rows);
        }
        assert.ok(sku.indexes.includes('branch_inventory_pkey'));
        assert.ok(afterSearch.buffers < search.buffers && afterShift.buffers < shift.buffers);
        await tx.queryOne("SELECT set_config('app.scope_mode','global',true)");
        const claim = await explain(tx, claimSql, [5, 'BENCH', 'owner', 10000, 5]);
        console.log('H-P4 claim', JSON.stringify(claim));
        assert.equal(claim.rows, 5);
        assert.ok(
          claim.indexes.some((name) =>
            /^idx_b2b_(due|expired|predecessor|outbox_ready)$/.test(name),
          ),
        );
        assert.ok(!claim.scans.includes('b2b_outbox_events'));
        // Reuse the 8192 orders across multiple business days, keeping the shift benchmark intact.
        await tx.execute(`UPDATE orders SET created_at=timestamptz '2020-09-01 00:00+07' +
          CASE id WHEN 'HO258' THEN interval '1 day -1 millisecond'
                  WHEN 'HO4' THEN interval '1 day' WHEN 'HO6' THEN interval '-1 millisecond'
                  WHEN 'HO8' THEN interval '1 day'
                  ELSE ((substring(shift_id from 3)::int - 1) / 2) * interval '1 day' END,
          note=CASE WHEN id='HO2' THEN '50%_literal' ELSE '5000literal' END
          WHERE id ~ '^HO[0-9]+$'; ANALYZE orders`);
        await tx.queryOne("SELECT set_config('app.scope_mode','branch',true)");
        const url = new URL('http://backend/api/orders?fromDate=2020-09-01&toDate=2020-09-01');
        const ctx = { branchId: 'CN02', user: { role_code: 'MANAGER' } };
        let plan;
        const observed = {
          queryOne: (sql, args) => tx.queryOne(sql, args),
          async queryMany(sql, args) {
            plan = await report(tx, 'orders-day', sql, args);
            return tx.queryMany(sql, args);
          },
        };
        const day = await readRetail(observed, retailRoute(url), ctx, url.searchParams);
        assert.ok(plan.indexes.includes('idx_orders_branch_time'));
        assert.ok(!plan.scans.includes('orders'));
        assert.equal(plan.rows, 32);
        assert.equal(day.items.length, 32);
        assert.equal(day.items[0].id, 'HO258');
        assert.ok(day.items.some((item) => item.id === 'HO2'));
        assert.ok(day.summary.total >= scale / 2);
        url.searchParams.set('search', '%_');
        const match = await readRetail(tx, retailRoute(url), ctx, url.searchParams);
        assert.deepEqual(
          match.items.map((item) => item.id),
          ['HO2'],
        );
        assert.deepEqual(match.summary, day.summary);
        throw end;
      }),
      (e) => e === end,
    );
  } finally {
    await db.close();
  }
});
