'use strict';

const { readPage } = require('../bll/pagination');
const { assertRule } = require('../bll/errors');
const { SECURITY_HEADERS, sendJson } = require('../middleware/rbac');

const fields = ['id','actor_id','actor_username','actor_name','actor_role','action','entity_type','entity_id','detail','created_at'];

function csvCell(value) {
  const text = String(value ?? '');
  const prefix = /^[\s\uFEFF]*[=+\-@\t\r\n]/.test(text) ? "'" : '';
  return '"' + prefix + text.replaceAll('"', '""') + '"';
}

function auditQuery(url, user, strict) {
  const params = url.searchParams;
  const exporting = url.pathname.endsWith('/export');
  assertRule(['ADMIN','MANAGER'].includes(user.role_code), 'Không đủ quyền xem nhật ký.', 403);
  const format = exporting ? params.get('format') ?? 'json' : null;
  assertRule(!exporting || ['csv','json'].includes(format), 'Định dạng xuất không hợp lệ.', 400);
  const query = Object.fromEntries(['search','action','actor','entityType','entityId','fromDate','toDate','page','limit']
    .map(k => [k, params.get(k)?.trim()]));
  if (strict || exporting) {
    const { page, limit, offset } = readPage(params, exporting ? 100 : 15, 100);
    Object.assign(query, { page, limit, offset });
  }
  return { format, query };
}

function sendAudit(res, result, format) {
  if (!format) return sendJson(res, 200, result);
  const headers = { 'Content-Disposition': 'attachment; filename="audit.' + format + '"',
    'X-Total-Count': String(result.total), 'Cache-Control': 'no-store' };
  if (format === 'json') return sendJson(res, 200, result, headers);
  const rows = result.items.map(row => fields.map(k => csvCell(row[k])).join(','));
  res.writeHead(200, { ...SECURITY_HEADERS, ...headers, 'Content-Type': 'text/csv; charset=utf-8' });
  res.end([fields.join(','), ...rows].join('\r\n') + '\r\n');
}

module.exports = { auditQuery, sendAudit, csvCell };
