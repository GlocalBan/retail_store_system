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
const compose = (args, capture) => docker(['compose', '-f', 'docker-compose.pg.yml', ...args], capture);
function assertEmptyProject() {
  const filter = 'label=com.docker.compose.project=' + project;
  for (const resource of ['container', 'network', 'volume']) {
    const args = resource === 'container' ? ['ls', '-aq'] : ['ls', '-q'];
    assert.equal(docker([resource, ...args, '--filter', filter], true), '', resource + ' resources found for ' + project);
  }
}
compose(['config', '--quiet']);
function verifyCluster(migration) {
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
      return;
    }
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-migration-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint2-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-pos-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint3-ops-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint4-b2b-runtime.test.js']);
    compose([...probe, 'node', '--test', 'tests/pg-sprint4-backup-runtime.test.js']);
    // Sprint 1 creates its own non-ERP entries table. Keep the catalog pristine for backup.
    compose(probe);
    console.log('Node probe exited 0');
  } finally {
    compose(['--profile', 'verification', 'down', '-v', '--remove-orphans']);
    assertEmptyProject();
    console.log('Teardown verified: 0 volumes, networks and containers');
  }
}

// A fresh volume proves that the CLI can bootstrap both databases itself.
verifyCluster(false);
verifyCluster(true);
