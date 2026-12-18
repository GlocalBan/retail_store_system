'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { parse } = require('yaml');
const { createServer } = require('../server.js');
const { SalesService, resolveCheckoutIdempotencyKey } = require('../src/server/bll/salesService.js');
const { createRepositories } = require('../src/server/dal/repositories.js');

const workflowSource = (name) => readFileSync(resolve(__dirname, '../.github/workflows', name + '.yml'), 'utf8');
const cd = parse(workflowSource('cd'));

test('RF-08 pins every external action and limits persisted checkout credentials to sync', () => {
  const ci = parse(workflowSource('ci'));
  const sync = parse(workflowSource('sync'));
  assert.deepEqual(ci.permissions, { contents: 'read' });
  assert.deepEqual(sync.permissions, {});
  assert.deepEqual(sync.jobs.sync.permissions, { contents: 'write', 'pull-requests': 'write' });
  const workflows = Object.entries({ ci, cd, sync });
  const totalActions = workflows.flatMap(([, workflow]) => Object.values(workflow.jobs))
    .flatMap((job) => job.steps).filter((step) => step.uses).length;
  assert.equal(totalActions, 23);
  for (const [name, workflow] of workflows) {
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    const sourcePins = workflowSource(name).match(/^\s*(?:-\s+)?uses: [\w/-]+@[a-f\d]{40} # v\d+\.\d+\.\d+$/gm) || [];
    const actions = steps.filter((step) => step.uses);
    assert.equal(sourcePins.length, actions.length, name);
    for (const { uses, with: input } of actions) {
      assert.match(uses, /^[\w/-]+@[a-f\d]{40}$/);
      if (uses.startsWith('actions/checkout@')) assert.equal(input?.['persist-credentials'], name === 'sync');
    }
  }
  assert.ok(Object.values(ci.jobs).every((job) => job.permissions === undefined));
});

test('RF-07 requires isolated Compose on PR smoke and the exact CD release SHA', () => {
  const ciJob = parse(workflowSource('ci')).jobs['production-smoke'];
  const cdJob = cd.jobs['verify-release'];
  for (const job of [ciJob, cdJob]) {
    assert.equal(job.env.COMPOSE_PROJECT_NAME, 'rf-omega-verify');
    assert.equal(job.env.COMMAND_TIMEOUT_SEC, '180');
    const gate = job.steps.find((step) => step.id === 'compose');
    assert.match(gate.run, /node scripts\/verify-3tier-compose\.cjs --security/);
    assert.equal(gate.if, undefined);
    assert.equal(gate['continue-on-error'], undefined);
    const teardown = job.steps[job.steps.indexOf(gate) + 1];
    assert.match(teardown.if, /^always\(\)/);
    assert.match(teardown.run, /docker compose --env-file \/dev\/null down --volumes --remove-orphans/);
    assert.match(teardown.run, /test -z "\$containers\$networks\$volumes"/);
  }
  const releaseGate = cdJob.steps.find((step) => step.id === 'compose');
  assert.equal(releaseGate.env.VERIFIED_SHA, '${{ steps.source.outputs.sha }}');
  assert.match(releaseGate.run, /test "\$\(git rev-parse HEAD\)" = "\$VERIFIED_SHA"/);
  const verifier = readFileSync(resolve(__dirname, '../scripts/verify-3tier-compose.cjs'), 'utf8');
  assert.match(verifier, /JWT_SECRET: randomBytes\(32\)\.toString\('hex'\)/);
});

test('RF-04 only verified main runs can use environment-scoped GHCR credentials', () => {
  assert.deepEqual(cd.permissions, {});
  const { 'dispatch-tag-release': dispatch, 'verify-release': verify, publish } = cd.jobs;
  assert.deepEqual(dispatch.permissions, { actions: 'write' });
  assert.deepEqual(verify.permissions, { contents: 'read' });
  assert.deepEqual(publish.permissions, { contents: 'read' });
  for (const [jobName, job] of Object.entries(cd.jobs)) {
    if (jobName === 'retain-releases') {
      assert.deepEqual(job.permissions, { contents: 'write' });
      assert.equal(job.environment, 'ghcr-release');
      assert.deepEqual(job.needs, ['publish', 'record-release']);
    } else if (jobName === 'record-release') {
      assert.deepEqual(job.permissions, { contents: 'write' });
      assert.equal(job.environment, 'ghcr-release');
      assert.deepEqual(job.needs, ['verify-release', 'publish']);
    } else assert.notEqual(job.permissions?.packages, 'write');
    if (jobName === 'publish') continue;
    assert.ok(job.steps.every((step) => step.with?.push !== true));
    assert.doesNotMatch(JSON.stringify(job), /GHCR_PUBLISH_TOKEN|docker\/login-action/);
  }
  assert.equal(publish.needs, 'verify-release');
  assert.equal(publish.environment, 'ghcr-release');
  assert.equal(publish.if.replace(/\s+/g, ' '),
    "github.ref == 'refs/heads/main' && needs.verify-release.result == 'success' && needs.verify-release.outputs.tested_sha != ''");
  const login = publish.steps.find((step) => step.uses?.startsWith('docker/login-action@'));
  assert.deepEqual(login.with, {
    registry: 'ghcr.io', username: '${{ vars.GHCR_PUBLISH_USERNAME }}', password: '${{ secrets.GHCR_PUBLISH_TOKEN }}',
  });
  const smoke = verify.steps.find((step) => step.with?.load === true);
  assert.equal(smoke.with.target, 'standalone');
  assert.equal(smoke.with.push, false);
  const image = publish.steps.find((step) => step.id === 'image');
  assert.equal(image.with.target, smoke.with.target);
  assert.equal(image.with.push, true);
});

test('RF-04 workflows on version-tag refs only forward the tag and its SHA to main', () => {
  const { 'dispatch-tag-release': dispatch, 'verify-release': verify } = cd.jobs;
  assert.deepEqual(cd.on.push.tags, ['v*']);
  const inputs = cd.on.workflow_dispatch.inputs;
  assert.equal(inputs.deploy_webhook.type, 'boolean');
  assert.equal(inputs.release_tag.type, 'string');
  assert.equal(inputs.release_sha.type, 'string');
  assert.equal(dispatch.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && !github.event.deleted");
  assert.equal(dispatch.steps.length, 1);
  assert.deepEqual(dispatch.steps[0].env, {
    GH_TOKEN: '${{ github.token }}', RELEASE_TAG: '${{ github.ref_name }}', RELEASE_SHA: '${{ github.sha }}',
  });
  assert.match(dispatch.steps[0].run, /gh workflow run cd\.yml --repo "\$GITHUB_REPOSITORY" --ref main/);
  assert.match(dispatch.steps[0].run, /--raw-field "release_tag=\$RELEASE_TAG" --raw-field "release_sha=\$RELEASE_SHA"/);
  const request = verify.steps.find((step) => step.id === 'ref');
  assert.equal(verify.env.RELEASE_TAG, '${{ inputs.release_tag }}');
  assert.equal(request.env.TAG_SHA, '${{ inputs.release_sha }}');
  assert.match(request.run, /GITHUB_EVENT_NAME.*!= workflow_dispatch/);
  assert.match(request.run, /git check-ref-format "refs\/tags\/\$RELEASE_TAG"/);
  const verifySource = verify.steps.find((step) => step.id === 'source');
  assert.match(verifySource.run, /git rev-parse --verify "refs\/tags\/\$RELEASE_TAG\^\{commit\}"/);
  assert.match(verifySource.run, /"\$tag_commit" != "\$release_commit"/);
});

test('RF-04 main-run release sources are gated and pinned to the tested SHA with a GHCR digest', () => {
  const { 'verify-release': verify, publish } = cd.jobs;
  assert.deepEqual(cd.on.workflow_run, { workflows: ['CI'], types: ['completed'], branches: ['main'] });
  const [ciPush, manual] = verify.if.replace(/\s+/g, ' ').split(' || ');
  assert.deepEqual(ciPush.slice(1, -1).split(' && '), [
    "github.event_name == 'workflow_run'",
    "github.event.workflow_run.conclusion == 'success'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "github.event.workflow_run.head_branch == 'main'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_sha != ''",
  ]);
  assert.equal(manual, "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')");

  const request = verify.steps.find((step) => step.id === 'ref');
  assert.equal(request.env.EVENT_SHA,
    "${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || github.sha }}");
  const checkout = verify.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.deepEqual(checkout.with, { ref: '${{ steps.ref.outputs.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
  const verifySource = verify.steps.find((step) => step.id === 'source');
  assert.equal(verifySource.env.REQUESTED_SHA, '${{ steps.ref.outputs.sha }}');
  assert.match(verifySource.run, /git rev-parse HEAD/);
  assert.match(verifySource.run, /git rev-parse --is-shallow-repository/);
  assert.match(verifySource.run, /git merge-base --is-ancestor "\$release_commit" refs\/remotes\/origin\/main/);
  assert.equal(verify.outputs.tested_sha, '${{ steps.source.outputs.sha }}');
  assert.equal(verify.outputs.version_tag, '${{ steps.source.outputs.version_tag }}');
  assert.ok(verify.steps.some((step) => step.run === 'npm test' && step.if === "github.event_name != 'workflow_run'"));

  assert.equal(publish.env.TESTED_SHA, '${{ needs.verify-release.outputs.tested_sha }}');
  assert.equal(publish.steps[0].with.ref, '${{ env.TESTED_SHA }}');
  assert.match(publish.steps[1].run, /git rev-parse HEAD/);
  const metadata = publish.steps.find((step) => step.id === 'meta');
  assert.ok(metadata.with.tags.includes('type=raw,value=sha-${{ steps.source.outputs.short_sha }}'));
  assert.ok(metadata.with.tags.includes('value=${{ needs.verify-release.outputs.version_tag }}'));
  assert.ok(metadata.with.labels.includes('org.opencontainers.image.revision=${{ env.TESTED_SHA }}'));
  const summary = publish.steps.find((step) => step.env?.IMAGE_DIGEST);
  assert.equal(summary.env.IMAGE_DIGEST, '${{ steps.image.outputs.digest }}');
  assert.match(summary.run, /"\$TESTED_SHA" "\$IMAGE_DIGEST" \| tee -a "\$GITHUB_STEP_SUMMARY"/);
});

const mismatch = { statusCode: 409, code: 'IDEMPOTENCY_KEY_MISMATCH' };

test('RF-05 canonicalizes blank and matching keys and compares full values before the 128-character limit', () => {
  const key = 'pos-wave2-canonical';
  const longKey = 'x'.repeat(128);
  assert.equal(resolveCheckoutIdempotencyKey(undefined, ` ${key} `), key);
  assert.equal(resolveCheckoutIdempotencyKey(` ${key} `, undefined), key);
  assert.equal(resolveCheckoutIdempotencyKey(` ${key} `, key), key);
  assert.equal(resolveCheckoutIdempotencyKey(' \t ', key), key);
  assert.equal(resolveCheckoutIdempotencyKey(key, ' \t '), key);
  assert.equal(resolveCheckoutIdempotencyKey(' \t ', undefined), null);
  assert.equal(resolveCheckoutIdempotencyKey(`${longKey}a`, ` ${longKey}a `), longKey);
  assert.throws(() => resolveCheckoutIdempotencyKey(`${longKey}a`, `${longKey}b`), mismatch);
});

const customerId = 'KH001';
const startStock = 10;
const soldQty = 2;
const productPrice = 40000;
const tenderAmount = [30000, 50000];
const earnedPoints = 4;

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2032-02-01T12:00:00Z') });
  const server = createServer({ dbPath: ':memory:', b2b: {}, b2bRuntime: { autoStart: false } });
  t.after(async () => {
    try {
      if (server.listening) {
        await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
      }
    } finally {
      server.db.close();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function post(path, { token, key, body, status = 200 }) {
    const response = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(key !== undefined && { 'Idempotency-Key': key }),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(data.error)}`);
    return data;
  }

  async function login(username) {
    return (await post('/api/auth/login', { body: { username, password: '123456' } })).token;
  }

  const manager = await login('quanly');
  const cashier = await login('thungan');
  const { item: product } = await post('/api/products', {
    token: manager, status: 201, body: {
      name: 'Hàng kiểm thử Wave 2', sku: 'WAVE2-FIXTURE', barcode: 'WAVE2-FIXTURE', categoryCode: 'DM01',
      unitCode: 'DVT01', supplierId: 'NCC001', salePrice: productPrice, costPrice: 20000,
      taxRate: 0, stockQty: startStock, expiryDate: '2032-03-01',
    },
  });
  await post('/api/shifts/open', { token: cashier, status: 201, body: { openingCash: 100000 } });
  const body = {
    customerId, items: [{ productId: product.id, qty: soldQty }], payments: [
      { method: 'CASH', amount: tenderAmount[0], receivedAmount: 40000 },
      { method: 'CARD', amount: tenderAmount[1], paymentRef: 'WAVE2-CARD' },
    ],
  };
  return { db: server.db, post, cashier, body, productId: product.id };
}

function readLedgers(db, productId) {
  const value = (sql, ...parameters) => db.prepare(sql).get(...parameters).value;
  return {
    orders: value('SELECT COUNT(*) AS value FROM orders'),
    tenders: value('SELECT COUNT(*) AS value FROM order_payments'),
    movements: db.prepare(`SELECT doc_id, stock_before, delta, stock_after FROM stock_movements
      WHERE product_id = ? AND doc_type = 'BAN_HANG' ORDER BY id`).all(productId).map(Object.values),
    stock: value('SELECT stock_qty AS value FROM products WHERE id = ?', productId),
    lots: db.prepare('SELECT id, qty_remaining FROM product_batches WHERE product_id = ? ORDER BY id')
      .all(productId).map(Object.values),
    points: value('SELECT loyalty_points AS value FROM customers WHERE id = ?', customerId),
    pointEntries: value('SELECT COUNT(*) AS value FROM customer_point_transactions WHERE customer_id = ?', customerId),
  };
}

function totalChanges(db) {
  return db.prepare('SELECT total_changes() AS count').get().count;
}

test('RF-05 mismatched checkout and offline reconciliation reach no ledger, audit or PIN write', async (t) => {
  const { db, post, cashier, body, productId } = await fixture(t);
  const before = readLedgers(db, productId);
  const unchanged = async (path, options) => {
    const writes = totalChanges(db);
    const result = await post(path, { token: cashier, status: 409, ...options });
    assert.equal(result.error.code, mismatch.code);
    assert.equal(totalChanges(db), writes);
    assert.deepEqual(readLedgers(db, productId), before);
  };

  const sharedPrefix = 'x'.repeat(128);
  await unchanged('/api/pos/checkout', { key: `${sharedPrefix}a`, body: { ...body, idempotencyKey: ` ${sharedPrefix}b ` } });
  await unchanged('/api/pos/offline-reconcile', { key: 'from-queue', body: {
    checkout: { ...body, offlineReceiptId: 'wave2-fixture-receipt', idempotencyKey: 'from-checkout' },
    approval: { supervisorUsername: 'thungan', reason: 'Đối chiếu phiếu thử', pin: '0000' },
  } });

  db.prepare("DELETE FROM role_permissions WHERE role_code = 'CASHIER' AND permission_code = 'LOYALTY_VIEW'").run();
  await unchanged('/api/orders', { key: 'from-header', body: { ...body, idempotencyKey: 'from-body', redeemPoints: 10 } });
  db.prepare("DELETE FROM role_permissions WHERE role_code = 'CASHIER' AND permission_code = 'POS_SELL'").run();
  await unchanged('/api/pos/checkout', { key: 'from-header', body: { ...body, idempotencyKey: 'from-body' } });
  const forbidden = await post('/api/pos/checkout', { token: cashier, key: 'from-header', body, status: 403 });
  assert.equal(forbidden.error.code, 'FORBIDDEN');
  assert.deepEqual(readLedgers(db, productId), before);
});

test('RF-05 direct SalesService callers reject disagreement before opening a posting transaction', async (t) => {
  const { db, body, productId } = await fixture(t);
  const before = readLedgers(db, productId);
  const writes = totalChanges(db);
  const sales = new SalesService(db, createRepositories(db));
  const cashier = db.prepare("SELECT * FROM users WHERE username = 'thungan'").get();
  assert.throws(() => sales.checkout(cashier, { ...body, idempotencyKey: 'legacy-body' },
    { idempotencyKey: 'offline-queue' }), mismatch);
  assert.equal(totalChanges(db), writes);
  assert.deepEqual(readLedgers(db, productId), before);
});

test('RF-05 original checkout and canonical replays post exactly one sale across all four ledgers', async (t) => {
  const { db, post, cashier, body, productId } = await fixture(t);
  const before = readLedgers(db, productId);
  const key = 'pos-wave2-replay';
  const { item: order } = await post('/api/pos/checkout', { token: cashier, key, body, status: 201 });
  assert.equal(order.totalAmount, productPrice * soldQty);
  assert.equal(order.idempotencyKey, key);
  assert.equal(before.lots.length, 1);
  const after = readLedgers(db, productId);
  assert.deepEqual(after, {
    orders: before.orders + 1,
    tenders: before.tenders + 2,
    movements: [[order.id, startStock, -soldQty, startStock - soldQty]],
    stock: startStock - soldQty,
    lots: [[before.lots[0][0], startStock - soldQty]],
    points: before.points + earnedPoints,
    pointEntries: before.pointEntries + 1,
  });
  assert.deepEqual(db.prepare('SELECT method, amount FROM order_payments WHERE order_id = ? ORDER BY method')
    .all(order.id).map(Object.values), [['CARD', tenderAmount[1]], ['CASH', tenderAmount[0]]]);
  assert.deepEqual(db.prepare('SELECT batch_id, qty FROM order_item_batches WHERE order_id = ?')
    .all(order.id).map(Object.values), [[before.lots[0][0], soldQty]]);
  assert.deepEqual(db.prepare('SELECT type, delta_points FROM customer_point_transactions WHERE order_id = ?')
    .all(order.id).map(Object.values), [['EARN', earnedPoints]]);

  const cases = [
    { key, body },
    { body: { ...body, idempotencyKey: ` ${key} ` } },
    { key, body: { ...body, idempotencyKey: ` ${key} ` } },
    { key, body: { ...body, idempotencyKey: ' \t ' } },
  ];
  for (const input of cases) {
    const replay = await post('/api/pos/checkout', { token: cashier, ...input });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.item.id, order.id);
    assert.equal(replay.item.idempotencyKey, key);
    assert.deepEqual(readLedgers(db, productId), after);
  }

  const conflict = await post('/api/pos/checkout', { token: cashier, key, status: 409, body: {
    ...body, items: [{ productId, qty: soldQty + 1 }],
  } });
  assert.equal(conflict.error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.deepEqual(readLedgers(db, productId), after);
});
