'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server.js');
const { createSupplierGateway } = require('../services/supplier-gateway/server.js');
const { client, runLifecycle } = require('./b2b-lifecycle.cjs');

test('ERP and standalone supplier gateway exchange PO, two ASNs, GRNs and credit over HTTP with independent SQLite databases', async (t) => {
  const partnerId = 'DMS-FIXTURE';
  const password = 'GatewayFixtureAccount-2026';
  const secret = 'dual-service-http-test-fixture-key-1234567';
  const gatewayUrl = 'http://supplier-gateway';
  let erpUrl;
  let supplierUrl;
  const webhookPath = '/api/b2b/webhooks';
  const gateway = createSupplierGateway({ dbPath: ':memory:', operatorPassword: password,
    b2b: { partnerId, secret, url: 'http://retailflow-erp', intervalMs: 100 },
    b2bRuntime: { send: (_url, options) => fetch(erpUrl + webhookPath, options) } });
  const erp = createServer({ dbPath: ':memory:', b2b: { partnerId, secret, url: gatewayUrl, intervalMs: 100 },
    b2bRuntime: { send: (_url, options) => fetch(supplierUrl + webhookPath, options) } });
  t.after(async () => {
    await Promise.all([erp, gateway].map(async (server) => {
      await server.b2bTransport.stop();
      await new Promise((resolve) => server.close(resolve));
      server.db.close();
    }));
  });
  const start = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve('http://127.0.0.1:' + server.address().port)));
  [erpUrl, supplierUrl] = await Promise.all([start(erp), start(gateway)]);
  assert.equal((await fetch(supplierUrl + '/')).status, 200);
  assert.equal((await fetch(supplierUrl + '/portal.js')).status, 200);
  assert.equal((await fetch(supplierUrl + '/store.js')).status, 404);
  await client(supplierUrl)('/api/orders', { status: 401 });
  await runLifecycle({ erp: client(erpUrl), gateway: client(supplierUrl), password, gatewayWebhookUrl: gatewayUrl, partnerId });
  assert.equal(erp.db.prepare("SELECT COUNT(*) AS qty FROM sqlite_master WHERE name = 'gateway_orders'").get().qty, 0);
  assert.equal(gateway.db.prepare("SELECT COUNT(*) AS qty FROM sqlite_master WHERE name = 'supplier_payables'").get().qty, 0);
  assert.equal(gateway.db.prepare("SELECT COUNT(*) AS qty FROM gateway_orders WHERE branch_id = 'CN02'").get().qty, 1);
});
