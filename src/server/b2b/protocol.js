'use strict';

const { safeJson } = require('./safeJson');
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { NghiepVuException, assertRule } = require('../bll/errors.js');

const SCHEMA_VERSION = '1.0';
const WEBHOOK_PATH = '/api/b2b/webhooks';
const MAX_BODY_BYTES = 512 * 1024;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ERP_EVENTS = new Set(['PO_DISPATCHED', 'PO_REVISION_ACCEPTED', 'GRN_RECEIVED', 'DEBIT_NOTE_ISSUED']);
const SUPPLIER_EVENTS = new Set(['PO_ACKNOWLEDGED', 'PO_COUNTER_PROPOSED', 'PO_REJECTED', 'ASN_DISPATCHED',
  'INVOICE_SUBMITTED', 'DEBIT_NOTE_RESOLVED']);

function parseJson(raw) {
  try {
    return safeJson(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new NghiepVuException('Nội dung JSON không hợp lệ.', 400, 'B2B_INVALID_JSON');
  }
}

async function readBody(req) {
  // Drain oversize requests so the caller can return a normal 413 response.
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  assertRule(length <= MAX_BODY_BYTES, 'Chứng từ B2B vượt kích thước cho phép.', 413, 'B2B_PAYLOAD_TOO_LARGE');
  return Buffer.concat(chunks);
}

function digest(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function sign(secret, timestamp, raw) {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex');
}

function signedHeaders(event, raw, secret, now = Date.now(), keyId, deliveryId) {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'Content-Type': 'application/json',
    ...(deliveryId && { 'X-B2B-Delivery-Id': deliveryId }),
    ...(keyId && { 'X-B2B-Key-Id': keyId }),
    'X-B2B-Event-Id': event.eventId,
    'X-B2B-Nonce': event.eventId,
    'X-Idempotency-Key': event.eventId,
    'X-Correlation-Id': event.correlationId,
    'X-B2B-Partner-Id': event.partnerId,
    'X-B2B-Timestamp': timestamp,
    'X-B2B-Signature': `sha256=${sign(secret, keyId ? [timestamp, keyId, deliveryId].join('.') : timestamp, raw)}`,
  };
}

function verifyEnvelope(headers, raw, config, now = Date.now()) {
  const partnerId = headers['x-b2b-partner-id'];
  const timestamp = headers['x-b2b-timestamp'];
  const signature = /^sha256=([0-9a-f]{64})$/.exec(headers['x-b2b-signature'] || '');
  const keyId = headers['x-b2b-key-id'];
  const delivery = headers['x-b2b-delivery-id'];
  const keyed = keyId !== undefined;
  const secret = !keyed || keyId === config?.keyId ? config?.secret :
    keyId === config?.graceId && now < config?.graceUntil ? config.graceSecret : null;
  const prefix = keyed ? [timestamp, keyId, delivery].join('.') : timestamp;
  const valid = secret && (!keyed || (TOKEN.test(keyId) && typeof delivery === 'string' && TOKEN.test(delivery))) && partnerId === config.partnerId && /^\d{10}$/.test(timestamp || '') && signature &&
    timingSafeEqual(Buffer.from(signature[1], 'hex'), Buffer.from(sign(secret, prefix, raw), 'hex'));
  assertRule(valid, 'Không xác thực được webhook B2B.', 401, 'B2B_INVALID_SIGNATURE');
  assertRule(Math.abs(Math.floor(now / 1000) - Number(timestamp)) <= 300,
    'Webhook B2B nằm ngoài cửa sổ chống gửi lại.', 401, 'REPLAY_WINDOW_EXCEEDED');
  const event = parseJson(raw);
  assertRule(event?.schemaVersion === SCHEMA_VERSION && event.producer === config.remoteProducer &&
    config.inboundTypes.has(event.eventType) && typeof event.occurredAt === 'string' &&
    Number.isFinite(Date.parse(event.occurredAt)) && TOKEN.test(event.eventId || '') &&
    TOKEN.test(event.correlationId || '') && event.eventId === headers['x-b2b-event-id'] &&
    event.eventId === headers['x-idempotency-key'] && event.correlationId === headers['x-correlation-id'] &&
    (headers['x-b2b-nonce'] === undefined || headers['x-b2b-nonce'] === event.eventId) &&
    event.partnerId === partnerId && typeof event.payload?.branchId === 'string' && TOKEN.test(event.payload.branchId),
  'Envelope B2B không hợp lệ hoặc không khớp header.', 400, 'B2B_INVALID_ENVELOPE');
  return event;
}

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    !['/', WEBHOOK_PATH].includes(url.pathname)) return null;
  return new URL(WEBHOOK_PATH, url).href;
}

function transportConfig(producer, settings = {}) {
  if (!settings.secret && !settings.partnerId && !settings.url) return null;
  const target = endpoint(settings.url);
  assertRule(typeof settings.secret === 'string' && Buffer.byteLength(settings.secret) >= 32 &&
    typeof settings.partnerId === 'string' && TOKEN.test(settings.partnerId) && target,
  'B2B cần secret từ 32 byte, mã đối tác và URL webhook hợp lệ.', 400, 'B2B_INVALID_CONFIG');
  const erp = producer === 'retailflow-erp';
  return {
    producer, remoteProducer: erp ? 'supplier-gateway' : 'retailflow-erp',
    inboundTypes: erp ? SUPPLIER_EVENTS : ERP_EVENTS,
    outboundTypes: erp ? ERP_EVENTS : SUPPLIER_EVENTS,
    partnerId: settings.partnerId, secret: settings.secret, target,
    allowedOrigins: settings.allowedOrigins ?? (process.env.B2B_ALLOWED_INTERNAL_ORIGINS || '').split(',').map(x => x.trim()),
    intervalMs: Math.max(100, Number(settings.intervalMs) || 1000),
    retryMs: Math.max(1000, Number(settings.retryMs) || 1000),
    requestTimeoutMs: Math.max(200, Number(settings.requestTimeoutMs) || 4000),
  };
}

module.exports = { MAX_BODY_BYTES, SCHEMA_VERSION, WEBHOOK_PATH, TOKEN, parseJson, readBody, digest, signedHeaders, verifyEnvelope, endpoint, transportConfig };
