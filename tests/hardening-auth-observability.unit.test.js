'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { openDatabase } = require('../src/server/dal/database');
const { attachHttpRuntime } = require('../src/server/b2b/httpRuntime');
const { client, erpLogin } = require('./b2b-lifecycle.cjs');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');

test('unexpected PG unique violations return a redacted, non-retryable conflict', () => {
  const { sendError } = require('../src/server/middleware/rbac');
  const res = {
    writeHead(status, headers) {
      assert.equal(status, 409);
      assert.equal(headers['Retry-After'], undefined);
    },
    end(body) { this.body = JSON.parse(body); },
  };
  sendError(res, { code: '23505', message: 'private', detail: 'private', constraint: 'private' });
  assert.deepEqual(res.body, { error: { code: 'CONFLICT', message: 'Dữ liệu đã tồn tại.' } });
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('SQLite enables connection PRAGMAs before schema transactions and keeps WAL on reopen', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rf-pragmas-'));
  const proto = require('node:sqlite').DatabaseSync.prototype;
  const exec = proto.exec;
  let calls = 0;
  t.mock.method(proto, 'exec', function (sql) {
    if (/PRAGMA\s+(foreign_keys|journal_mode|busy_timeout|synchronous)\s*=/i.test(sql)) {
      assert.equal(this.isTransaction, false);
      calls++;
    }
    return exec.call(this, sql);
  });
  try {
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(join(root, 'test.db'));
      try {
        const get = (k) => Object.values(db.prepare('PRAGMA ' + k).get())[0];
        assert.equal(get('foreign_keys'), 1);
        assert.equal(get('journal_mode'), 'wal');
        assert.equal(get('busy_timeout'), 5000);
        assert.ok(get('synchronous') > 0);
        assert.equal(db.isTransaction, false);
        console.log(
          'SQLite foreign_keys=1 journal_mode=wal busy_timeout=5000 synchronous=' +
            get('synchronous'),
        );
      } finally {
        db.close();
      }
    }
    assert.ok(calls >= 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(t) {
  const logs = [];
  const server = require('node:http').createServer();
  const state = { queries: 0, closed: 0, stops: 0, down: false };
  server.db = {
    prepare() {
      state.queries++;
      if (state.down) throw Error('sensitive-marker');
      return { get: () => ({ ok: 1 }) };
    },
    exec() {},
    close() {
      state.closed++;
    },
  };
  server.b2bTransport = {
    workerHealthy: () => true,
    stop() {
      state.stops++;
    },
  };
  attachHttpRuntime(
    server,
    'erp',
    (req, res) => {
      req.resume();
      res.end('OK');
    },
    { drainMs: 100, requestLogger: (line) => logs.push(JSON.parse(line)) },
  );
  const base = await listen(server);
  t.after(() => server.shutdown());
  return {
    server,
    logs,
    state,
    get: (path, options) => fetch(base + path, { signal: AbortSignal.timeout(3000), ...options }),
  };
}

test('request correlation uses an allowlist and redacts headers, credentials, query and unknown path', async (t) => {
  const { get, logs } = await fixture(t);
  const marker = 'sensitive-marker';
  const r = await get('/api/auth/login?token=' + marker, {
    method: 'POST',
    headers: {
      'X-Request-Id': 'request_99',
      Authorization: 'Bearer ' + marker,
      Cookie: marker,
      'x-b2b-signature': marker,
    },
    body: JSON.stringify({ password: marker, token: marker, secret: marker }),
  });
  assert.equal(r.headers.get('x-request-id'), 'request_99');
  await r.text();
  const invalid = await get('/api/' + marker, { headers: { 'X-Request-Id': 'bad value' } });
  assert.match(
    invalid.headers.get('x-request-id'),
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  await invalid.text();
  assert.equal(logs.length, 2);
  assert.equal(logs[0].request_id, 'request_99');
  assert.equal(logs[0].path, '/api/auth/login');
  assert.equal(logs[0].status, 200);
  assert.deepEqual(Object.keys(logs[0]).sort(), [
    'branch_id',
    'db_client',
    'duration_ms',
    'level',
    'method',
    'path',
    'request_id',
    'status',
    'timestamp',
  ]);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /sensitive-marker|Authorization|Cookie|password|token|secret|x-b2b-signature/i,
  );
});
test('process liveness does not access storage, readiness fails closed without SQL details', async (t) => {
  const { get, state } = await fixture(t);
  assert.equal((await get('/healthz')).status, 200);
  assert.equal(state.queries, 0);
  assert.equal((await get('/readyz')).status, 200);
  state.down = true;
  const res = await get('/readyz');
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /sensitive-marker/);
  assert.equal((await get('/healthz')).status, 200);
  assert.equal(state.queries, 2);
});
test('drain rejects requests, stops worker and closes the store exactly once', async (t) => {
  const { get, state, server } = await fixture(t);
  const end = server.shutdown();
  assert.equal(server.shutdown(), end);
  const r = await get('/readyz');
  assert.equal(r.status, 503);
  assert.equal((await r.json()).status, 'draining');
  await end;
  assert.equal(state.closed, 1);
  assert.equal(state.stops, 1);
  assert.equal(server.listening, false);
});
test('SQLite runtime metrics require admin and never return user credentials', async () => {
  const server = createServer({ dbPath: ':memory:', requestLogger: () => {} });
  try {
    const api = client(await listen(server));
    const path = '/api/system/runtime-metrics';
    await api(path, { status: 401 });
    await api(path, { token: await erpLogin(api, 'thungan'), status: 403 });
    const m = await api(path, { token: await erpLogin(api, 'admin') });
    assert.equal(m.db_client, 'sqlite');
    assert.equal(m.pool, null);
    assert.equal(m.outbox.PENDING, 0);
    assert.doesNotMatch(JSON.stringify(m), /password|token|secret|authorization|cookie/i);
  } finally {
    await new Promise((done) => server.close(done));
    server.db.close();
  }
});
