'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { parse } = require('yaml');
const {
  parseStable,
  descending,
  isInitialMajorMilestone,
  planRetention,
  planPackage,
  packages,
  cli,
} = require('../scripts/release-retention.cjs');
const { imageBlock, recordedImages, planRelease, syncRelease } = require('../scripts/record-release.cjs');

const tags = ['v1.0.0', 'v1.9.0', 'v2.0.0', 'v2.1.0', 'v2.2.0', 'v2.10.0', 'v2.11.0'];
const release = (tag_name, i = 0) => ({
  id: i + 1,
  tag_name,
  draft: false,
  prerelease: false,
  published_at: '2026-01-01',
  sha: (i + 1).toString().repeat(40),
});
const records = tags.map(release);
const image = (id, ...tags) => ({
  id,
  metadata: { container: { tags } },
  created_at: new Date(id * 1000).toISOString(),
});
const remove = (rows) => rows.filter((r) => r.prune);
const run = (args, env = {}, data = {}) =>
  spawnSync(process.execPath, ['scripts/release-retention.cjs', ...args], {
    env: { ...process.env, GITHUB_TOKEN: '', ...env },
    input: JSON.stringify(data),
    encoding: 'utf8',
    timeout: 5000,
  });

test('invalid keep fails before API access, even for apply', () => {
  for (const keep of [0, 1, 2, -1, NaN, 3.5, Infinity, '3bad', '']) {
    assert.throws(() => planRetention([], [], keep), /KEEP_STABLE_RELEASES/);
    const r = run(['--apply'], { KEEP_STABLE_RELEASES: String(keep) });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /KEEP_STABLE_RELEASES/);
    assert.equal(r.stdout, '');
  }
});

test('strict stable ordering is numeric even above safe integer range', () => {
  assert.deepEqual([...tags].sort(descending), [...tags].reverse());
  for (const tag of [
    'v2.0.0-rc.1',
    'v3.0.0+build',
    '02.1.0',
    'v2.00.1',
    '2.1',
    'V1.2.3',
    '2x0x0',
    ' v2.1.1',
  ])
    assert.equal(parseStable(tag), null);
  assert.equal(descending('9007199254740993.0.0', '9007199254740992.0.0'), -1);
});

test('only published initial major milestones are immutable', () => {
  for (const tag of ['v1.0.0', '2.0.0', 'v30.0.0'])
    assert.ok(isInitialMajorMilestone(release(tag)));
  for (const tag of ['v0.0.0', 'v2.0.0-rc.1', 'v2.0.1', 'v2.1.0'])
    assert.equal(isInitialMajorMilestone(release(tag)), false);
  for (const override of [{ draft: true }, { prerelease: true }, { published_at: null }])
    assert.equal(isInitialMajorMilestone({ ...release('v3.0.0'), ...override }), false);
});

test('zero through three stable releases never prune even untagged versions', () => {
  for (const releases of [
    [],
    [records[2]],
    records.slice(0, 2),
    records.slice(0, 3),
    [...records.slice(4), records[2], records[0]],
  ]) {
    const plan = planRetention(releases, [image(1), image(2, '2.0.0'), image(3, '1.9.0')]);
    assert.deepEqual(remove(plan.releases), []);
    assert.deepEqual(remove(plan.images), []);
  }
});

test('rolling slots exclude milestones, duplicate aliases, drafts and prereleases', () => {
  const extras = [
    release('v2.12.0-rc.1'),
    release('v3.0.0-rc.1'),
    { ...release('v5.1.0'), draft: true },
    { ...release('v6.0.0'), prerelease: true },
    release('2.11.0'),
  ];
  const plan = planRetention([...records, ...extras], []);
  assert.deepEqual(
    remove(plan.releases).map((r) => r.tag),
    ['v1.9.0', 'v2.1.0'],
  );
  assert.deepEqual(
    plan.releases
      .slice(0, 7)
      .filter((r) => r.reason === 'KEPT_ROLLING_TOP_3')
      .map((r) => r.tag),
    tags.slice(-3),
  );
  assert.deepEqual(
    plan.releases.filter((r) => r.reason === 'KEPT_MAJOR_MILESTONE').map((r) => r.tag),
    ['v1.0.0', 'v2.0.0'],
  );
  assert.equal(
    planRetention([...records, release('v0.0.0')], []).releases[4].reason,
    'KEPT_ROLLING_TOP_3',
  );
  assert.equal(remove(planRetention(records, [], 4).releases).length, 1);
});

test('GHCR keeps all aliases, release SHAs, latest, newest two main builds and manifest children', () => {
  const aliases = [
    'latest',
    '1.0.0',
    'v1.0.0',
    '2.0.0',
    'v2.0.0',
    '2',
    '2.0',
    'v2.0',
    '2.11.0',
    '2.10.0',
    'v2.2.0',
    'sha-1111111',
    'sha-3333333',
    'sha-5555555',
    'sha-6666666',
    'sha-7777777',
    'rc-1',
  ];
  const versions = [
    ...aliases.map((t, i) => image(i + 1, t)),
    image(50, 'sha-aaaaaaa'),
    image(60, 'sha-bbbbbbb'),
    image(40, 'sha-ccccccc'),
    image(20),
    image(21, '2.1.0'),
    image(22, 'latest', '1.9.0'),
    { ...image(23), referenced: true },
  ];
  assert.deepEqual(
    remove(planRetention(records, versions).images).map((v) => v.id),
    [40, 20, 21],
  );
  assert.throws(() => planRetention(records, [{ id: 1 }]), /Missing container tags/);
});

test('CLI preview never applies and fixture cannot be used to delete', () => {
  const data = { releases: [records[2]], versions: [image(1, '2.0.0')] };
  for (const args of [['--fixture'], ['--fixture', '--dry-run']]) {
    const r = run(args, {}, data);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /KEPT_MAJOR_MILESTONE/);
    assert.match(r.stdout, /"candidates":0,"pruned":0/);
  }
  assert.equal(run(['--fixture', '--apply'], {}, data).status, 1);
  assert.equal(run(['--dry-run', '--apply']).status, 1);
  assert.equal(run(['--apply'], { GITHUB_ACTIONS: 'false' }).status, 1);
  assert.equal(run(['--fixture'], { PROTECT_MAJOR_ZERO_RELEASES: 'false' }, data).status, 1);
});

test('CD limits retention to verified tag publication and manual preview', () => {
  const { publish, 'record-release': record, 'retain-releases': job } =
    parse(fs.readFileSync('.github/workflows/cd.yml', 'utf8')).jobs;
  assert.deepEqual(record.needs, ['verify-release', 'publish']);
  assert.equal(record.permissions.contents, 'write');
  assert.equal(record.permissions.packages, undefined);
  assert.deepEqual(publish.outputs, {
    erp_digest: '${{ steps.image.outputs.digest }}',
    gateway_digest: '${{ steps.gateway.outputs.digest }}',
  });
  assert.match(publish.steps.find(s => s.id === 'gateway').run, /"\$GITHUB_OUTPUT"/);
  const recordStep = record.steps.at(-1);
  assert.equal(recordStep.env.ERP_DIGEST, '${{ needs.publish.outputs.erp_digest }}');
  assert.equal(recordStep.env.GATEWAY_DIGEST, '${{ needs.publish.outputs.gateway_digest }}');
  assert.equal(recordStep.env.TESTED_SHA, '${{ needs.verify-release.outputs.tested_sha }}');
  assert.match(recordStep.run, /record-release\.cjs --apply/);
  assert.ok(recordStep.run.indexOf('record-release.cjs --apply') < recordStep.run.indexOf('recorded=true'));
  assert.deepEqual(job.needs, ['publish', 'record-release']);
  for (const clause of [
    "needs.publish.result == 'success'",
    "needs.record-release.result == 'success'",
    "needs.record-release.outputs.recorded == 'true'",
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "startsWith(inputs.release_tag, 'v')",
  ])
    assert.ok(job.if.includes(clause));
  const last = job.steps.at(-1);
  assert.equal(last.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.equal(last.env.GHCR_RETENTION_TOKEN, '${{ secrets.GHCR_RETENTION_TOKEN }}');
  assert.equal(last.env.GHCR_RETENTION_USERNAME, '${{ vars.GHCR_RETENTION_USERNAME }}');
  assert.equal(last.env.KEEP_STABLE_RELEASES, '3');
  assert.equal(last.env.PROTECT_MAJOR_ZERO_RELEASES, 'true');
  assert.ok(
    last.run.includes('github-actions[bot]') &&
      last.run.includes('--dry-run') &&
      last.run.includes('--apply'),
  );
});

const testedSha = 'a'.repeat(40);
const erpDigest = 'sha256:' + 'b'.repeat(64);
const gatewayDigest = 'sha256:' + 'c'.repeat(64);
const releaseEnv = {
  GITHUB_TOKEN: 'repo-fixture',
  RELEASE_TAG: 'v2.2.0', TESTED_SHA: testedSha,
  ERP_DIGEST: erpDigest, GATEWAY_DIGEST: gatewayDigest,
};
const block = imageBlock(testedSha, erpDigest, gatewayDigest);
const published = { ...release('v2.2.0', 20), sha: testedSha };
const asPublished = body => ({ ...published, body });

test('record both immutable digests, preserve manual notes and reject historical digest changes', () => {
  assert.deepEqual(recordedImages(block), { sha: testedSha, erp: erpDigest, gateway: gatewayDigest });
  assert.deepEqual(planRelease(null, 'v2.2.0', testedSha, erpDigest, gatewayDigest),
    { action: 'create', body: block });
  const manual = '## Release notes\nExisting text';
  const update = planRelease(asPublished(manual), 'v2.2.0', testedSha, erpDigest, gatewayDigest);
  assert.equal(update.action, 'update');
  assert.equal(update.body, manual + '\n\n' + block);
  assert.equal(planRelease(asPublished(update.body), 'v2.2.0', testedSha, erpDigest, gatewayDigest).action, 'unchanged');
  for (const invalid of [asPublished(block + '\n' + block), { ...published, draft: true },
    { ...published, prerelease: true }, asPublished(block.replace(gatewayDigest, erpDigest)),
    asPublished('ghcr.io/glocalban/retail_store_system@' + gatewayDigest)]) {
    assert.throws(() => planRelease(invalid, 'v2.2.0', testedSha, erpDigest, gatewayDigest));
  }
  assert.throws(() => planRelease(null, 'v2.2.0-rc.1', testedSha, erpDigest, gatewayDigest));
  assert.throws(() => planRelease(null, 'v2.2.0', testedSha, erpDigest, 'bad-digest'));
});

test('release recording fixture: create, update, unchanged and failure paths without real API', async () => {
  const actions = [];
  let state = null;
  let hiddenDraft = false;
  let tagSha = testedSha;
  const api = async (url, opts) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(opts.headers.Authorization, 'Bearer repo-fixture');
    actions.push(opts.method);
    if (url.endsWith('/git/ref/tags/v2.2.0')) return Response.json({
      ref: 'refs/tags/v2.2.0', object: { type: 'tag', sha: 'd'.repeat(40) },
    });
    if (url.endsWith('/git/tags/' + 'd'.repeat(40))) return Response.json({ object: { type: 'commit', sha: tagSha } });
    if (url.endsWith('/releases/tags/v2.2.0')) return state ? Response.json(state) : new Response('', { status: 404 });
    if (url.endsWith('/releases?per_page=100&page=1'))
      return Response.json(hiddenDraft ? [{ ...published, draft: true }] : []);
    const body = JSON.parse(opts.body);
    if (url.endsWith('/releases') && opts.method === 'POST') {
      assert.equal(body.tag_name, 'v2.2.0');
      assert.equal(body.target_commitish, testedSha);
      assert.equal(body.draft, false);
      assert.equal(body.prerelease, false);
      state = asPublished(body.body);
      return Response.json(state, { status: 201 });
    }
    assert.equal(url.endsWith('/releases/' + published.id), true);
    assert.equal(opts.method, 'PATCH');
    assert.deepEqual(Object.keys(body), ['body']);
    state = asPublished(body.body);
    return Response.json(state);
  };
  assert.equal(await syncRelease([], releaseEnv, api), 'create');
  assert.ok(actions.every(method => method === 'GET'));
  assert.equal(state, null);
  await assert.rejects(syncRelease(['--apply'], releaseEnv, api), /Expected verified main/);
  const mockJob = { ...releaseEnv, GITHUB_ACTIONS: 'true', GITHUB_JOB: 'record-release',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'GlocalBan/retail_store_system' };
  hiddenDraft = true;
  await assert.rejects(syncRelease(['--apply'], mockJob, api), /Release exists but is not published/);
  assert.ok(actions.every(method => method === 'GET'));
  hiddenDraft = false;
  assert.equal(await syncRelease(['--apply'], mockJob, api), 'create');
  assert.equal(state.body, block);
  actions.length = 0;
  assert.equal(await syncRelease(['--apply'], mockJob, api), 'unchanged');
  assert.ok(actions.every(method => method === 'GET'));
  state = asPublished('Manual notes');
  assert.equal(await syncRelease(['--apply'], mockJob, api), 'update');
  assert.equal(state.body, 'Manual notes\n\n' + block);
  assert.equal(actions.filter(method => method === 'PATCH').length, 1);
  actions.length = 0;
  tagSha = 'e'.repeat(40);
  await assert.rejects(syncRelease(['--apply'], mockJob, api), /no longer points/);
  assert.ok(actions.every(method => method === 'GET'));
  await assert.rejects(syncRelease([], releaseEnv, async () => new Response('', { status: 403 })), /403/);
});

test('retained releases protect both recorded digests even when no aliases point to them', () => {
  const kept = records.map((r, i) => i === 4 ? { ...r, sha: testedSha, body: block } : r);
  for (const [name, digest] of packages.map((n, i) => [n, i ? gatewayDigest : erpDigest])) {
    const versions = [
      ...records.map((r, i) => ({ ...image(i + 1, r.tag_name.slice(1)), name: 'sha256:' + (i + 1).toString().repeat(64) })),
      { ...image(99), name: digest },
    ];
    assert.equal(planPackage(kept, versions, 3, name).at(-1).reason, 'KEPT_RELEASE_DIGEST');
    assert.equal(planPackage(kept, versions, 3, name).at(-1).prune, false);
  }
});

test('read-only dry-run inventories both GHCR packages and all pages even without excess releases', async t => {
  const audit = [];
  t.mock.method(console, 'log', s => audit.push(s));
  const auth = { GITHUB_TOKEN: 'repo-fixture', GHCR_RETENTION_TOKEN: 'packages-fixture',
    GHCR_RETENTION_USERNAME: 'fixture-owner' };
  const pageCalls = [];
  const manifestCalls = [];
  const repo = 'GlocalBan/retail_store_system';
  const request = async (url, opts) => {
    assert.equal(opts.method ?? 'GET', 'GET');
    const u = new URL(url);
    if (u.hostname === 'api.github.com') {
      if (u.pathname === '/repos/' + repo + '/releases') {
        assert.equal(opts.headers.Authorization, 'Bearer repo-fixture');
        return Response.json([asPublished(block)]);
      }
      if (u.pathname === '/repos/' + repo + '/commits/v2.2.0') {
        assert.equal(opts.headers.Authorization, 'Bearer repo-fixture');
        return Response.json({ sha: testedSha });
      }
      assert.equal(opts.headers.Authorization, 'Bearer packages-fixture');
      const name = packages.find(n => u.pathname === '/users/GlocalBan/packages/container/' + n + '/versions');
      assert.ok(name);
      assert.equal(u.searchParams.get('per_page'), '100');
      const page = Number(u.searchParams.get('page'));
      pageCalls.push([name, page]);
      assert.ok(page === 1 || page === 2);
      const versions = Array.from({ length: page === 1 ? 100 : 1 }, (_, i) => {
        const id = (page - 1) * 100 + i + 1;
        return { ...image(id), name: 'sha256:' + id.toString(16).padStart(64, '0') };
      });
      return Response.json(versions);
    }
    assert.equal(u.hostname, 'ghcr.io');
    if (u.pathname === '/token') {
      assert.equal(opts.headers.Authorization, 'Basic ' + Buffer.from('fixture-owner:packages-fixture').toString('base64'));
      assert.ok(packages.some(n => u.searchParams.get('scope') === 'repository:glocalban/' + n + ':pull'));
      return Response.json({ token: 'pull-fixture' });
    }
    assert.equal(opts.headers.Authorization, 'Bearer pull-fixture');
    manifestCalls.push(u.pathname);
    return Response.json({ mediaType: 'application/vnd.oci.image.manifest.v1+json' });
  };
  await cli(['--dry-run'], auth, request);
  assert.deepEqual(pageCalls, packages.flatMap(n => [[n, 1], [n, 2]]));
  assert.equal(manifestCalls.length, 202);
  const records = audit.map(s => JSON.parse(s));
  assert.deepEqual(records.filter(r => r.action === 'INVENTORIED').map(r => [r.package, r.versions]),
    packages.map(n => [n, 101]));
  assert.deepEqual(records.at(-1), { mode: 'dry-run', candidates: 0, pruned: 0 });
  for (const status of [401, 403, 500]) {
    await assert.rejects(cli(['--dry-run'], auth, (url, opts) =>
      url.includes('retail_store_system-gateway/versions') && url.includes('page=2')
        ? Promise.resolve(new Response('', { status })) : request(url, opts)), new RegExp('HTTP ' + status));
  }
  await assert.rejects(cli(['--dry-run'], { GITHUB_TOKEN: 'repo-fixture' }, request), /Required API token missing/);
});

test('apply gates require published Release and exact digest from each package before any mutation (mock only)', async t => {
  t.mock.method(console, 'log', () => {});
  const env = { ...releaseEnv, GITHUB_ACTIONS: 'true', GITHUB_JOB: 'retain-releases',
    GITHUB_ACTOR: 'github-actions[bot]', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
    GHCR_RETENTION_USERNAME: 'fixture-owner', GHCR_RETENTION_TOKEN: 'package-fixture' };
  let releases = [];
  let gateway = gatewayDigest;
  let gatewayStatus = 200;
  const methods = [];
  const request = async (url, opts) => {
    methods.push(opts.method ?? 'GET');
    assert.equal(opts.method ?? 'GET', 'GET', 'No mutation permitted in the fixture');
    const u = new URL(url);
    if (u.pathname.endsWith('/releases')) return Response.json(releases);
    if (u.pathname.endsWith('/commits/v2.2.0')) return Response.json({ sha: testedSha });
    if (u.pathname === '/token') return Response.json({ token: 'pull-fixture' });
    if (u.pathname.includes('/manifests/')) return Response.json({ mediaType: 'application/vnd.oci.image.manifest.v1+json' });
    const isGateway = u.pathname.includes('retail_store_system-gateway/versions');
    if (isGateway && gatewayStatus !== 200) return new Response('', { status: gatewayStatus });
    assert.ok(isGateway || u.pathname.includes('retail_store_system/versions'));
    return Response.json([{ ...image(1, '2.2.0', 'sha-aaaaaaa'), name: isGateway ? gateway : erpDigest }]);
  };
  await cli(['--apply'], env, request);
  assert.deepEqual(methods, ['GET']);
  releases = [published];
  await assert.rejects(cli(['--apply'], env, request), /Published release not confirmed/);
  releases = [asPublished(block)];
  gateway = erpDigest;
  await assert.rejects(cli(['--apply'], env, request), /Published release not confirmed for retail_store_system-gateway/);
  gateway = gatewayDigest;
  gatewayStatus = 403;
  await assert.rejects(cli(['--apply'], env, request), /HTTP 403/);
  gatewayStatus = 200;
  await cli(['--apply'], env, request); // one release: no deletion even with exact digests
  assert.ok(methods.every(m => m === 'GET'));
});

test('legacy release notes protect pinned refs without relying on version or SHA aliases', () => {
  const body = [
    'ERP · `ghcr.io/glocalban/retail_store_system@' + erpDigest + '`',
    'Supplier Gateway · `ghcr.io/glocalban/retail_store_system-gateway@' + gatewayDigest + '`',
  ].join('\r\n');
  const kept = records.map(r => r.tag_name === 'v2.2.0' ? { ...r, body } : r);
  const images = [...records.map((r, i) => image(i + 1, r.tag_name.slice(1))),
    { ...image(100), name: erpDigest }, { ...image(101), name: gatewayDigest }];
  for (const [i, name] of packages.entries()) {
    const plan = planPackage(kept, images, 3, name);
    assert.equal(plan.at(-2 + i).reason, 'KEPT_RELEASE_DIGEST');
    assert.equal(plan.at(-1 - i).prune, true);
  }
  const prior = asPublished(body + '\r\n' + block.replaceAll('\n', '\r\n'));
  assert.equal(planRelease(prior, 'v2.2.0', testedSha, erpDigest, gatewayDigest).action, 'unchanged');
  assert.throws(() => planRelease({ ...prior, body: prior.body.replace(erpDigest, gatewayDigest) },
    'v2.2.0', testedSha, erpDigest, gatewayDigest), /digest differs/);
});

test('owner-scoped dry-run verifies the PAT identity before listing either package', async t => {
  t.mock.method(console, 'log', () => {});
  const env = { ...releaseEnv, GHCR_RETENTION_USERNAME: 'GlocalBan', GHCR_RETENTION_TOKEN: 'package-fixture' };
  const inventories = [];
  let login = 'other-user';
  let wrongDigest = false;
  const request = async (url, opts) => {
    const u = new URL(url);
    assert.equal(opts.method ?? 'GET', 'GET');
    if (u.hostname === 'ghcr.io') {
      if (u.pathname === '/token') return Response.json({ token: 'pull-fixture' });
      return Response.json({ mediaType: 'application/vnd.oci.image.manifest.v1+json' });
    }
    assert.equal(u.hostname, 'api.github.com');
    if (u.pathname.startsWith('/repos/')) {
      assert.equal(opts.headers.Authorization, 'Bearer repo-fixture');
      if (u.pathname.endsWith('/releases')) return Response.json([asPublished(block)]);
      assert.ok(u.pathname.endsWith('/commits/v2.2.0'));
      return Response.json({ sha: testedSha });
    }
    assert.equal(opts.headers.Authorization, 'Bearer package-fixture');
    if (u.pathname === '/user') return Response.json({ login });
    const name = packages.find(n => u.pathname === '/user/packages/container/' + n + '/versions');
    assert.ok(name);
    inventories.push(name);
    return Response.json([{ ...image(1, '2.2.0', 'sha-aaaaaaa'),
      name: name === packages[0] || wrongDigest ? erpDigest : gatewayDigest }]);
  };
  await assert.rejects(cli(['--dry-run'], env, request), /token owner mismatch/);
  assert.deepEqual(inventories, []);
  login = 'GlocalBan';
  await cli(['--dry-run'], env, request);
  assert.deepEqual(inventories, packages);
  wrongDigest = true;
  await assert.rejects(cli(['--dry-run'], env, request), /not confirmed for retail_store_system-gateway/);
});

test('release synchronization stops if manual notes change between reads or write is not confirmed', async () => {
  const env = { ...releaseEnv, GITHUB_ACTIONS: 'true', GITHUB_JOB: 'record-release',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'GlocalBan/retail_store_system' };
  let reads = 0;
  let writes = 0;
  let concurrent = true;
  const request = async (url, opts) => {
    if (url.endsWith('/git/ref/tags/v2.2.0')) return Response.json({
      ref: 'refs/tags/v2.2.0', object: { type: 'commit', sha: testedSha },
    });
    if (opts.method === 'GET') {
      reads++;
      return Response.json(asPublished(concurrent && reads > 1 ? 'changed' : 'original'));
    }
    assert.equal(opts.method, 'PATCH');
    writes++;
    return Response.json(asPublished(block));
  };
  await assert.rejects(syncRelease(['--apply'], env, request), /Release changed/);
  assert.equal(writes, 0);
  concurrent = false;
  await assert.rejects(syncRelease(['--apply'], env, request), /not confirmed/);
  assert.equal(writes, 1);
});

test('nested OCI children stay protected in either list order, unknown descendants stop planning', async () => {
  const { markChildren } = require('../scripts/release-retention.cjs');
  const index = 'application/vnd.oci.image.index.v1+json';
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = n => 'sha256:' + n.toString(16).padStart(64, '0');
  const env = { GHCR_RETENTION_USERNAME: 'fixture', GHCR_RETENTION_TOKEN: 'fixture' };
  for (const name of packages) {
    let badChild = false;
    const api = async (url, opts) => {
      assert.equal(opts.method ?? 'GET', 'GET');
      if (url.includes('/token?')) return Response.json({ token: 'fixture' });
      if (url.endsWith(digest(8))) return Response.json({
        mediaType: index, manifests: [{ mediaType: index, digest: digest(9) }],
      });
      if (url.endsWith(digest(9))) return Response.json({
        mediaType: index, manifests: [{ mediaType: badChild ? 'unknown' : manifest, digest: digest(10) }],
      });
      return Response.json({ mediaType: manifest });
    };
    const versions = Array.from({length: 10}, (_, i) => ({
      ...image(i + 1, ...(records[i] ? [records[i].tag_name.slice(1)] : [])), name: digest(i + 1),
    }));
    for (const rows of [versions, versions.toReversed()]) {
      await markChildren(rows, env, name, api);
      const plan = planPackage(records, rows, 3, name);
      for (const id of [9, 10]) assert.equal(plan.find(row => row.id === id).reason, 'KEPT_MANIFEST');
    }
    badChild = true;
    await assert.rejects(markChildren(versions, env, name, api), /Unknown child media type/);
  }
});
