'use strict';

const { BlockList, isIP } = require('node:net');
const { lookup } = require('node:dns/promises');
const http = require('node:http');
const https = require('node:https');
const { MAX_BODY_BYTES, endpoint } = require('./protocol');

const blocked = new BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
])
  blocked.addSubnet(base, prefix);
const blocked6 = new BlockList();
for (const [base, prefix] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
])
  blocked6.addSubnet(base, prefix, 'ipv6');

function publicAddress(address) {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address);
    case 6:
      return !blocked6.check(address, 'ipv6');
    default:
      return false;
  }
}

async function resolveTarget(config, signal, resolve = lookup) {
  const url = new URL(config.target);
  if (endpoint(url) !== url.href) throw new Error('Invalid endpoint');
  // Exceptions come only from operator configuration, never supplier records.
  if (Array.isArray(config.allowedOrigins) && config.allowedOrigins.includes(url.origin)) return;
  if (url.protocol !== 'https:') throw new Error('HTTPS required');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const answers = isIP(host)
    ? [{ address: host }]
    : await new Promise((ok, fail) => {
        const abort = () => fail(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(resolve(host, { all: true, verbatim: true }))
          .then(ok, fail)
          .finally(() => signal.removeEventListener('abort', abort));
      });
  if (!answers.length || !answers.every(({ address }) => publicAddress(address)))
    throw new Error('Invalid destination');
  return answers[0].address;
}

// Pin the validated answer on this socket. Retain the original TLS name and
// Host header, never follow redirects or reuse sockets from an earlier lookup.
function sendWebhook(target, { headers, signal, body }, address) {
  const transport = target.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(
      target,
      {
        method: 'POST',
        headers,
        signal,
        agent: false,
        ...(address && {
          autoSelectFamily: false,
          lookup: (_, options, done) => done(null, address, isIP(address)),
        }),
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) res.destroy(new Error('ACK too large'));
          else chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

module.exports = { resolveTarget, sendWebhook };
