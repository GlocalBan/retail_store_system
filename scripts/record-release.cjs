'use strict';

const assert = require('node:assert/strict');
const repo = 'GlocalBan/retail_store_system';
const packages = ['retail_store_system', 'retail_store_system-gateway'];
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const shaPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const start = '<!-- retailflow:verified-images -->';
const end = '<!-- /retailflow:verified-images -->';

function imageBlock(sha, erp, gateway) {
  assert.match(sha, shaPattern);
  assert.match(erp, digestPattern);
  assert.match(gateway, digestPattern);
  return [
    start,
    'Tested commit: `' + sha + '`',
    'ERP: `ghcr.io/glocalban/' + packages[0] + '@' + erp + '`',
    'Supplier Gateway: `ghcr.io/glocalban/' + packages[1] + '@' + gateway + '`',
    end,
  ].join('\n');
}

// A malformed or duplicate managed block is not safe to interpret.
function recordedImages(body = '') {
  assert.equal(typeof body, 'string');
  if (!body.includes(start) && !body.includes(end)) return null;
  assert.equal(body.split(start).length, 2, 'Invalid release image record');
  assert.equal(body.split(end).length, 2, 'Invalid release image record');
  const offset = body.indexOf(start);
  const stop = body.indexOf(end, offset);
  assert.ok(stop > offset, 'Invalid release image record');
  const block = body.slice(offset, stop + end.length).replaceAll('\r\n', '\n');
  const lines = block.split('\n');
  assert.equal(lines.length, 5, 'Invalid release image record');
  const sha = lines[1].match(/^Tested commit: `([0-9a-f]{40})`$/)?.[1];
  const erp = lines[2].match(/^ERP: `ghcr\.io\/glocalban\/retail_store_system@(sha256:[0-9a-f]{64})`$/)?.[1];
  const gateway = lines[3].match(/^Supplier Gateway: `ghcr\.io\/glocalban\/retail_store_system-gateway@(sha256:[0-9a-f]{64})`$/)?.[1];
  assert.ok(sha && erp && gateway && block === imageBlock(sha, erp, gateway), 'Invalid release image record');
  return { sha, erp, gateway };
}

// Existing releases (including v2.1.0) can have pinned refs outside the managed block.
function pinnedDigests(body, name) {
  assert.ok(packages.includes(name));
  const refs = new RegExp('ghcr\\.io/glocalban/' + name + '@(sha256:[a-f0-9]{64})\\b', 'gi');
  return new Set(Array.from(body.matchAll(refs), ref => ref[1].toLowerCase()));
}

function planRelease(existing, tag, sha, erp, gateway) {
  assert.match(tag, stableTag);
  const block = imageBlock(sha, erp, gateway);
  if (!existing) return { action: 'create', body: block };
  assert.ok(existing.tag_name === tag && existing.draft === false &&
    existing.prerelease === false && existing.published_at, 'Expected published stable Release');
  assert.ok(Number.isSafeInteger(existing.id) && existing.id > 0, 'Invalid Release ID');
  const body = existing.body ?? '';
  const previous = recordedImages(body);
  for (const [name, digest] of [[packages[0], erp], [packages[1], gateway]]) {
    for (const pinned of pinnedDigests(body, name))
      assert.equal(pinned, digest, 'Existing release image digest differs');
  }
  if (previous) {
    assert.deepEqual(previous, { sha, erp, gateway }, 'Verified release image record differs');
    return { action: 'unchanged', body };
  }
  return { action: 'update', body: body ? body + '\n\n' + block : block };
}

async function syncRelease(args, env, request = fetch) {
  assert.ok(args.length <= 1 && args.every(a => ['--dry-run', '--apply'].includes(a)), 'Invalid options');
  const apply = args.includes('--apply');
  if (apply) assert.ok(
    env.GITHUB_ACTIONS === 'true' && env.GITHUB_JOB === 'record-release' &&
    env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_REPOSITORY === repo, 'Expected verified main release job');
  const { RELEASE_TAG: tag, TESTED_SHA: sha, ERP_DIGEST: erp, GATEWAY_DIGEST: gateway } = env;
  assert.match(tag, stableTag);
  imageBlock(sha, erp, gateway);
  assert.ok(env.GITHUB_TOKEN, 'GITHUB_TOKEN required');

  const root = 'https://api.github.com/repos/' + repo;
  async function api(path, method = 'GET', body, allow404 = false) {
    const result = await request(root + path, {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + env.GITHUB_TOKEN,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    if (allow404 && result.status === 404) return null;
    assert.ok(result.ok, method + ' ' + path + ' HTTP ' + result.status);
    return result.json();
  }
  async function verifyTag() {
    const ref = await api('/git/ref/tags/' + encodeURIComponent(tag));
    assert.equal(ref.ref, 'refs/tags/' + tag);
    let object = ref.object;
    // Peel annotated tags without accepting an ambiguous branch name.
    for (let depth = 0; object?.type === 'tag' && depth < 8; depth++) {
      assert.match(object.sha, shaPattern);
      object = (await api('/git/tags/' + object.sha)).object;
    }
    assert.ok(object?.type === 'commit' && object.sha === sha, 'Version tag no longer points to tested commit');
  }
  const path = '/releases/tags/' + encodeURIComponent(tag);
  async function lookup() {
    const published = await api(path, 'GET', undefined, true);
    if (published) return published;
    // The by-tag endpoint only guarantees published releases. The write token
    // can list drafts; do not turn a hidden draft into a new stable release.
    for (let page = 1; ; page++) {
      const rows = await api('/releases?per_page=100&page=' + page);
      assert.ok(Array.isArray(rows), 'Invalid Release inventory');
      assert.ok(!rows.some(r => r.tag_name === tag), 'Release exists but is not published or accessible by tag');
      if (rows.length < 100) return null;
    }
  }
  await verifyTag();
  const existing = await lookup();
  const plan = planRelease(existing, tag, sha, erp, gateway);
  if (!apply) return plan.action;
  if (plan.action !== 'unchanged') {
    await verifyTag();
    // Refuse concurrent changes to the release notes instead of overwriting them.
    const current = await lookup();
    assert.deepEqual(current, existing, 'Release changed during recording');
    if (plan.action === 'create') {
      await api('/releases', 'POST', {
        tag_name: tag, target_commitish: sha, name: tag, body: plan.body,
        draft: false, prerelease: false, make_latest: 'legacy',
      });
    } else {
      await api('/releases/' + existing.id, 'PATCH', { body: plan.body });
    }
  }
  await verifyTag();
  const published = await api(path);
  assert.equal(planRelease(published, tag, sha, erp, gateway).action, 'unchanged',
    'Release image record was not confirmed');
  return plan.action;
}

module.exports = { packages, imageBlock, recordedImages, pinnedDigests, planRelease, syncRelease };
if (require.main === module) {
  syncRelease(process.argv.slice(2), process.env)
    .then(action => console.log('Release image record: ' + action))
    .catch(err => { console.error('Release recording stopped:', err.message); process.exitCode = 1; });
}
