'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const { claimSql, claim, complete, outcome } = require('../src/server/b2b/pgQueue');
const { PgTransport } = require('../src/server/b2b/pgTransport');
const { signedHeaders, transportConfig } = require('../src/server/b2b/protocol');
const { createSupplierGateway } = require('../services/supplier-gateway/server');

const config = transportConfig('retailflow-erp', {
  url: 'http://gateway',
  partnerId: 'P4',
  secret: randomBytes(32).toString('hex'),
});

test('worker claims only due heads and stale leases under global transaction-local scope', async () => {
  assert.match(claimSql, /ORDER BY q.created_at, q.event_id FOR UPDATE SKIP LOCKED LIMIT \$1/);
  assert.match(claimSql, /lease_expires_at <= now\(\)/);
  assert.match(claimSql, /next_attempt_at <= now\(\)/);
  assert.match(claimSql, /prev.correlation_id=q.correlation_id/);
  const calls = [];
  const db = {
    transaction: (fn) =>
      fn({
        queryOne: (sql, args) => calls.push(args),
        queryMany: (sql, args) => {
          assert.equal(sql, claimSql);
          calls.push(args);
          return [];
        },
      }),
  };
  for (const n of [0, 1.2, 101]) await assert.rejects(claim(db, config, n), RangeError);
  await claim(db, config, 2);
  assert.deepEqual(calls[0], ['', 'global']);
  assert.deepEqual(calls[1].slice(0, 2), [2, 'P4']);
  assert.equal(calls[1][3], config.requestTimeoutMs + 5000);
});

test('completion fences stale owners and expired leases on the partner event', async () => {
  const db = {
    transaction: (fn) =>
      fn({
        queryOne: () => {},
        execute(sql, values) {
          assert.match(sql, /event_id=\$4 AND lease_owner=\$5 AND partner_id=\$6/);
          assert.match(sql, /status='IN_PROGRESS' AND lease_expires_at > clock_timestamp\(\)/);
          assert.deepEqual(values, ['DELIVERED', null, 0, 'event', 'stale', 'P4']);
          return { rowCount: 0 };
        },
      }),
  };
  assert.equal(
    await complete(db, config, { event_id: 'event', attempts: '2', lease_owner: 'stale' }),
    false,
  );
});

test('retry doubles four times then dead-letters on the fifth failed attempt', () => {
  for (const [i, delay] of [1000, 2000, 4000, 8000].entries())
    assert.deepEqual(outcome(i + 1, 1000, 'HTTP_503'), { status: 'RETRYING', delay });
  assert.equal(outcome(5, 1000, 'HTTP_503').status, 'DEAD_LETTER');
  assert.equal(outcome(5, 1000, null).status, 'DELIVERED');
});

test('bad signatures and timestamps outside the five minute window never reach the inbox transaction', async () => {
  const now = Date.now();
  let opened = false;
  const transport = new PgTransport(
    {
      transaction() {
        opened = true;
      },
    },
    config,
    null,
    { clock: () => now },
  );
  const event = { eventId: 'E', partnerId: 'P4', correlationId: 'B:P' };
  const raw = JSON.stringify(event);
  for (const [offset, code] of [
    [0, 'B2B_INVALID_SIGNATURE'],
    [-301000, 'REPLAY_WINDOW_EXCEEDED'],
    [301000, 'REPLAY_WINDOW_EXCEEDED'],
  ]) {
    const req = Readable.from([Buffer.from(offset ? raw : raw + ' ')]);
    req.headers = Object.fromEntries(
      Object.entries(signedHeaders(event, raw, config.secret, now + offset)).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    await assert.rejects(transport.receive(req), { statusCode: 401, code });
  }
  assert.equal(opened, false);
});

test('Gateway rejects ERP database, wrong login and missing URL before connecting', async () => {
  for (const gatewayDatabaseUrl of [
    '',
    'postgres://retailflow_gateway_app@postgres/retailflow_erp',
    'postgres://retailflow_erp_app@postgres/retailflow_gateway',
  ]) {
    await assert.rejects(
      createSupplierGateway({ engine: 'postgres', gatewayDatabaseUrl }),
      /Gateway|GATEWAY_DATABASE_URL/,
    );
  }
});
