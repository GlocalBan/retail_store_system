'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, rmdirSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createContext, runInContext } = require('node:vm');
const { parse } = require('yaml');
const { hashPassword } = require('../src/server/bll/security.js');

const root = resolve(__dirname, '..');
const prodSecret = randomBytes(32).toString('hex');
const ownerPassword = randomBytes(20).toString('hex');
const originalSampleJwt = 'change-this-secret-to-at-least-32-random-chars-in-production';
const sampleJwt = /^JWT_SECRET=([^\r\n]*)/m.exec(readFileSync(join(root, '.env.example'), 'utf8'))?.[1];

function productionDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'retailflow-wave1-'));
  const file = join(dir, 'fixture.sqlite');
  t.after(() => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(file + suffix, { force: true });
    rmdirSync(dir);
  });
  return file;
}

function runProduction(args, { file, secret = prodSecret, input } = {}) {
  const env = { PATH: process.env.PATH, NODE_ENV: 'production', DB_PATH: file, JWT_SECRET: secret };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name];
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env, input, timeout: 20000 });
  assert.ifError(result.error);
  return result;
}

function bootstrap(file, username, password) {
  return runProduction(['scripts/bootstrap-admin.cjs', '--db', file, '--username', username,
    '--display-name', 'Fixture Owner'], { file, input: password + '\n' });
}

async function probeProduction() {
  const { once } = require('node:events');
  const { createServer } = require('./server.js');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const { username, password } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  try {
    const config = await fetch(base + '/api/store-config');
    const { storeConfig } = await config.json();
    if (config.status !== 200 || storeConfig?.demoMode !== false) throw new Error('Expected production demoMode=false');
    const health = await fetch(base + '/api/health');
    await health.json();
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    await login.json();
    const counts = server.db.prepare(`SELECT (SELECT count(*) FROM users) AS users,
      (SELECT count(*) FROM users WHERE role_code = 'ADMIN' AND status = 'ACTIVE') AS admins,
      (SELECT count(*) FROM orders) AS orders`).get();
    console.log(JSON.stringify({ ...counts, health: health.status, login: login.status }));
  } finally {
    await new Promise((done) => server.close(done));
    server.db.close();
  }
}

function productionSmoke(file, username, password, secret = prodSecret) {
  return runProduction(['-e', '(' + probeProduction.toString() + ')().catch(error => { console.error(error.message); process.exitCode = 1; })'],
    { file, secret, input: JSON.stringify({ username, password }) });
}

test('RF-01 production startup has no demo users or orders and rejects the demo login', (t) => {
  const file = productionDb(t);
  const result = productionSmoke(file, 'admin', '123456');
  assert.equal(result.status, 0, result.stderr);
  const evidence = JSON.parse(result.stdout);
  assert.deepEqual(evidence, { users: 0, admins: 0, orders: 0, health: 200, login: 401 });
  {
    using db = new DatabaseSync(file, { readOnly: true });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const opening = db.prepare("SELECT count(*) AS total, count(actor_id) AS userActors FROM stock_movements WHERE doc_type = 'KHOI_TAO_TON'").get();
    assert.ok(opening.total > 0);
    assert.equal(opening.userActors, 0);
  }
  console.log('RF-01 fresh production smoke:', evidence);
  const first = bootstrap(file, 'fixture-owner', ownerPassword);
  assert.equal(first.status, 0, first.stderr);
  const after = productionSmoke(file, 'fixture-owner', ownerPassword);
  assert.equal(after.status, 0, after.stderr);
  const bootstrapped = JSON.parse(after.stdout);
  assert.deepEqual(bootstrapped, { users: 1, admins: 1, orders: 0, health: 200, login: 200 });
  using verified = new DatabaseSync(file, { readOnly: true });
  const integrity = verified.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
  const foreignKeys = verified.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(integrity, ['ok']);
  assert.deepEqual(foreignKeys, []);
  console.log('RF-01 same database after bootstrap:', { ...bootstrapped, integrity, foreignKeys });
});

test('RF-01 first-admin CLI rejects weak input and bootstraps exactly once', (t) => {
  const file = productionDb(t);
  for (const password of ['123456', 'password123456', 'a'.repeat(20), 'fixture-owner']) {
    const rejected = bootstrap(file, 'fixture-owner', password);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /12–100/);
    assert.ok(!existsSync(file));
  }
  const first = bootstrap(file, 'fixture-owner', ownerPassword);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Đã tạo quản trị viên/);
  const repeat = bootstrap(file, 'ignored-owner', randomBytes(20).toString('hex'));
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /Bỏ qua bootstrap/);
  const smoke = productionSmoke(file, 'fixture-owner', ownerPassword);
  assert.equal(smoke.status, 0, smoke.stderr);
  const evidence = JSON.parse(smoke.stdout);
  assert.deepEqual(evidence, { users: 1, admins: 1, orders: 0, health: 200, login: 200 });
  assert.ok(![first, repeat, smoke].some(({ stdout, stderr }) => (stdout + stderr).includes(ownerPassword)));
  using db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT is_hq FROM users WHERE username = ?').get('fixture-owner').is_hq, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action = 'ADMIN_BOOTSTRAP'").get().n, 1);
  console.log('RF-01 bootstrapped production smoke:', evidence);
});

test('RF-01 legacy users migrate additively, stay valid and cannot be replaced by bootstrap', (t) => {
  const file = productionDb(t);
  const historicalPassword = randomBytes(18).toString('hex');
  {
    using db = new DatabaseSync(file);
    db.exec(`CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      role_code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE',
      must_change_password INTEGER NOT NULL DEFAULT 0, last_login_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`);
    db.prepare(`INSERT INTO users (id, username, password_hash, full_name, role_code, created_at, updated_at)
      VALUES ('NV001', 'legacy-manager', ?, 'Legacy fixture manager', 'MANAGER', datetime('now'), datetime('now'))`)
      .run(hashPassword(historicalPassword));
  }
  const collision = bootstrap(file, 'LEGACY-MANAGER', ownerPassword);
  assert.equal(collision.status, 1);
  assert.match(collision.stderr, /Tên đăng nhập đã tồn tại/);
  const created = bootstrap(file, 'upgrade-owner', ownerPassword);
  assert.equal(created.status, 0, created.stderr);
  const legacyLogin = productionSmoke(file, 'legacy-manager', historicalPassword);
  assert.equal(legacyLogin.status, 0, legacyLogin.stderr);
  assert.deepEqual(JSON.parse(legacyLogin.stdout), { users: 2, admins: 1, orders: 0, health: 200, login: 200 });
  using db = new DatabaseSync(file, { readOnly: true });
  const columns = db.prepare('PRAGMA table_info(users)').all().map(({ name }) => name);
  for (const name of ['must_change_password', 'token_version', 'branch_id', 'is_hq']) assert.ok(columns.includes(name));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('RF-02 live production startup fails fast on the sample secret without creating a DB', (t) => {
  assert.ok(sampleJwt && sampleJwt.length >= 32, 'Exercise the denylist independently of length');
  const file = productionDb(t);
  const rejected = productionSmoke(file, 'admin', '123456', sampleJwt);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /JWT_SECRET.*production/);
  assert.ok(!rejected.stderr.includes(sampleJwt));
  assert.ok(!existsSync(file));
  console.log('RF-02 sample JWT startup rejected before opening SQLite');
});

test('RF-02 production rejects missing, short, repeated and template secrets and accepts a generated secret', () => {
  const entry = ['-e', "require('./src/server/bll/security.js')"];
  for (const secret of ['', ' '.repeat(32), 's'.repeat(31), 'a'.repeat(32), originalSampleJwt,
    ...['change-me', 'replace-with', 'your-secret', 'example', 'placeholder', 'default', 'secret-key']
      .map((token) => token + '-' + 'fixture-eligible-by-length')]) {
    const rejected = runProduction(entry, { secret });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /JWT_SECRET.*production/);
  }
  const accepted = runProduction(entry);
  assert.equal(accepted.status, 0, accepted.stderr);
});

test('RF-01 login renders sample credentials only after explicit demo opt-in', () => {
  const rootElement = { innerHTML: '' };
  const settings = {};
  const context = createContext({
    store: { data: { settings } },
    document: { body: { classList: { remove() {} } } },
    $: (selector) => selector === '#root' ? rootElement : null,
    logo: () => '', icon: () => '', e: String,
    field: (label, name, value) => '<input name="' + name + '" value="' + value + '">',
  });
  for (const file of ['src/core/api.js', 'src/features/auth.js']) {
    runInContext(readFileSync(join(root, file), 'utf8'), context, { filename: file });
  }
  const render = () => { context.loginScreen(); return rootElement.innerHTML; };
  assert.doesNotMatch(render(), /data-action="fill-login"|123456/);
  for (const flag of [false, null, 'false', 'true', 1, undefined, true]) {
    context.syncStoreSettingsFromServer({ demoMode: flag });
    const html = render();
    assert.equal(html.includes('data-action="fill-login"'), flag === true);
    assert.equal(html.includes('123456'), flag === true);
  }
  context.syncStoreSettingsFromServer({});
  assert.doesNotMatch(render(), /data-action="fill-login"|123456/);
});

test('RF-03 sync workflow limits privileges and publishes only a pinned source SHA via PR', () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/sync.yml'), 'utf8'));
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.upstream_sha.required, true);
  assert.equal(workflow.on.workflow_dispatch.inputs.upstream_sha.type, 'string');
  assert.deepEqual(Object.keys(workflow.jobs), ['sync']);
  const job = workflow.jobs.sync;
  assert.match(job.if, /github\.repository .*GlocalBan\/retail_store_system/);
  assert.match(job.if, /github\.ref .*refs\/heads\/main/);
  assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'write' });
  const [validate, checkout, propose] = job.steps;
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['upstream_sha']);
  for (const step of [validate, propose]) {
    assert.equal(step.env.UPSTREAM_SHA, '${{ inputs.upstream_sha }}');
    assert.doesNotMatch(step.run, /\$\{\{[^}]*\b(?:inputs|github\.event\.inputs)\b/);
  }
  assert.match(validate.run, /\[\[ ! "\$UPSTREAM_SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]; then[\s\S]*?exit 1/);
  assert.match(propose.run, /^source_sha="\$UPSTREAM_SHA"$/m);
  assert.match(validate.run, /branches\/main.*--jq \.protected/);
  assert.equal(checkout.with.ref, 'refs/heads/main');
  assert.match(propose.run, /git fetch --no-tags https:\/\/github\.com\/GlocalBan\/cuahangbanle\.git "\$source_sha"/);
  assert.match(propose.run, /FETCH_HEAD\^\{commit\}/);
  assert.match(propose.run, /sync_branch="sync\/upstream-\$source_sha"/);
  assert.match(propose.run, /gh pr list --base main --head "\$sync_branch" --state open/);
  assert.match(propose.run, /gh pr create --base main --head "\$sync_branch"/);
  assert.deepEqual(propose.run.match(/^\s*git push.*$/gm)?.map((line) => line.trim()),
    ['git push origin "HEAD:refs/heads/$sync_branch"']);
  assert.doesNotMatch(propose.run, /(?:-X\s*theirs|--strategy-option[= ]theirs|git merge --abort|gh pr merge)/);
});
