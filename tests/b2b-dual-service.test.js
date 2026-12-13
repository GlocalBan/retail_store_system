'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { copyFileSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { backup, DatabaseSync } = require('node:sqlite');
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
    b2b: { partnerId, secret, allowedOrigins: ['http://retailflow-erp'], url: 'http://retailflow-erp', intervalMs: 100 },
    b2bRuntime: { send: (_url, options) => fetch(erpUrl + webhookPath, options) } });
  const erp = createServer({ dbPath: ':memory:', b2b: { partnerId, secret, allowedOrigins: [gatewayUrl], url: gatewayUrl, intervalMs: 100 },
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

test('RF-10 detects both mismatched restore directions before releasing B2B workers', { timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retailflow-restore-drill-'));
  const file = (name) => join(dir, name + '.db');
  const partnerId = 'RESTORE-FIXTURE';
  const secret = 'isolated-b2b-restore-fixture-secret';
  const password = 'RestoreFixtureAccount-2026';
  const gatewayEndpoint = 'http://supplier-gateway';
  const erpEndpoint = 'http://retailflow-erp';
  const urls = {};
  const settings = (url) => ({ partnerId, secret, allowedOrigins: [url], url, intervalMs: 100 });
  const transport = (destination) => ({
    send: (_url, options) => fetch(urls[destination] + '/api/b2b/webhooks', options),
  });
  const servers = {};
  const snapshot = async (version) => {
    for (const [service, server] of Object.entries(servers)) {
      await backup(server.db, file(service + '-' + version));
    }
  };
  try {
    servers.erp = createServer({ dbPath: file('erp'), b2b: settings(gatewayEndpoint), b2bRuntime: transport('gateway') });
    servers.gateway = createSupplierGateway({ dbPath: file('gateway'), operatorPassword: password,
      b2b: settings(erpEndpoint), b2bRuntime: transport('erp') });
    await Promise.all(Object.entries(servers).map(([name, server]) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        urls[name] = 'http://127.0.0.1:' + server.address().port;
        resolve();
      });
    })));
    const flow = await runLifecycle({ erp: client(urls.erp), gateway: client(urls.gateway), password,
      partnerId, gatewayWebhookUrl: gatewayEndpoint, beforeReceipts: () => snapshot('old') });
    await snapshot('new');
    const { branch, po } = flow;
    const correlation = (await flow.erpDetail()).b2b.correlationId;

    // Restore into fresh destinations, and reconcile offline before either restored worker is started.
    for (const [erpVersion, gatewayVersion] of [['old', 'new'], ['new', 'old'], ['new', 'new']]) {
      const pair = erpVersion + '-' + gatewayVersion;
      const erpCopy = file('restored-erp-' + pair);
      const gatewayCopy = file('restored-gateway-' + pair);
      copyFileSync(file('erp-' + erpVersion), erpCopy);
      copyFileSync(file('gateway-' + gatewayVersion), gatewayCopy);
      const erpDb = new DatabaseSync(erpCopy, { readOnly: true });
      let gatewayDb;
      try {
        gatewayDb = new DatabaseSync(gatewayCopy, { readOnly: true });
        for (const db of [erpDb, gatewayDb]) {
          assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
          assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        }
        const erpPo = erpDb.prepare('SELECT id FROM purchases WHERE id = ? AND branch_id = ?').all(po.id, branch);
        const orderIdentity = [po.id, branch, partnerId, correlation];
        const erpTerms = erpDb.prepare(`SELECT correlation_id FROM b2b_purchase_terms
          WHERE purchase_id = ? AND branch_id = ? AND partner_id = ? AND correlation_id = ?`).all(...orderIdentity);
        const gatewayPo = gatewayDb.prepare(`SELECT correlation_id FROM gateway_orders
          WHERE purchase_id = ? AND branch_id = ? AND partner_id = ? AND correlation_id = ?`).all(...orderIdentity);
        for (const rows of [erpPo, erpTerms, gatewayPo]) assert.equal(rows.length, 1);
        const receipts = erpDb.prepare(`SELECT id, b2b_asn_id FROM purchase_receipts WHERE purchase_id = ? ORDER BY id`).all(po.id);
        const ap = erpDb.prepare(`SELECT receipt_id, total_amount FROM supplier_payables
          WHERE purchase_id = ? ORDER BY receipt_id`).all(po.id);
        const mirrored = gatewayDb.prepare(`SELECT json_extract(receipt_json, '$.receiptId') AS id FROM gateway_asns
          WHERE purchase_id = ? AND branch_id = ? AND receipt_json IS NOT NULL ORDER BY id`).all(po.id, branch);
        const qty = erpDb.prepare('SELECT coalesce(sum(qty_remaining), 0) AS units FROM product_batches WHERE purchase_id = ?')
          .get(po.id).units;
        const receiptIds = receipts.map((row) => row.id);
        const supplierReceiptIds = mirrored.map((row) => row.id);
        assert.equal(receipts.length, erpVersion === 'old' ? 0 : 2);
        assert.equal(new Set(receipts.map((row) => row.b2b_asn_id)).size, receipts.length);
        assert.deepEqual(ap.map((row) => row.receipt_id), receiptIds);
        assert.deepEqual(ap.map((row) => row.total_amount).sort((a, b) => a - b), erpVersion === 'old' ? [] : [2000, 3000]);
        assert.equal(qty, erpVersion === 'old' ? 0 : 5);
        assert.equal(supplierReceiptIds.length, gatewayVersion === 'old' ? 0 : 2);
        assert.equal(new Set(supplierReceiptIds).size, supplierReceiptIds.length);

        const events = (db, table) => db.prepare(`SELECT event_id FROM ${table}
          WHERE partner_id = ? AND branch_id = ? AND correlation_id = ? ORDER BY event_id`)
          .all(partnerId, branch, correlation).map((row) => row.event_id);
        const erpSent = events(erpDb, 'b2b_outbox_events');
        const gatewaySeen = events(gatewayDb, 'b2b_inbox_events');
        const gatewaySent = events(gatewayDb, 'b2b_outbox_events');
        const erpSeen = events(erpDb, 'b2b_inbox_events');
        const ledgersAgree = JSON.stringify(receiptIds) === JSON.stringify(supplierReceiptIds);
        const eventsAgree = JSON.stringify(erpSent) === JSON.stringify(gatewaySeen)
          && JSON.stringify(gatewaySent) === JSON.stringify(erpSeen);
        assert.equal(ledgersAgree, erpVersion === gatewayVersion);
        assert.equal(eventsAgree, erpVersion === gatewayVersion);
        console.log(`RF-10 ERP ${erpVersion} / Gateway ${gatewayVersion}: PO 1/1, GRN ${receipts.length}/${mirrored.length}, `
          + `AP ${ap.length}, stock ${qty}, events ${eventsAgree ? 'aligned' : 'diverged'}, integrity ok, foreign keys 0; `
          + (ledgersAgree && eventsAgree ? 'eligible for review' : 'hold before worker restart'));
      } finally {
        erpDb.close();
        gatewayDb?.close();
      }
    }
  } finally {
    try {
      await Promise.all(Object.values(servers).map(async (server) => {
        await server.b2bTransport.stop();
        if (server.listening) await new Promise((resolve) => server.close(resolve));
        server.db.close();
      }));
    } finally {
      for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
      rmdirSync(dir);
    }
  }
});
