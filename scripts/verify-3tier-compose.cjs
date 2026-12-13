'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { get } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { client, erpLogin, waitFor } = require('../tests/b2b-lifecycle.cjs');

const project = process.env.COMPOSE_PROJECT_NAME === 'rf-omega-verify'
  ? 'rf-omega-verify' : 'retailflow-3tier-verify-' + randomBytes(5).toString('hex');
const timeoutSeconds = Number(process.env.COMMAND_TIMEOUT_SEC ?? 240);
assert.ok(Number.isSafeInteger(timeoutSeconds) && timeoutSeconds > 0 && timeoutSeconds <= 240,
  'COMMAND_TIMEOUT_SEC must be an integer from 1 to 240.');
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'retailflow-3tier-'));
const envFile = join(temp, 'isolated.env');
writeFileSync(envFile, '# Use disposable local Compose configuration.\n');
const fixtureCompose = join(temp, 'fixture.compose.yml');
writeFileSync(fixtureCompose, 'services:\n  backend:\n    environment:\n      NODE_ENV: test\n');
const port = process.env.RETAILFLOW_VERIFY_PORT || '8080';
const url = 'http://127.0.0.1:' + port;
const env = { ...process.env, COMPOSE_PROFILES: '', FRONTEND_PORT: port, DB_FILENAME: 'retailflow.db',
  JWT_SECRET: randomBytes(32).toString('hex'), B2B_PARTNER_ID: '', B2B_WEBHOOK_SECRET: '', B2B_GATEWAY_URL: '',
  BACKUP_INTERVAL_SECONDS: '2', BACKUP_RETENTION_DAYS: '1' };

function docker(args, stream = false) {
  return execFileSync('docker', args, { env, encoding: 'utf8', stdio: stream ? 'inherit' : 'pipe', timeout: timeoutSeconds * 1000 });
}

function compose(args, stream = false) {
  return docker(['compose', '-f', join(__dirname, '..', 'docker-compose.yml'), '-f', fixtureCompose,
    '--env-file', envFile, '-p', project, ...args], stream);
}

function sqlite(file, query) {
  return compose(['exec', '-T', '--user', '1000:1000', 'db', 'sqlite3', '-readonly', '-batch', '-cmd', '.timeout 3500', file, query]).trim();
}

async function probe(path, expected, options) {
  const response = await fetch(url + path, { signal: AbortSignal.timeout(5000), ...options });
  assert.equal(response.status, expected, path);
  return response;
}

async function verifyHealthAfterRestart() {
  // Open a fresh socket after stopping the old Nginx process.
  const status = await new Promise((resolve, reject) => {
    const request = get(url + '/api/health', { agent: false, timeout: 5000 }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.once('timeout', () => request.destroy(new Error('API health probe timed out after restart')));
  });
  assert.equal(status, 200, 'API health through a fresh Nginx connection after restart');
}

function verifyBrowser() {
  const browser = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH, process.env.EDGE_PATH,
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap(root => [join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]),
    '/usr/bin/chromium', '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((candidate) => candidate && existsSync(candidate));
  assert.ok(browser, 'Set CHROME_PATH, CHROMIUM_PATH or EDGE_PATH to verify the live UI.');
  const html = execFileSync(browser, ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-extensions', '--no-first-run',
    '--disable-dev-shm-usage', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--dump-dom',
    '--virtual-time-budget=5000', '--user-data-dir=' + join(temp, 'browser'), url],
  { encoding: 'utf8', timeout: Math.min(30000, timeoutSeconds * 1000), maxBuffer: 3 * 1024 * 1024 });
  assert.match(html, /id="login-form"/);
  console.log('PASS Chromium rendered the login form through Nginx');
}

async function verifyProxyControls() {
  for (const path of ['/src/server', '/src/server/', '/data', '/data/', '/.env', '/.env.example']) {
    const response = await probe(path, 404);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    console.log('PASS proxy denies', path, response.status);
  }
  const redirect = await probe('/api', 308, { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/api/');
  assert.equal((await probe('/assets//images/products/milk_vinamilk.jpg', 200)).headers.get('content-type'), 'image/jpeg');
  const origin = 'https://retailflow-test.invalid';
  const health = await probe('/api/health', 200, { headers: { Origin: origin } });
  assert.equal(health.headers.get('access-control-allow-origin'), null);
  assert.equal(health.headers.get('access-control-allow-credentials'), null);
  assert.match(health.headers.get('content-security-policy') || '', /object-src 'none'/);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const anon = await probe('/api/system/backup', 401);
  assert.equal(anon.headers.get('x-content-type-options'), 'nosniff');
  console.log('PASS proxy /api=308, repeated-slash public asset=200, cross-origin health=200 without CORS grant, anonymous backup=401');
}

function verifyRuntimeControls() {
  const expectedNetworks = {
    frontend: ['retailflow-web'],
    backend: ['retailflow-net', 'retailflow-web'],
    db: ['retailflow-net'],
  };
  for (const [service, networks] of Object.entries(expectedNetworks)) {
    const container = compose(['ps', '-q', service]).trim();
    const inspect = (field) => JSON.parse(docker(['inspect', '--format', '{{json .' + field + '}}', container]));
    const { ReadonlyRootfs, Privileged, CapAdd, CapDrop, SecurityOpt, Tmpfs } = inspect('HostConfig');
    assert.equal(Privileged, false);
    assert.ok(SecurityOpt.includes('no-new-privileges:true'));
    assert.equal(ReadonlyRootfs, true);
    assert.deepEqual(CapDrop, ['ALL']);
    assert.deepEqual((CapAdd ?? []).map((cap) => cap.replace(/^CAP_/, '')).sort(),
      service === 'db' ? ['CHOWN', 'SETGID', 'SETUID'] : []);
    if (service === 'frontend') {
      assert.deepEqual(Object.keys(Tmpfs).sort(), ['/tmp', '/var/cache/nginx']);
      for (const options of Object.values(Tmpfs)) {
        for (const flag of ['noexec', 'nosuid', 'nodev']) assert.ok(options.split(',').includes(flag));
      }
    }
    assert.deepEqual(Object.keys(inspect('NetworkSettings.Networks')).sort(), networks.map((name) => project + '_' + name));
    const published = Object.values(inspect('NetworkSettings.Ports') ?? {}).flat().filter(Boolean);
    assert.deepEqual(published, service === 'frontend' ? [{ HostIp: '127.0.0.1', HostPort: port }] : []);
    const processes = docker(['top', container, '-eo', 'pid,uid,args']);
    if (service === 'backend') assert.match(processes, /\b1000\s+node server\.js/);
    if (service === 'db') assert.match(processes, /\b1000\s+.*retailflow-db/);
    if (service === 'frontend') {
      assert.match(processes, /\b101\s+nginx: master process/);
      assert.match(processes, /\b101\s+nginx: worker process/);
    }
    console.log(`PASS ${service} healthy, no-new-privileges, readOnly=${ReadonlyRootfs}, capDrop=${CapDrop?.join(',') || 'Docker defaults'}`);
    console.log(processes.trim());

    const image = inspect('Image');
    const bakedEnv = JSON.parse(docker(['image', 'inspect', '--format', '{{json .Config.Env}}', image]));
    assert.ok(!(bakedEnv ?? []).some((value) => /^(JWT_SECRET|SUPPLIER_OPERATOR_PASSWORD|B2B_WEBHOOK_SECRET)=.+/.test(value)));
    const privateFiles = docker(['run', '--rm', '--network', 'none', '--read-only', '--user', '0', '--entrypoint', 'sh', image, '-ec',
      "find / -xdev -type f \\( -name '.env*' -o -name '*.sqlite*' -o -name '*.db' -o -name '*.db-wal' -o -name '*.db-shm' \\) -print"])
      .trim();
    assert.equal(privateFiles, '', `${service} base filesystem must exclude environment and database files`);
    console.log('PASS', service, 'image filesystem and configured credential variables contain no local env or DB files or baked secrets');
  }
  assert.equal(docker(['network', 'inspect', '--format', '{{.Internal}}', project + '_retailflow-net']).trim(), 'true');
  console.log('PASS network membership, loopback-only published frontend, and internal SQLite network');
}

async function main() {
  let started = false;
  try {
    const filter = ['--filter', 'label=com.docker.compose.project=' + project];
    for (const list of [['ps', '-aq'], ['network', 'ls', '-q'], ['volume', 'ls', '-q']]) {
      assert.equal(docker([...list, ...filter]).trim(), '', 'The verification project must start with no existing resources.');
    }
    compose(['config', '--quiet']);
    assert.deepEqual(compose(['config', '--services']).trim().split(/\r?\n/).sort(), ['backend', 'db', 'frontend']);
    console.log('PASS docker compose config lists exactly frontend, backend and db');
    compose(['build'], true);
    started = true;
    compose(['up', '-d', '--wait', '--wait-timeout', '100'], true);
    compose(['ps'], true);
    for (const service of ['frontend', 'backend', 'db']) {
      const container = compose(['ps', '-q', service]).trim();
      assert.equal(docker(['inspect', '--format', '{{.State.Health.Status}}', container]).trim(), 'healthy');
    }
    const shell = await probe('/', 200);
    assert.match(await shell.text(), /<title>RetailFlow/);
    assert.match(shell.headers.get('cache-control') || '', /no-store/);
    assert.equal((await (await probe('/api/health', 200)).json()).status, 'ok');
    assert.equal((await probe('/src/core/api.js', 200, { headers: { 'Accept-Encoding': 'gzip' } })).headers.get('content-encoding'), 'gzip');
    assert.match((await probe('/assets/images/products/milk_vinamilk.jpg', 200)).headers.get('cache-control') || '', /max-age=86400/);
    await probe('/sw.js', 200);
    for (const path of ['/src/server/dal/database.js', '/data/', '/data/cuahangbanle.sqlite', '/data/retailflow.db',
      '/.env', '/.git/config', '/tests/browser.cjs', '/server.js']) {
      console.log('PASS proxy blocks', path, (await probe(path, 404)).status);
    }
    const backendUser = compose(['exec', '-T', 'backend', 'id']).trim();
    assert.match(backendUser, /^uid=1000\(node\)/);
    compose(['exec', '-T', 'backend', 'node', '-e',
      "fetch('http://127.0.0.1:3000/').then(r => {if (r.status !== 404) process.exitCode = 1})"]);
    compose(['exec', '-T', 'frontend', 'sh', '-ec', 'cd /usr/share/nginx/html; test ! -e src/server; test ! -e data; test ! -e tests; test ! -e scripts; test ! -e node_modules; test -z "$(find . -name \'.env*\' -o -name \'*.sqlite*\' -o -name \'*.db\')"']);
    console.log('PASS / and /api/health returned 200, sensitive paths returned 404, assets and service worker are available');
    console.log('PASS backend is API-only and non-root:', backendUser);
    if (process.argv.includes('--browser')) verifyBrowser();
    if (process.argv.includes('--security')) {
      await verifyProxyControls();
      verifyRuntimeControls();
    }

    const erp = client(url);
    const [admin, manager, cashier] = await Promise.all(['admin', 'quanly', 'thungan'].map((name) => erpLogin(erp, name)));
    const images = (await erp('/api/product-images', { token: manager })).items;
    assert.ok(images.some((item) => item.path.endsWith('milk_vinamilk.jpg')));
    const checkout = async () => fetch(url + '/api/pos/checkout', { method: 'POST',
      headers: { Authorization: 'Bearer ' + cashier, 'Content-Type': 'application/json', 'Idempotency-Key': project },
      body: JSON.stringify({ paymentMethod: 'VIETQR', paymentRef: project, items: [{ productId: 'SP001', qty: 1 }] }),
    });
    const first = await checkout();
    assert.equal(first.status, 201, JSON.stringify(first.status === 201 ? '' : await first.json()));
    const sale = (await first.json()).item;
    const replay = await checkout();
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).item.id, sale.id);
    console.log('PASS authenticated catalog and same Idempotency-Key checkout through Nginx');

    const createBranch = (code) => erp('/api/branches', { method: 'POST', token: admin, status: 201, body: { code, name: 'Probe ' + code } });
    await createBranch('CN42');
    const backupBase = '/var/lib/retailflow/backups/';
    const snapshot = await waitFor('scheduled SQLite backup with fixture data', () => {
      const files = compose(['exec', '-T', 'db', 'sh', '-c', 'ls -1 /var/lib/retailflow/backups']).trim().split(/\r?\n/);
      return files.filter((file) => /^retailflow-.*\.sqlite$/.test(file)).reverse().find((file) =>
        sqlite(backupBase + file, "SELECT count(*) FROM branches WHERE id = 'CN42';") === '1');
    });
    assert.equal(sqlite(backupBase + snapshot, 'PRAGMA integrity_check;'), 'ok');
    assert.match(compose(['exec', '-T', 'db', 'retailflow-db', 'backup']), /Backup verified: retailflow-/);
    console.log('PASS scheduled and manual backups, integrity_check=ok');

    compose(['restart'], true);
    compose(['up', '-d', '--wait', '--wait-timeout', '100'], true);
    const liveDb = '/var/lib/retailflow/db/retailflow.db';
    const branchCount = (code) => sqlite(liveDb, `SELECT count(*) FROM branches WHERE id = '${code}';`);
    assert.equal(branchCount('CN42'), '1');
    assert.equal(sqlite(backupBase + snapshot, 'PRAGMA integrity_check;'), 'ok');
    await verifyHealthAfterRestart();
    console.log('PASS restart preserved SQLite data and backup volume');

    await createBranch('CN43');
    assert.equal(branchCount('CN43'), '1');
    compose(['stop', 'frontend', 'backend', 'db'], true);
    const restore = compose(['run', '--rm', '--no-deps', 'db', 'restore', snapshot]);
    assert.match(restore, /Restore verified/);
    compose(['up', '-d', '--wait', '--wait-timeout', '100'], true);
    assert.equal(branchCount('CN42'), '1');
    assert.equal(branchCount('CN43'), '0');
    assert.equal(sqlite(liveDb, 'PRAGMA integrity_check;'), 'ok');
    await verifyHealthAfterRestart();
    console.log('PASS stopped-service SQLite restore recovered the selected snapshot');

    if (process.argv.includes('--security')) {
      compose(['stop', 'backend'], true);
      for (const path of ['/api/health', '/healthz']) {
        const unavailable = await fetch(url + path, {
          headers: { Connection: 'close' },
          signal: AbortSignal.timeout(10000),
        });
        const errorCodes = { 502: 'UPSTREAM_UNAVAILABLE', 504: 'UPSTREAM_TIMEOUT' };
        assert.ok(errorCodes[unavailable.status], path + ' must return a proxy gateway error');
        assert.match(unavailable.headers.get('content-type') || '', /^application\/json/);
        assert.equal(unavailable.headers.get('cache-control'), 'no-store');
        assert.equal(unavailable.headers.get('x-content-type-options'), 'nosniff');
        assert.match(unavailable.headers.get('content-security-policy') || '', /object-src 'none'/);
        assert.equal((await unavailable.json()).error.code, errorCodes[unavailable.status]);
        console.log('PASS proxy upstream outage', path, unavailable.status, 'with security headers and no-store');
      }
    }
  } catch (error) {
    if (started) {
      try {
        compose(['logs', '--no-color', '--tail', '12', 'frontend', 'backend', 'db'], true);
      } catch { /* Keep the verification error when logs are unavailable. */ }
    }
    throw error;
  } finally {
    try {
      if (started) {
        compose(['down', '--volumes'], true);
        console.log('PASS compose down cleaned the disposable test stack');
      }
    } finally {
      assert.equal(dirname(temp), realpathSync(tmpdir()));
      assert.ok(basename(temp).startsWith('retailflow-3tier-'));
      rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  if (error.stderr?.length) console.error(String(error.stderr));
  process.exitCode = 1;
});
