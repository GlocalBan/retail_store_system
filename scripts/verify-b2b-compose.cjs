'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { client, waitFor, erpLogin, supplierLogin, runLifecycle } = require('../tests/b2b-lifecycle.cjs');

const id = randomBytes(5).toString('hex');
const project = 'retailflow-b2b-verify-' + id;
const temporary = mkdtempSync(join(tmpdir(), 'retailflow-b2b-compose-'));
const envFile = join(temporary, 'isolated.env');
writeFileSync(envFile, '# Isolate the probe from developer Compose configuration.\n');
const fixtureCompose = join(temporary, 'fixture.compose.yml');
writeFileSync(fixtureCompose, 'services:\n  backend:\n    environment:\n      NODE_ENV: test\n');
const erpHostPort = process.env.B2B_VERIFY_ERP_PORT || '4173';
const supplierHostPort = process.env.B2B_VERIFY_SUPPLIER_PORT || '4174';
const password = randomBytes(24).toString('hex');
const partnerId = 'B2B-PROBE';
const env = { ...process.env, JWT_SECRET: randomBytes(32).toString('hex'), B2B_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  SUPPLIER_OPERATOR_PASSWORD: password, B2B_PARTNER_ID: partnerId, B2B_POLL_MS: '250', B2B_RETRY_MS: '1000',
  FRONTEND_PORT: erpHostPort, SUPPLIER_HOST_PORT: supplierHostPort, DB_FILENAME: 'retailflow.db',
  B2B_GATEWAY_URL: 'http://supplier-gateway:4174', B2B_ERP_URL: 'http://backend:3000', COMPOSE_PROFILES: '' };
const erpUrl = 'http://127.0.0.1:' + erpHostPort;
const gatewayUrl = 'http://127.0.0.1:' + supplierHostPort;

function docker(args, stream = false) {
  return execFileSync('docker', args, { env, encoding: 'utf8', stdio: stream ? 'inherit' : 'pipe', timeout: 180000 });
}

function compose(args, stream = false) {
  return docker(['compose', '-f', join(__dirname, '..', 'docker-compose.yml'), '-f', fixtureCompose,
    '--env-file', envFile, '-p', project, '--profile', 'b2b', ...args], stream);
}

async function health(url) {
  return waitFor(url + '/api/health', async () => {
    try {
      const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(3000) });
      const result = await response.json();
      return response.ok && result.status === 'ok' && result;
    } catch {
      return false;
    }
  });
}

async function main() {
  let started = false;
  const erp = client(erpUrl);
  const gateway = client(gatewayUrl);
  try {
    compose(['config', '--quiet']);
    console.log('PASS docker compose config');
    compose(['build'], true);
    console.log('PASS docker compose build');
    started = true;
    compose(['up', '-d', '--wait', '--wait-timeout', '80'], true);
    for (const [service, url] of [['backend', erpUrl], ['supplier-gateway', gatewayUrl]]) {
      const result = await health(url);
      const container = compose(['ps', '-q', service]).trim();
      const options = docker(['inspect', '--format',
        '{{.State.Health.Status}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Init}} {{json .HostConfig.SecurityOpt}}', container]).trim();
      assert.match(options, /^healthy true true .*no-new-privileges:true/);
      const user = compose(['exec', '-T', service, 'id']).trim();
      assert.match(user, /^uid=1000\(node\)/);
      compose(['exec', '-T', service, 'sh', '-c', 'test -z "$(find /app -name \'\.env*\' -o -name \'*.sqlite*\' -o -name \'*.db\' | grep -v \'^/app/data/\')"']);
      console.log('PASS', service, url, result.status, options, user);
    }

    // The existing CD smoke runs ERP alone on container port 3000 with only JWT_SECRET.
    const probe = project + '-standalone';
    const image = project + ':standalone';
    docker(['build', '-f', 'docker/backend/Dockerfile', '--target', 'standalone', '-t', image, '.'], true);
    docker(['run', '-d', '--rm', '--name', probe, '-p', '127.0.0.1:0:3000', '--env', 'JWT_SECRET', image]);
    try {
      const mapping = docker(['port', probe, '3000/tcp']).trim();
      assert.match(mapping, /^127\.0\.0\.1:\d+$/);
      await health('http://' + mapping);
      assert.equal((await fetch('http://' + mapping + '/')).status, 200);
      console.log('PASS existing CD standalone contract on container port 3000');
    } finally {
      docker(['stop', probe]);
    }

    const flow = await runLifecycle({ erp, gateway, password, partnerId, gatewayWebhookUrl: 'http://supplier-gateway:4174',
      log: (...message) => console.log('PASS live E2E', ...message) });
    compose(['stop', 'supplier-gateway'], true);
    const interrupted = await flow.newPo(1);
    const { item: dispatched } = await flow.erpPost('/api/purchases/' + interrupted.id + '/send', flow.warehouse, {});
    const outbox = async (token) => (await erp('/api/b2b/outbox', { token, branch: flow.branch })).items;
    const queued = await waitFor('outbox retry while gateway is stopped', async () =>
      (await outbox(flow.manager)).find((row) => row.correlationId === dispatched.b2b.correlationId && row.status === 'RETRYING'));
    assert.equal((await health(erpUrl)).status, 'ok');
    console.log('PASS gateway stopped; ERP healthy;', queued.eventId, queued.status);
    compose(['start', 'supplier-gateway'], true);
    await health(gatewayUrl);
    let operator = await supplierLogin(gateway, password);
    const received = () => gateway('/api/orders', { token: operator });
    await waitFor('gateway receives queued PO', async () => (await received()).items.some((row) => row.purchaseId === interrupted.id));
    const delivered = await waitFor('outbox reports delivery', async () =>
      (await outbox(flow.manager)).find((row) => row.eventId === queued.eventId && row.status === 'DELIVERED'));
    assert.equal((await received()).items.filter((row) => row.purchaseId === interrupted.id).length, 1);
    assert.ok(delivered.attempts > queued.attempts);
    console.log('PASS gateway restarted; same event and idempotency key', delivered.eventId, 'received one PO');

    compose(['restart'], true);
    await Promise.all([health(erpUrl), health(gatewayUrl)]);
    const manager = await erpLogin(erp, 'quanly');
    operator = await supplierLogin(gateway, password);
    const purchase = (await erp('/api/purchases/' + flow.po.id, { token: manager, branch: flow.branch })).item;
    assert.ok(purchase.b2b.asns.every((row) => row.match_status === 'MATCHED'));
    const persisted = (await gateway('/api/orders/' + flow.branch + '/' + flow.po.id, { token: operator })).item;
    assert.equal(persisted.asns.length, 2);
    assert.equal(persisted.claims[0].resolution.action, 'ACCEPT_CREDIT');
    assert.equal((await received()).items.filter((row) => row.purchaseId === interrupted.id).length, 1);
    assert.ok((await outbox(manager)).some((row) => row.eventId === delivered.eventId && row.status === 'DELIVERED'));
    const shutdowns = compose(['logs', '--no-color']).split(/\r?\n/).filter((line) => line.includes('WAL checkpointed.'));
    assert.ok(shutdowns.some((line) => line.includes('RetailFlow ERP')) && shutdowns.some((line) => line.includes('Supplier Gateway')));
    console.log('PASS both volumes preserved the PO, ASNs, matches, credit and retry record across restart');
    console.log('PASS both services logged graceful HTTP and worker shutdown with WAL checkpoint');
  } finally {
    if (started) {
      compose(['down', '--volumes'], true);
      console.log('PASS compose down removed the disposable probe containers and volumes');
    }
    unlinkSync(envFile);
    unlinkSync(fixtureCompose);
    rmdirSync(temporary);
  }
}

main().catch((error) => {
  console.error(error.message);
  if (error.stderr?.length) console.error(String(error.stderr));
  process.exitCode = 1;
});
