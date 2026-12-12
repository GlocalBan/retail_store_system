'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('./src/server/dal/database.js');
const { createApiRouter } = require('./src/server/routes/api.js');
const { installShutdown } = require('./src/server/b2b/runtime.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'",
};

const ALLOWED_ROOT_FILES = new Set(['index.html', 'app.js', 'sw.js', 'styles.css', 'favicon.ico']);
const ALLOWED_STATIC_DIRS = ['assets', 'public', 'src'];

function isAllowedStaticRelativePath(relativeTarget) {
  if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) return false;
  if (ALLOWED_ROOT_FILES.has(relativeTarget)) return true;
  if (relativeTarget === 'src' + path.sep + 'server' || relativeTarget.startsWith('src' + path.sep + 'server' + path.sep)) {
    return false;
  }
  return ALLOWED_STATIC_DIRS.some((dir) => relativeTarget.startsWith(dir + path.sep));
}

function createServer(options = {}) {
  const postgres = options.db?.engine === 'postgres' || (!options.db && process.env.DB_CLIENT === 'postgres');
  const db = options.db || (postgres ? require('./src/server/dal/asyncAdapter').createAsyncAdapter() : openDatabase(options.dbPath));
  const handleApi = postgres ? require('./src/server/routes/catalogReadApi').createCatalogReadRouter(db, options) : createApiRouter(db, options);
  const apiOnly = options.apiOnly ?? (process.env.RETAILFLOW_API_ONLY === '1');

  const server = http.createServer();
  server.db = db;
  server.b2bTransport = handleApi.b2bTransport;
  const { attachHttpRuntime } = require('./src/server/b2b/httpRuntime');
  attachHttpRuntime(server, 'erp', (req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url, 'http://localhost');
      urlObj.pathname = decodeURIComponent(urlObj.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Bad request');
      return;
    }

    if (urlObj.pathname.startsWith('/api/')) {
      return handleApi(req, res, urlObj);
    }

    const pathname = urlObj.pathname;
    const target = path.resolve(__dirname, '.' + (pathname === '/' ? '/index.html' : pathname));
    // Strict allowlist: never expose server.js, package.json, metadata.json, src/server, data, tests, scripts, or dotfiles
    const relativeTarget = path.relative(__dirname, target);
    if (
      apiOnly ||
      !target.startsWith(__dirname + path.sep) ||
      !isAllowedStaticRelativePath(relativeTarget) ||
      !MIME_TYPES[path.extname(target)]
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Not found');
      return;
    }

    fs.stat(target, (statErr, stat) => {
      if (statErr || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        res.end('Not found');
        return;
      }
      const isIndex = relativeTarget === 'index.html';
      const isAsset = relativeTarget.startsWith('assets' + path.sep);
      const cacheControl = isIndex ? 'no-store' : isAsset ? 'public, max-age=86400' : 'no-cache';
      const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;

      if (!isIndex && req.headers['if-none-match'] === etag) {
        res.writeHead(304, {
          'Cache-Control': cacheControl,
          ETag: etag,
          ...SECURITY_HEADERS,
        });
        res.end();
        return;
      }

      fs.readFile(target, (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
          res.end('Not found');
          return;
        }
        const headers = {
          'Content-Type': MIME_TYPES[path.extname(target)],
          'Cache-Control': cacheControl,
          ...SECURITY_HEADERS,
        };
        if (!isIndex) headers.ETag = etag;
        res.writeHead(200, headers);
        res.end(data);
      });
    });
  }, { ...options, ready: handleApi.ready, gatewayHealthUrl: options.gatewayHealthUrl ?? process.env.GATEWAY_HEALTH_URL });

  if (options.b2bRuntime?.autoStart !== false) server.on('listening', async () => {
    try {
      if (postgres && server.b2bTransport.config) await handleApi.ready();
      if (server.listening && !server.isDraining()) server.b2bTransport.start();
    } catch (err) {
      console.error('B2B startup failed:', err.code || err.name);
      server.close();
      process.exitCode = 1;
    }
  });
  server.on('close', () => {
    if (server.isDraining()) return;
    void server.b2bTransport.stop().then(() => {
      if (postgres && !options.db) return db.close();
    }).catch(err => console.error('Shutdown failed:', err.code || err.name));
  });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  installShutdown(server, 'RetailFlow ERP');
  server.listen(port, host, () =>
    console.log(`RetailFlow 3-Tier Server running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`),
  );
  server.on('error', (err) => {
    console.error(
      err.code === 'EADDRINUSE'
        ? `Cong ${port} dang duoc su dung. Hay dong server cu hoac doi PORT.`
        : err.message,
    );
    process.exit(1);
  });
}

module.exports = { createServer };
