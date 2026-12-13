'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { resolve } = require('node:path');

const project = process.env.COMPOSE_PROJECT_NAME ?? 'rf-pg-test-' + randomBytes(8).toString('hex');
assert.match(project, /^rf-pg-test-[a-z0-9-]+$/);
const seconds = Number(process.env.COMMAND_TIMEOUT_SEC ?? 180);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 240);
const secret = () => randomBytes(32).toString('hex');
const env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', COMPOSE_PROJECT_NAME: project,
  POSTGRES_PASSWORD: secret(), ERP_PASSWORD: secret(), GATEWAY_PASSWORD: secret(), JWT_SECRET: secret() };
const cwd = resolve(__dirname, '..');
function docker(args, capture = false) {
  return execFileSync('docker', args, { cwd, env, timeout: seconds * 1000, encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'] })?.trim();
}
const compose = (args, capture) => docker(['compose', '-f', 'docker-compose.pg.yml', '-f', 'docker-compose.pg.browser.yml', ...args], capture);
function assertEmptyProject() {
  const filter = 'label=com.docker.compose.project=' + project;
  for (const resource of ['container', 'network', 'volume']) {
    const args = resource === 'container' ? ['ls', '-aq'] : ['ls', '-q'];
    assert.equal(docker([resource, ...args, '--filter', filter], true), '', resource + ' resources found for ' + project);
  }
}
const profiles = ['--profile', 'verification', '--profile', 'migration', '--profile', 'cutover'];
Object.assign(env, {
  DATABASE_URL: 'postgres://retailflow_erp_app:' + env.ERP_PASSWORD + '@postgres/retailflow_erp',
  GATEWAY_DATABASE_URL: 'postgres://retailflow_gateway_app:' + env.GATEWAY_PASSWORD + '@postgres/retailflow_gateway',
  B2B_PARTNER_ID: 'S5', B2B_WEBHOOK_SECRET: secret(), SUPPLIER_OPERATOR_PASSWORD: secret(),
});
compose([...profiles, 'config', '--quiet']);

// Run in the disposable service containers, never export tokens or backup data.
async function smoke() {
  const assert = require('node:assert/strict');
  assert.equal(process.env.DB_CLIENT, 'postgres');
  const url = 'http://127.0.0.1:' + process.env.PORT;
  const request = async (path, init) => {
    const res = await fetch(url + path, { ...init, signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 200, path);
    console.log('S5-P6', path, res.status);
    return res.json();
  };
  const auth = token => ({ headers: { Authorization: 'Bearer ' + token } });
  if (process.env.GATEWAY_DATABASE_URL) {
    const { token } = await request('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.SUPPLIER_OPERATOR_PASSWORD }),
    });
    assert.ok((await request('/api/orders', auth(token))).items.length > 0);
  } else {
    const login = async username => auth((await request('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: '123456' }),
    })).token);
    await request('/api/shifts/current', await login('quanly'));
    const snapshot = await request('/api/system/backup', await login('admin'));
    assert.equal(Object.keys(snapshot.data).length, 64);
    assert.equal(snapshot.digest, require('./src/server/bll/pgBackupFormat').digest(snapshot));
  }
}

function verifyCutover() {
  const services = ['backend', 'supplier-gateway'];
  compose(['--profile', 'cutover', 'up', '-d', '--wait', '--wait-timeout', '90', ...services]);
  for (const service of services) {
    const id = compose(['--profile', 'cutover', 'ps', '-q', service], true);
    const inspect = field => docker(['inspect', '--format', field, id], true);
    assert.equal(inspect('{{.State.Health.Status}}'), 'healthy');
    assert.equal(inspect('{{.Config.User}}'), 'node');
    assert.equal(inspect('{{.HostConfig.ReadonlyRootfs}}'), 'true');
    assert.deepEqual(JSON.parse(inspect('{{json .HostConfig.CapDrop}}')), ['ALL']);
    assert.ok(JSON.parse(inspect('{{json .HostConfig.SecurityOpt}}')).includes('no-new-privileges:true'));
    assert.deepEqual(JSON.parse(inspect('{{json .HostConfig.PortBindings}}')) ?? {}, {});
    compose(['--profile', 'cutover', 'exec', '-T', service, 'node', '-e', '(' + smoke.toString() + ')()']);
    console.log(service, 'healthy, user=node ReadonlyRootfs=true CapDrop=[ALL] no-new-privileges:true publishedPorts=0');
  }
}
function verifyCluster(migration) {
  let ownsImage = false;
  assertEmptyProject();
  console.log('Fresh project', project, '0 volumes, networks and containers');
  try {
    compose(['up', '-d', '--wait', '--wait-timeout', '100', 'postgres']);
    const id = compose(['ps', '-q', 'postgres'], true);
    const inspect = field => docker(['inspect', '--format', field, id], true);
    const uid = compose(['exec', '-T', 'postgres', 'id', '-u'], true);
    assert.equal(uid, '70');
    assert.equal(inspect('{{.HostConfig.ReadonlyRootfs}}'), 'true');
    assert.deepEqual(JSON.parse(inspect('{{json .HostConfig.CapDrop}}')), ['ALL']);
    assert.ok(JSON.parse(inspect('{{json .HostConfig.SecurityOpt}}')).includes('no-new-privileges:true'));
    assert.equal(inspect('{{.State.Health.Status}}'), 'healthy');
    const internal = docker(['network', 'inspect', '--format', '{{.Internal}}', project + '_pg-private'], true);
    assert.equal(internal, 'true');
    assert.deepEqual(JSON.parse(inspect('{{json .HostConfig.PortBindings}}')) ?? {}, {});
    console.log('PostgreSQL healthy, UID=70 ReadonlyRootfs=true CapDrop=[ALL] no-new-privileges:true internal=true publishedPorts=0');
    const probe = ['--profile', 'verification', 'run', '--rm', '--no-deps', '-T', 'probe'];
    if (migration) {
      compose([...probe, 'node', '--test', 'tests/pg-sprint5-migrator-runtime.test.js']);
      compose([...probe, 'node', '--test', 'tests/pg-sprint5-soak-cutover-runtime.test.js']);
      compose([...probe, 'node', '--test', 'tests/pg-hardening-runtime.test.js']);
      verifyCutover();
      assert.equal(docker(['image', 'ls', '-q', project + '-browser'], true), '', 'Browser image tag already in use');
      ownsImage = true;
      compose([...profiles, 'build', 'browser']);
      compose([...profiles, 'run', '--rm', '--no-deps', '-T', 'browser']);
      return;
    }
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-migration-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint2-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-pos-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-ops-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-wave1-defensive-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint4-b2b-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint4-backup-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-wave2a-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-wave2b-runtime.test.js']);
    // Sprint 1 creates its own non-ERP entries table. Keep the catalog pristine for backup.
    compose(probe);
    console.log('Node probe exited 0');
  } finally {
    compose([...profiles, 'down', '-v', '--remove-orphans']);
    if (ownsImage && docker(['image', 'ls', '-q', project + '-browser'], true))
      docker(['image', 'rm', project + '-browser']);
    assertEmptyProject();
    console.log('Teardown verified: 0 volumes, networks and containers');
  }
}

// A fresh volume proves that the CLI can bootstrap both databases itself.
verifyCluster(false);
verifyCluster(true);
