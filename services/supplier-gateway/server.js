'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { openStorage } = require('../../src/server/dal/dbAdapter.js');
const { assertRule } = require('../../src/server/bll/errors.js');
const { WEBHOOK_PATH, parseJson, readBody } = require('../../src/server/b2b/protocol.js');
const { installShutdown, readinessProbe } = require('../../src/server/b2b/runtime.js');
const { GatewayStore } = require('./store.js');

const PUBLIC_FILES = new Map([['/', ['index.html', 'text/html; charset=utf-8']],
  ['/portal.js', ['portal.js', 'text/javascript; charset=utf-8']], ['/portal.css', ['portal.css', 'text/css; charset=utf-8']]]);
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};
const HOURS = 8 * 3600000;
const RATE_WINDOW = 60000;
const digest = (password) => createHash('sha256').update(password).digest();

function json(res, status, value) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function createSupplierGateway(options = {}) {
  const password = options.operatorPassword ?? process.env.SUPPLIER_OPERATOR_PASSWORD;
  assertRule(typeof password === 'string' && Buffer.byteLength(password) >= 16,
    'SUPPLIER_OPERATOR_PASSWORD cần tối thiểu 16 byte.', 400);
  const operatorHash = digest(password);
  const dbPath = options.dbPath ?? process.env.SUPPLIER_DB_PATH ?? './data/supplier-gateway.db';
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = options.db ?? openStorage(dbPath);
  const store = new GatewayStore(db, options.b2b ?? {
    partnerId: process.env.B2B_PARTNER_ID, secret: process.env.B2B_WEBHOOK_SECRET, url: process.env.B2B_ERP_URL,
    intervalMs: process.env.B2B_POLL_MS, retryMs: process.env.B2B_RETRY_MS,
  }, options.b2bRuntime);
  const isReady = readinessProbe(db, store.transport);
  const tokens = new Map();
  let rateUntil = 0;
  let attempts = 0;

  async function dispatch(req, res) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && PUBLIC_FILES.has(pathname)) {
      const [file, type] = PUBLIC_FILES.get(pathname);
      const html = await fs.promises.readFile(path.join(__dirname, 'public', file));
      res.writeHead(200, { ...HEADERS, 'Content-Type': type });
      return res.end(html);
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      const healthy = isReady();
      return json(res, healthy ? 200 : 503, { status: healthy ? 'ok' : 'unavailable', service: 'supplier-gateway' });
    }
    if (req.method === 'POST' && pathname === WEBHOOK_PATH) return json(res, 200, await store.transport.receive(req));
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const now = Date.now();
      if (now >= rateUntil) {
        attempts = 0;
        rateUntil = now + RATE_WINDOW;
      }
      assertRule(attempts < 12, 'Quá nhiều lượt đăng nhập. Vui lòng chờ một phút.', 429, 'SUPPLIER_LOGIN_LIMIT');
      const input = parseJson(await readBody(req));
      if (typeof input?.password !== 'string' || !timingSafeEqual(operatorHash, digest(input.password))) {
        attempts++;
        assertRule(false, 'Mật khẩu cổng nhà cung cấp không hợp lệ.', 401, 'SUPPLIER_LOGIN_FAILED');
      }
      for (const [key, expires] of tokens) if (expires <= now) tokens.delete(key);
      assertRule(tokens.size < 100, 'Đã đạt giới hạn số phiên.', 429);
      const token = randomBytes(32).toString('hex');
      tokens.set(token, now + HOURS);
      return json(res, 200, { token });
    }
    if (!pathname.startsWith('/api/')) return json(res, 404, { error: { code: 'NOT_FOUND' } });
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
    assertRule(bearer && (tokens.get(bearer) ?? 0) > Date.now(), 'Vui lòng đăng nhập cổng nhà cung cấp.', 401, 'UNAUTHORIZED');
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      tokens.delete(bearer);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/orders') return json(res, 200, { items: store.list() });
    if (req.method === 'GET' && pathname === '/api/b2b/outbox') return json(res, 200, { items: store.transport.list() });
    const replay = /^\/api\/b2b\/outbox\/([^/]+)\/replay$/.exec(pathname);
    if (req.method === 'POST' && replay) {
      store.transport.replay(replay[1]);
      return json(res, 200, { ok: true });
    }
    const order = /^\/api\/orders\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(?:\/(respond|asns|invoices|claims))?$/.exec(pathname);
    if (order && req.method === 'GET' && !order[3]) return json(res, 200, { item: store.getOrder(order[1], order[2]) });
    if (order?.[3] && req.method === 'POST') {
      const input = parseJson(await readBody(req));
      return json(res, 202, { eventId: store.action(order[1], order[2], order[3], input) });
    }
    return json(res, 404, { error: { code: 'NOT_FOUND', message: 'Không tìm thấy chức năng.' } });
  }

  const server = http.createServer((req, res) => {
    dispatch(req, res).catch((error) => {
      const status = error.statusCode || 500;
      json(res, status, { error: { code: error.code || 'INTERNAL_ERROR',
        message: status < 500 ? error.message : 'Cổng nhà cung cấp tạm thời không khả dụng.' } });
    });
  });
  server.db = db;
  server.b2bTransport = store.transport;
  if (options.b2bRuntime?.autoStart !== false) server.on('listening', () => store.transport.start());
  server.on('close', () => { void store.transport.stop(); });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4174);
  const server = createSupplierGateway();
  installShutdown(server, 'Supplier Gateway');
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`Supplier Gateway listening on ${port}`));
}

module.exports = { createSupplierGateway };
