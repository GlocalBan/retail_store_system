'use strict';

function toSafeInt(value) {
  if (typeof value === 'string' && !/^[+-]?\d+$/.test(value))
    throw new TypeError('Expected an integer');
  if (!['number', 'bigint', 'string'].includes(typeof value))
    throw new TypeError('Expected an integer');
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new RangeError('Integer is outside the JSON safe range');
  return result;
}

function normalizeCount(value) {
  const count = toSafeInt(value);
  if (count < 0) throw new RangeError('Negative count');
  return count;
}

function toDecimalString(value) {
  if (typeof value === 'number') value = String(toSafeInt(value));
  if (typeof value !== 'string' || !/^[+-]?\d+(\.\d+)?$/.test(value))
    throw new TypeError('Expected an exact decimal');
  return value;
}

function toBool01(value) {
  if (value === true || value === 1 || value === '1') return 1;
  if (value === false || value === 0 || value === '0') return 0;
  throw new TypeError('Expected boolean or 0/1');
}

function escapeLikePattern(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function formatIsoTimestamp(value) {
  if (
    !(value instanceof Date) &&
    (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(value))
  ) {
    throw new TypeError('Expected a timestamp with an explicit offset');
  }
  return new Date(value).toISOString();
}

function formatVnDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)) {
    if (new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value)
      throw new RangeError('Invalid date');
    return value;
  }
  return calendar.format(new Date(formatIsoTimestamp(value)));
}

function normalizeOptionalDate(value) {
  return value == null || value === '' ? null : formatVnDate(value);
}

module.exports = {
  toSafeInt,
  normalizeCount,
  toDecimalString,
  toBool01,
  escapeLikePattern,
  formatIsoTimestamp,
  formatVnDate,
  normalizeOptionalDate,
};
