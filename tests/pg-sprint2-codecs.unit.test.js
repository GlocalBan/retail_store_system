'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const codecs = require('../src/server/dal/pgCodecs');

test('field codecs preserve exact costs and reject unsafe JSON integers', () => {
  assert.equal(codecs.toSafeInt('9007199254740991'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => codecs.toSafeInt('9007199254740993'));
  assert.throws(() => codecs.toSafeInt('2.5'));
  assert.equal(codecs.toDecimalString('90071992547409.9001'), '90071992547409.9001');
  assert.equal(codecs.normalizeCount('0'), 0);
  assert.throws(() => codecs.normalizeCount(-1));
  for (const value of [true, 1, '1']) assert.equal(codecs.toBool01(value), 1);
  for (const value of [false, 0, '0']) assert.equal(codecs.toBool01(value), 0);
  assert.throws(() => codecs.toBool01(null));
  assert.equal(codecs.escapeLikePattern('A%_\\'), 'A\\%\\_\\\\');
});

test('Vietnamese calendar dates and optional expiry survive midnight', () => {
  assert.equal(codecs.formatVnDate('2026-12-10T16:59:59.999Z'), '2026-12-10');
  assert.equal(codecs.formatVnDate('2026-12-10T17:00:00.000Z'), '2026-12-11');
  assert.equal(codecs.formatIsoTimestamp('2026-12-11T00:00:00+07:00'), '2026-12-10T17:00:00.000Z');
  assert.equal(codecs.normalizeOptionalDate(''), null);
  assert.equal(codecs.normalizeOptionalDate('2028-02-29'), '2028-02-29');
  assert.throws(() => codecs.normalizeOptionalDate('2026-02-29'));
});
