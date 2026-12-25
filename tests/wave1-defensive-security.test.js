'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync, existsSync } = require('node:fs');
const { once } = require('node:events');
const { createServer } = require('../server');
const { signToken } = require('../src/server/bll/security');
const { parseJson, transportConfig, signedHeaders } = require('../src/server/b2b/protocol');
const { B2bTransport } = require('../src/server/b2b/transport');
const format = require('../src/server/bll/pgBackupFormat');
const settings = {
  partnerId: 'W1',
  secret: randomBytes(32).toString('hex'),
  url: 'https://supplier.example',
};

async function fixture(t) {
  const server = createServer({
    dbPath: ':memory:',
    rateLimit: { maxFailedAttempts: 2 },
    b2b: settings,
    b2bRuntime: { autoStart: false },
    requestLogger: () => {},
  });
  t.after(async () => {
    try {
      await new Promise((resolve) => server.close(resolve));
    } finally {
      server.db.close();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function call(
    path,
    status,
    token,
    body,
    headers = {},
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method,
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: 'Bearer ' + token }),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, path + ' ' + (data.error?.code || res.status));
    return data;
  }
  const login = async (username) =>
    (await call('auth/login', 200, null, { username, password: '123456' })).token;
  return { call, login, db: server.db };
}

test('W1-B01..06 reject expired, logged-out and stale sessions, limit failures and require admin', async (t) => {
  const { call, login, db } = await fixture(t);
  const token = await login('thungan');
  await call('auth/me', 200, token);
  await call('staff/NV003/branch', 403, token, { branchId: 'CN01', isHq: true }, {}, 'PATCH');
  await call('auth/me', 401);
  await call('auth/me', 401, signToken({ sub: 'NV003', tv: 1 }, undefined, -60).token);
  await call('system/backup', 403, token);
  await call('system/restore', 403, token, {});
  await call('system/runtime-metrics', 403, token);
  await call('auth/logout', 200, token, {});
  await call('auth/me', 401, token);
  const fresh = await login('thungan');
  db.prepare("UPDATE users SET token_version=token_version+1 WHERE username='thungan'").run();
  await call('auth/me', 401, fresh);
  for (const status of [401, 401, 429])
    await call('auth/login', status, null, { username: 'thungan', password: 'wrong' });
});

test('W1-C01..05,08 signed acknowledgement commits once, DLQ replay is authorized and state-bound', async (t) => {
  const { call, login, db } = await fixture(t);
  const manager = await login('quanly');
  const warehouse = await login('kho');
  db.prepare("UPDATE suppliers SET b2b_partner_code=?,b2b_endpoint_url=? WHERE id='NCC003'").run(
    settings.partnerId,
    settings.url,
  );
  const { item } = await call('purchases', 201, warehouse, {
    supplierId: 'NCC003',
    items: [{ productId: 'SP006', qty: 10, unitCost: 1000, expiryDate: '2099-12-31' }],
  });
  const { item: po } = await call('purchases/' + item.id + '/send', 200, warehouse, {});
  const event = {
    schemaVersion: '1.0',
    eventId: 'W1-ACK',
    eventType: 'PO_ACKNOWLEDGED',
    correlationId: po.b2b.correlationId,
    occurredAt: new Date().toISOString(),
    producer: 'supplier-gateway',
    partnerId: settings.partnerId,
    payload: { branchId: 'CN01', purchaseId: item.id, revision: 1 },
  };
  const raw = JSON.stringify(event);
  const send = (status, body = raw, when = Date.now(), key = settings.secret) =>
    call('b2b/webhooks', status, null, body, signedHeaders(event, body, key, when));
  await send(401, raw, Date.now(), 'different');
  for (const seconds of [-310, 310]) await send(401, raw, Date.now() + seconds * 1000);
  await send(400, '{');
  await send(413, ' '.repeat(512 * 1024 + 1));
  assert.equal((await send(200)).duplicate, false);
  assert.equal((await send(200)).duplicate, true);
  await send(409, JSON.stringify({ ...event, payload: { ...event.payload, revision: 2 } }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM b2b_inbox_events WHERE event_id='W1-ACK'").get().n, 1);
  const id = (await call('b2b/outbox', 200, manager)).items[0].eventId;
  const path = 'b2b/outbox/' + id + '/replay';
  await call(path, 403, await login('thungan'), {});
  await call(path, 409, manager, {});
});

test('W1-C05 B2B JSON depth is bounded independently of body length', () => {
  assert.throws(() => parseJson(Buffer.from('['.repeat(80) + '0' + ']'.repeat(80))), {
    statusCode: 400,
  });
});

test('W1-C06 validate all DNS answers and literal targets before dispatch, including mapped IPv6', async () => {
  let sent = 0;
  const dispatch = async (url, addresses, allowedOrigins = []) => {
    const config = transportConfig('retailflow-erp', { ...settings, url, allowedOrigins });
    const worker = new B2bTransport(null, config, null, {
      lookup: async () => addresses.map((address) => ({ address })),
      send: async () => {
        sent++;
        return Response.json({ eventId: 'ack' });
      },
    });
    return worker.dispatch({ raw_body: '{}', event_id: 'ack' });
  };
  const publicIp = '93.184.216.34';
  for (const address of [
    '127.1.2.3',
    '169.254.169.254',
    '10.2.1.1',
    '172.31.0.1',
    '192.168.1.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::2',
    'febf::1',
    'fc00::1',
    'fd00::4',
    '::ffff:127.0.0.1',
    '::ffff:5db8:d822',
  ]) {
    const host = address.includes(':') ? '[' + address + ']' : address;
    assert.equal(await dispatch('https://' + host, [publicIp]), 'DELIVERY_UNAVAILABLE', address);
    assert.equal(await dispatch(settings.url, [publicIp, address]), 'DELIVERY_UNAVAILABLE');
  }
  assert.throws(
    () => transportConfig('retailflow-erp', { ...settings, url: 'https://name@supplier.example' }),
    { statusCode: 400 },
  );
  assert.equal(await dispatch('http://supplier.example', [publicIp]), 'DELIVERY_UNAVAILABLE');
  assert.equal(await dispatch(settings.url, []), 'DELIVERY_UNAVAILABLE');
  assert.equal(sent, 0);
  assert.equal(await dispatch(settings.url, [publicIp]), undefined);
  assert.equal(
    await dispatch('http://supplier-gateway:4174', [], ['http://supplier-gateway:4174']),
    undefined,
  );
  assert.equal(sent, 2);
  const { resolveTarget } = require('../src/server/b2b/outbound');
  let lookups = 0;
  const answer = await resolveTarget(
    transportConfig('retailflow-erp', settings),
    AbortSignal.timeout(1000),
    async () => {
      lookups++;
      return [{ address: publicIp }];
    },
  );
  assert.equal(answer, publicIp);
  assert.equal(lookups, 1);
});

test('RF21-AUD-04 reject NAT64, IPv6 documentation, and IPv4 benchmarking ranges unless in allowedOrigins', async (t) => {
  const { resolveTarget } = require('../src/server/b2b/outbound');
  let sent = 0;
  const dispatch = async (url, addresses, allowedOrigins = []) => {
    const config = transportConfig('retailflow-erp', { ...settings, url, allowedOrigins });
    const worker = new B2bTransport(null, config, null, {
      lookup: async () => addresses.map((address) => ({ address })),
      send: async () => {
        sent++;
        return Response.json({ eventId: 'ack' });
      },
    });
    return worker.dispatch({ raw_body: '{}', event_id: 'ack' });
  };
  const publicV4 = '93.184.216.34';
  const publicV6 = '2606:2800:220:1:248:1893:25c8:1946';

  const blockedRanges = [
    [
      '64:ff9b::/96 (Well-Known Prefix NAT64 - RFC 6052)',
      [
        '64:ff9b::',
        '64:ff9b::127.0.0.1',
        '64:ff9b::7f00:1',
        '64:ff9b::169.254.169.254',
        '64:ff9b::a9fe:a9fe',
        '64:ff9b::192.0.2.1',
        '0064:FF9B:0000:0000:0000:0000:7F00:0001',
        '64:ff9b::ffff:ffff',
      ],
    ],
    [
      '64:ff9b:1::/48 (Local-Use Prefix NAT64 - RFC 8215)',
      [
        '64:ff9b:1::',
        '64:ff9b:1::127.0.0.1',
        '64:ff9b:1::7f00:1',
        '64:ff9b:1:fffe::169.254.169.254',
        '64:ff9b:1:ffff:ffff:ffff:ffff:ffff',
      ],
    ],
    [
      '2001:db8::/32 (Documentation prefix - RFC 3849)',
      [
        '2001:db8::',
        '2001:db8::1',
        '2001:0db8:85a3::8a2e:370:7334',
        '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
      ],
    ],
    [
      '198.18.0.0/15 (IPv4 Benchmarking - RFC 2544)',
      [
        '198.18.0.0',
        '198.18.0.1',
        '198.19.0.1',
        '198.19.255.254',
        '198.19.255.255',
        '::ffff:198.18.0.1',
      ],
    ],
  ];

  for (const [label, addresses] of blockedRanges) {
    await t.test(label, async () => {
      for (const address of addresses) {
        const host = address.includes(':') ? '[' + address + ']' : address;
        const literalConfig = transportConfig('retailflow-erp', {
          ...settings,
          url: 'https://' + host,
          allowedOrigins: [],
        });
        await assert.rejects(
          resolveTarget(literalConfig, AbortSignal.timeout(1000), async () => [{ address: publicV4 }]),
          { message: 'Invalid destination' },
          'literal ' + address,
        );
        await assert.rejects(
          resolveTarget(
            transportConfig('retailflow-erp', { ...settings, allowedOrigins: [] }),
            AbortSignal.timeout(1000),
            async () => [{ address: publicV4 }, { address }],
          ),
          { message: 'Invalid destination' },
          'dns ' + address,
        );
        assert.equal(await dispatch('https://' + host, [publicV4]), 'DELIVERY_UNAVAILABLE', address);
        assert.equal(
          await dispatch(settings.url, [publicV4, address]),
          'DELIVERY_UNAVAILABLE',
          'mixed ' + address,
        );
      }
      assert.equal(sent, 0);
    });
  }

  await t.test('preserves public IPs, adjacent outside boundaries, and verbatim DNS lookup', async () => {
    const allowedAddresses = [
      publicV4,
      publicV6,
      '198.17.255.255',
      '198.20.0.0',
      '64:ff9b:0:0:0:1::1',
      '64:ff9b:2::1',
      '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff',
      '2001:db9::1',
    ];
    for (const address of allowedAddresses) {
      let seenOptions = null;
      const resolved = await resolveTarget(
        transportConfig('retailflow-erp', { ...settings, allowedOrigins: [] }),
        AbortSignal.timeout(1000),
        async (_, options) => {
          seenOptions = options;
          return [{ address }];
        },
      );
      assert.equal(resolved, address, 'public/boundary ' + address);
      assert.deepEqual(seenOptions, { all: true, verbatim: true });
    }
  });

  await t.test('allows operator-configured allowedOrigins explicitly', async () => {
    for (const [url, origin, dns] of [
      ['https://198.18.0.1', 'https://198.18.0.1', []],
      ['https://[64:ff9b::127.0.0.1]', 'https://[64:ff9b::7f00:1]', []],
      [settings.url, settings.url, ['64:ff9b:1::127.0.0.1']],
      [settings.url, settings.url, ['2001:db8::1']],
    ]) {
      assert.equal(
        await resolveTarget(
          transportConfig('retailflow-erp', { ...settings, url, allowedOrigins: [origin] }),
          AbortSignal.timeout(1000),
          async () => dns.map((address) => ({ address })),
        ),
        undefined,
        'allowedOrigins ' + origin,
      );
      assert.equal(await dispatch(url, dns, [origin]), undefined, 'dispatch allowed ' + origin);
    }
    assert.equal(sent, 4);
  });
});

test('W1-D01,D03 bad quantity and mismatched key leave sale ledgers untouched', async (t) => {
  const { call, login, db } = await fixture(t);
  const token = await login('thungan');
  await call('shifts/open', 201, token, { openingCash: 100000 });
  const snapshot = () =>
    [
      'orders',
      'order_payments',
      'product_batches',
      'stock_movements',
      'customer_point_transactions',
      'products',
    ].map((name) => db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all());
  const before = snapshot();
  const sale = (qty) => ({
    items: [{ productId: 'SP006', qty }],
    paymentMethod: 'CASH',
    receivedAmount: 100000,
  });
  for (const qty of [-1, 0, 'NaN', 'Infinity', Number.MAX_SAFE_INTEGER + 1])
    await call('pos/checkout', 400, token, sale(qty));
  const conflict = await call(
    'pos/checkout',
    409,
    token,
    { ...sale(1), idempotencyKey: 'one' },
    { 'Idempotency-Key': 'two' },
  );
  assert.equal(conflict.error.code, 'IDEMPOTENCY_KEY_MISMATCH');
  assert.deepEqual(snapshot(), before);
});

test('W1-E01 strict pages and stable offsets, W1-E02 literal search', async (t) => {
  const { call, login } = await fixture(t);
  const token = await login('quanly');
  for (const path of [
    'orders',
    'returns',
    'customers',
    'promotions',
    'vouchers',
    'stock-transfers',
    'grns',
    'purchases',
    'supplier-returns',
    'payables',
    'stock-audits',
    'writeoffs',
    'stock-movements',
    'shifts',
  ]) {
    for (const query of [
      'limit=1.5',
      'limit=0',
      'limit=-1',
      'limit=NaN',
      'limit=Infinity',
      'limit=201',
      'limit=',
      'offset=-1',
      'offset=0.5',
      'offset=Infinity',
      'limit=1&limit=2',
      'page=0',
      'page=1.1',
      'limit=1e1',
      'page=2&offset=1',
      'offset=9007199254740991',
    ])
      await call(path + '?' + query, 400, token);
  }
  const customers = (await call('customers', 200, token)).items;
  assert.ok(customers.length > 1);
  assert.deepEqual((await call('customers?limit=1&offset=1', 200, token)).items, customers.slice(1, 2));
  await call('customers?limit=200', 200, token);
  const { readPage } = require('../src/server/bll/pagination');
  assert.deepEqual(readPage(new URLSearchParams()), { page: 1, limit: 200, offset: 0 });
  for (const char of ['%', '_']) {
    const items = (await call('products?search=' + encodeURIComponent(char), 200, token)).items;
    assert.ok(
      items.every((item) => [item.name, item.sku, item.barcode].some((v) => String(v).includes(char))),
    );
  }
});

test('W1-E03,F01 request caps and backup integrity', async (t) => {
  const { call, login } = await fixture(t);
  const token = await login('admin');
  await call('system/restore', 400, token, {});
  const snap = { schemaVersion: format.version, digest: '0'.repeat(64) };
  assert.throws(() => format.validate(snap), { statusCode: 400, code: 'INVALID_BACKUP_DIGEST' });
  await call('auth/login', 413, null, ' '.repeat(2 * 1024 * 1024 + 1));
  await call('auth/me', 200, token);
});

test('W1-F07..08 locked dependencies and visible tracked text', () => {
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.ok(Object.keys(packages).length > 1);
  for (const [name, pkg] of Object.entries(packages)) {
    if (!name) continue;
    assert.match(pkg.integrity, /^sha512-[a-zA-Z0-9+/]+=*$/);
    assert.equal(new URL(pkg.resolved).origin, 'https://registry.npmjs.org');
    assert.ok(!pkg.hasInstallScript);
  }
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(
      (p) =>
        /\.(?:md|mdc|js|cjs|py|html|css|ya?ml|json|sql|toml)$/i.test(p) &&
        !/(^|\/)(?:vendor|data|preview|graphify-out|node_modules|\.env[^/]*)\/|\.min\./.test(p),
    );
  assert.ok(files.includes('README.md') && files.includes('package-lock.json'));
  if (!files.includes('AGENTS.md') && existsSync('AGENTS.md')) files.push('AGENTS.md');
  for (const file of files)
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      /[\u200b-\u200f\u2060\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u,
      file,
    );
});

test('W1-C05 API and B2B remove unsafe keys and reject deeply nested objects', async (t) => {
  const { Readable } = require('node:stream');
  const { readJsonBody } = require('../src/server/middleware/rbac');
  const raw = Buffer.from('{"keep":{"__proto__":{},"constructor":{},"prototype":{},"id":1}}');
  for (const result of [parseJson(raw), await readJsonBody(Readable.from([raw]))])
    assert.deepEqual(result, { keep: { id: 1 } });
  const { call } = await fixture(t);
  const body = '{"child":'.repeat(80) + '{}' + '}'.repeat(80);
  const result = await call('auth/login', 400, null, body);
  assert.equal(result.error.code, 'INVALID_JSON');
});

test('W1-E04 map PG pool acquisition timeouts on root queries and transactions only', async (t) => {
  const { createAsyncAdapter } = require('../src/server/dal/asyncAdapter');
  const { PgBusyError } = require('../src/server/dal/pgRetry');
  const fail = async () => {
    throw new Error('timeout exceeded when trying to connect');
  };
  const db = createAsyncAdapter({
    engine: 'postgres',
    pool: { connect: fail, query: fail, end: async () => {} },
  });
  t.after(() => db.close());
  await assert.rejects(
    db.transaction(() => assert.fail()),
    PgBusyError,
  );
  await assert.rejects(db.healthCheck(), PgBusyError);
  for (const connectionTimeoutMillis of [0, -5, 1.1, Infinity, 60001])
    assert.throws(() => createAsyncAdapter({ engine: 'postgres', connectionTimeoutMillis }), RangeError);
});

test('W1-F02 oversized restore returns JSON and leaves session usable', async (t) => {
  const { call, login } = await fixture(t);
  const admin = await login('admin');
  await call('system/restore', 413, admin, ' '.repeat(10 * 1024 * 1024 + 1));
  await call('auth/me', 200, admin);
});

test('W1-E01 SQLite warehouse pages use aggregate summaries instead of rereading all documents', async (t) => {
  const { call, login, db } = await fixture(t);
  const token = await login('quanly');
  const seen = [];
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql) => {
    if (
      /SELECT (?:p|a|w)\.\*,/.test(sql) &&
      /FROM (?:purchases p|stock_audits a|batch_writeoffs w)\b/.test(sql)
    )
      seen.push(sql.includes('LIMIT ? OFFSET ?') && !/LIMIT -1/.test(sql));
    return prepare(sql);
  });
  for (const path of ['purchases', 'stock-audits', 'writeoffs']) {
    const result = await call(path + '?limit=1', 200, token);
    assert.ok(result.items.length <= 1);
    assert.ok(result.summary.total >= result.items.length);
  }
  assert.deepEqual(seen, [true, true, true]);
});
