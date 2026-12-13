'use strict';

const { assertRule } = require('./errors');
const MAX_PAGE_LIMIT = 200;

function readPage(params, defaultLimit = MAX_PAGE_LIMIT, max = MAX_PAGE_LIMIT) {
  const valid = (ok) => assertRule(ok, 'Tham số phân trang không hợp lệ.', 400, 'INVALID_PAGINATION');
  function integer(key, fallback, min) {
    const values = params.getAll(key);
    if (!values.length) return fallback;
    const n = Number(values[0]);
    valid(values.length === 1 && /^\d+$/.test(values[0]) && Number.isSafeInteger(n) && n >= min);
    return n;
  }
  const limit = integer('limit', defaultLimit, 1);
  valid(limit <= max);
  const page = integer('page', 1, 1);
  valid(!(params.has('page') && params.has('offset')));
  const offset = integer('offset', (page - 1) * limit, 0);
  valid(Number.isSafeInteger(offset + limit));
  return { limit, offset, page: Math.floor(offset / limit) + 1 };
}

module.exports = { MAX_PAGE_LIMIT, readPage };
