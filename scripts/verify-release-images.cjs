'use strict';

// Build the CD targets once, then boot their actual CMD without any source mounts.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const secret = () => randomBytes(32).toString('hex');
const base = process.env.COMPOSE_PROJECT_NAME ?? 'rf-pg-test-' + randomBytes(8).toString('hex');
assert.match(base, /^rf-pg-test-[a-z0-9-]+$/);
const timeout = Number(process.env.COMMAND_TIMEOUT_SEC ?? 240) * 1000;
assert.ok(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 240000);
const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: '',
  POSTGRES_PASSWORD: secret(),
  ERP_PASSWORD: secret(),
  GATEWAY_PASSWORD: secret(),
  JWT_SECRET: secret(),
  SUPPLIER_OPERATOR_PASSWORD: secret(),
  B2B_WEBHOOK_SECRET: secret(),
  B2B_PARTNER_ID: 'IMAGE-TEST',
  B2B_GATEWAY_URL: 'http://supplier-gateway:4174',
  B2B_ERP_URL: 'http://backend:3000',
  DB_FILENAME: 'retailflow.db',
};
env.DATABASE_URL = 'postgres://retailflow_erp_app:' + env.ERP_PASSWORD + '@postgres/retailflow_erp';
env.GATEWAY_DATABASE_URL =
  'postgres://retailflow_gateway_app:' + env.GATEWAY_PASSWORD + '@postgres/retailflow_gateway';
const project = base + '-images';
const services = ['backend', 'supplier-gateway'];
function docker(args, input) {
  return execFileSync('docker', args, {
    env,
    timeout,
    input,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'],
  }).trim();
}
function compose(engine, args) {
  const pg = engine === 'postgres';
  const override = ['services:'];
  for (const service of services) {
    override.push('  ' + service + ':', '    image: ' + project + '-' + service);
    if (pg) override.push('    command: !reset null', '    volumes: !reset []');
    else if (service === 'backend') override.push('    build:', '      target: standalone');
    else override.push('    ports: !reset []');
    override.push('    environment:', '      DB_CLIENT: ' + engine);
    if (pg && service === 'backend') override.push('      RETAILFLOW_API_ONLY: "0"');
  }
  return docker(
    [
      'compose',
      '-p',
      project,
      '-f',
      pg ? 'docker-compose.pg.yml' : 'docker-compose.yml',
      '-f',
      '-',
      '--profile',
      pg ? 'cutover' : 'b2b',
      ...args,
    ],
    override.join('\n') + '\n',
  );
}
function empty() {
  for (const kind of ['container', 'volume', 'network']) {
    assert.equal(
      docker([
        kind,
        'ls',
        kind === 'container' ? '-aq' : '-q',
        '--filter',
        'label=com.docker.compose.project=' + project,
      ]),
      '',
      kind,
    );
  }
}
async function inside() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  assert.equal(process.getuid(), 1000);
  assert.ok(require('pg').Pool);
  for (const mod of ['prettier', 'yaml']) assert.ok(!fs.existsSync('node_modules/' + mod));
  const base = 'http://127.0.0.1:' + process.env.PORT;
  for (const path of ['/api/health', '/readyz', '/']) {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200, path);
    if (path === '/readyz') {
      const { checks } = await res.json();
      assert.equal(checks.database, true);
      assert.equal(checks.migrations, process.env.DB_CLIENT === 'postgres' ? true : undefined);
    }
  }
  console.log(process.env.DB_CLIENT, 'uid=1000 pg=OK dev=0 /api/health=200 /readyz=200 UI=200');
}
function down(engine) {
  compose(engine, ['down', '-v', '--remove-orphans']);
  empty();
  console.log(engine, 'teardown containers=0 networks=0 volumes=0');
}
function cleanup() {
  for (const service of [...services, 'db']) {
    const image = project + '-' + service;
    if (docker(['image', 'ls', '-q', image])) docker(['image', 'rm', image]);
  }
}
if (process.argv.includes('--cleanup')) {
  compose('postgres', ['down', '-v', '--remove-orphans']);
  down('sqlite');
  cleanup();
} else {
  empty();
  for (const service of [...services, 'db'])
    assert.equal(docker(['image', 'ls', '-q', project + '-' + service]), '');
  try {
    for (const engine of ['sqlite', 'postgres']) {
      try {
        compose(engine, ['config', '-q']);
        if (engine === 'sqlite') compose(engine, ['build', 'db', ...services]);
        compose(engine, [
          'up',
          '--no-build',
          '--pull',
          'missing',
          '-d',
          '--wait',
          '--wait-timeout',
          '100',
          ...services,
        ]);
        if (engine === 'postgres') {
          const pg = compose(engine, ['ps', '-q', 'postgres']);
          assert.deepEqual(JSON.parse(docker(['inspect', '--format', '{{json .HostConfig.PortBindings}}', pg])) ?? {}, {});
          console.log('PostgreSQL publishedPorts=0');
        }
        for (const service of services) {
          const id = compose(engine, ['ps', '-q', service]);
          assert.equal(docker(['inspect', '--format', '{{.State.Health.Status}}', id]), 'healthy');
          assert.deepEqual(
            JSON.parse(docker(['inspect', '--format', '{{json .HostConfig.PortBindings}}', id])) ??
              {},
            {},
          );
          const mounts = JSON.parse(docker(['inspect', '--format', '{{json .Mounts}}', id]));
          assert.ok(mounts.every(m => m.Type !== 'bind'), 'Unexpected bind mount');
          const log = compose(engine, ['logs', '--no-color', service]);
          assert.ok(!log.includes('MODULE_NOT_FOUND'));
          console.log(
            service === 'backend' ? 'standalone' : service,
            'publishedPorts=0 bindMounts=0 MODULE_NOT_FOUND=0',
            compose(engine, ['exec', '-T', service, 'node', '-e', '(' + inside.toString() + ')()']),
          );
          if (service === 'supplier-gateway') {
            docker(['stop', '--signal', 'SIGTERM', '--timeout', '20', id]);
            assert.equal(docker(['inspect', '--format', '{{.State.ExitCode}}', id]), '0');
            console.log(engine, 'supplier-gateway SIGTERM exit=0');
          }
        }
      } finally {
        down(engine);
      }
    }
  } finally {
    cleanup();
  }
}
