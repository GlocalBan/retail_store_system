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
  extractReleaseDigests,
  collectProtectedReleaseDigests,
  buildVerifiedImagesSection,
  mergeReleaseBody,
  resolveTokens,
  markChildren,
  cli,
} = require('../scripts/release-retention.cjs');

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
  const workflow = parse(fs.readFileSync('.github/workflows/cd.yml', 'utf8'));
  const publish = workflow.jobs.publish;
  assert.deepEqual(publish.permissions, { contents: 'read' });
  assert.equal(publish.outputs.tested_sha, '${{ steps.record.outputs.tested_sha }}');
  assert.equal(publish.outputs.erp_digest, '${{ steps.record.outputs.erp_digest }}');
  assert.equal(publish.outputs.gateway_digest, '${{ steps.gateway.outputs.digest }}');

  const job = workflow.jobs['retain-releases'];
  assert.deepEqual(job.needs, ['publish']);
  for (const clause of [
    "needs.publish.result == 'success'",
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "startsWith(inputs.release_tag, 'v')",
  ])
    assert.ok(job.if.includes(clause));

  const syncIndex = job.steps.findIndex((s) => s.id === 'sync-release');
  const retainIndex = job.steps.findIndex((s) => s.name === 'Retain stable releases and immutable milestones');
  assert.ok(syncIndex >= 0 && retainIndex > syncIndex, 'GitHub Release sync must run before retention');

  const sync = job.steps[syncIndex];
  assert.equal(sync.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(sync.env.PUBLISHED_SHA, '${{ needs.publish.outputs.tested_sha }}');
  assert.equal(sync.env.ERP_DIGEST, '${{ needs.publish.outputs.erp_digest }}');
  assert.equal(sync.env.GATEWAY_DIGEST, '${{ needs.publish.outputs.gateway_digest }}');
  assert.ok(
    sync.run.includes('mergeReleaseBody') &&
      sync.run.includes('gh release view') &&
      sync.run.includes('gh release edit') &&
      sync.run.includes('gh release create'),
  );

  const last = job.steps.at(-1);
  assert.equal(last.env.KEEP_STABLE_RELEASES, '3');
  assert.equal(last.env.PROTECT_MAJOR_ZERO_RELEASES, 'true');
  assert.equal(last.env.GHCR_RETENTION_TOKEN, '${{ secrets.GHCR_RETENTION_TOKEN }}');
  assert.equal(
    last.env.GHCR_RETENTION_USERNAME,
    '${{ vars.GHCR_RETENTION_USERNAME || vars.GHCR_PUBLISH_USERNAME || github.repository_owner }}',
  );
  assert.ok(
    last.run.includes('github-actions[bot]') &&
      last.run.includes('--dry-run') &&
      last.run.includes('--apply'),
  );
});

test('release notes builder and mergeReleaseBody are idempotent and fail-closed', () => {
  const erpDigest = 'sha256:' + 'a'.repeat(64);
  const gatewayDigest = 'sha256:' + 'b'.repeat(64);
  const commitSha = 'c'.repeat(40);
  const params = {
    repository: 'GlocalBan/retail_store_system',
    tag: 'v2.2.0',
    commitSha,
    erpDigest,
    gatewayDigest,
  };

  const created = mergeReleaseBody('', params);
  assert.equal(created.changed, true);
  assert.ok(created.body.includes('ghcr.io/glocalban/retail_store_system:2.2.0'));
  assert.ok(created.body.includes(`ghcr.io/glocalban/retail_store_system@${erpDigest}`));
  assert.ok(created.body.includes('ghcr.io/glocalban/retail_store_system-gateway:2.2.0'));
  assert.ok(created.body.includes(`ghcr.io/glocalban/retail_store_system-gateway@${gatewayDigest}`));
  assert.ok(created.body.includes(commitSha));

  // Idempotent re-sync with same digests
  const same = mergeReleaseBody(created.body, params);
  assert.equal(same.changed, false);
  assert.equal(same.body, created.body);

  // Updates only marked block when digests change, preserving custom text
  const custom = `## Custom Heading\n\nManual note.\n\n${buildVerifiedImagesSection(params)}\n\nFooter note.\n`;
  const updatedDigest = 'sha256:' + 'd'.repeat(64);
  const updated = mergeReleaseBody(custom, { ...params, gatewayDigest: updatedDigest });
  assert.equal(updated.changed, true);
  assert.ok(updated.body.includes('## Custom Heading\n\nManual note.'));
  assert.ok(updated.body.includes('Footer note.'));
  assert.ok(updated.body.includes(`ghcr.io/glocalban/retail_store_system-gateway@${updatedDigest}`));
  assert.ok(!updated.body.includes(gatewayDigest));

  // Preserves hand-authored notes that already contain both immutable digests
  const handAuthored = `Notes:\n- ghcr.io/glocalban/retail_store_system@${erpDigest}\n- ghcr.io/glocalban/retail_store_system-gateway@${gatewayDigest}\n`;
  const untouched = mergeReleaseBody(handAuthored, params);
  assert.equal(untouched.changed, false);

  // Appends block to custom notes lacking digests
  const appended = mergeReleaseBody('## Highlights\n\n- New feature', params);
  assert.equal(appended.changed, true);
  assert.ok(appended.body.startsWith('## Highlights\n\n- New feature\n\n<!-- cd-verified-images:start -->'));

  // Fail-closed validation
  assert.throws(() => buildVerifiedImagesSection({ ...params, erpDigest: 'sha256:bad' }), /ERP digest/);
  assert.throws(() => buildVerifiedImagesSection({ ...params, gatewayDigest: 'invalid' }), /Gateway digest/);
  assert.throws(() => buildVerifiedImagesSection({ ...params, commitSha: 'abc1234' }), /commit SHA/);
  assert.throws(() => buildVerifiedImagesSection({ ...params, tag: '2.2.0' }), /release tag/);
});

test('token resolution separates /repos/ GITHUB_TOKEN from /users/ GHCR_RETENTION_TOKEN and actor', () => {
  const separated = resolveTokens({
    GITHUB_TOKEN: 'ghs_repo_token',
    GITHUB_ACTOR: 'github-actions[bot]',
    GHCR_RETENTION_TOKEN: 'ghp_pat_token',
    GHCR_RETENTION_USERNAME: 'GlocalBan',
  });
  assert.deepEqual(separated, {
    releaseToken: 'ghs_repo_token',
    packageToken: 'ghp_pat_token',
    packageUser: 'GlocalBan',
    hasDedicatedPackageToken: true,
  });

  const fallback = resolveTokens({
    GITHUB_TOKEN: 'ghs_only',
    GITHUB_ACTOR: 'fixture-actor',
  });
  assert.deepEqual(fallback, {
    releaseToken: 'ghs_only',
    packageToken: 'ghs_only',
    packageUser: 'fixture-actor',
    hasDedicatedPackageToken: false,
  });

  const patOnly = resolveTokens({ GHCR_RETENTION_TOKEN: 'ghp_local_only' });
  assert.equal(patOnly.releaseToken, 'ghp_local_only');
  assert.equal(patOnly.packageToken, 'ghp_local_only');
  assert.equal(patOnly.packageUser, 'GlocalBan');
  assert.equal(patOnly.hasDedicatedPackageToken, true);
});

test('dry-run reads both GHCR packages even without excess releases and routes tokens cleanly', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const erpDigest = 'sha256:' + '1'.repeat(64);
  const gwDigest = 'sha256:' + '2'.repeat(64);
  const sha = 'a'.repeat(40);
  const twoReleases = [
    { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2026-12-13T00:00:00Z' },
    { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2026-12-14T00:00:00Z' },
  ];
  const calls = [];
  const request = async (url, opts) => {
    calls.push({ url, method: opts.method || 'GET', auth: opts.headers.Authorization });
    assert.equal(opts.method || 'GET', 'GET');
    if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghs_repo_secret');
      return Response.json(twoReleases);
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghs_repo_secret');
      return Response.json({ sha });
    }
    if (url.includes('/users/GlocalBan/packages/container/retail_store_system/versions?')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghp_pkg_secret');
      return Response.json([
        { id: 101, name: erpDigest, created_at: '2026-01-01T00:00:00Z', metadata: { container: { tags: ['2.1.0', 'latest'] } } },
      ]);
    }
    if (url.includes('/users/GlocalBan/packages/container/retail_store_system-gateway/versions?')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghp_pkg_secret');
      return Response.json([
        { id: 201, name: gwDigest, created_at: '2026-01-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      ]);
    }
    if (url.startsWith('https://ghcr.io/token?')) {
      const expectedBasic = 'Basic ' + Buffer.from('GlocalBan:ghp_pkg_secret').toString('base64');
      assert.equal(opts.headers.Authorization, expectedBasic);
      return Response.json({ token: 'ghcr_bearer' });
    }
    if (url.startsWith('https://ghcr.io/v2/')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghcr_bearer');
      return Response.json({ mediaType: manifest });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  await cli(
    ['--dry-run'],
    {
      GITHUB_TOKEN: 'ghs_repo_secret',
      GITHUB_ACTOR: 'github-actions[bot]',
      GHCR_RETENTION_TOKEN: 'ghp_pkg_secret',
      GHCR_RETENTION_USERNAME: 'GlocalBan',
      KEEP_STABLE_RELEASES: '3',
      PROTECT_MAJOR_ZERO_RELEASES: 'true',
    },
    request,
  );

  assert.ok(calls.some((c) => c.url.includes('/retail_store_system/versions?')));
  assert.ok(calls.some((c) => c.url.includes('/retail_store_system-gateway/versions?')));
  assert.ok(calls.some((c) => c.url.includes('glocalban/retail_store_system:pull')));
  assert.ok(calls.some((c) => c.url.includes('glocalban/retail_store_system-gateway:pull')));
});

test('403/missing PAT diagnostics are fail-closed and never leak secret values', async () => {
  const secretToken = 'ghp_super_secret_do_not_leak_12345';
  const excessReleases = ['v1.0.0', 'v2.0.0', 'v2.1.0', 'v2.2.0', 'v2.3.0', 'v2.4.0'].map((tag_name, i) => ({
    id: i + 1,
    tag_name,
    draft: false,
    prerelease: false,
    published_at: '2026-01-01T00:00:00Z',
  }));
  const applyEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_JOB: 'retain-releases',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
    GITHUB_TOKEN: 'ghs_default_workflow_token',
    RELEASE_TAG: 'v2.4.0',
    TESTED_SHA: 'e'.repeat(40),
    KEEP_STABLE_RELEASES: '3',
    PROTECT_MAJOR_ZERO_RELEASES: 'true',
  };

  // --apply with excess releases but missing GHCR_RETENTION_TOKEN fails closed before any DELETE
  let deletes = 0;
  await assert.rejects(
    cli(['--apply'], applyEnv, async (url, opts) => {
      if (opts.method === 'DELETE') deletes++;
      if (url.includes('/releases?')) return Response.json(excessReleases);
      throw new Error('Should not query packages when GHCR_RETENTION_TOKEN is absent in apply mode');
    }),
    (err) => {
      assert.match(err.message, /GHCR_RETENTION_TOKEN is required for --apply/);
      assert.match(err.message, /delete:packages/);
      assert.ok(!err.message.includes(applyEnv.GITHUB_TOKEN));
      return true;
    },
  );
  assert.equal(deletes, 0);

  // 403 on /users/ package versions reports token source and required scopes without leaking token
  await assert.rejects(
    cli(
      ['--dry-run'],
      {
        GITHUB_TOKEN: 'ghs_repo',
        GHCR_RETENTION_TOKEN: secretToken,
        KEEP_STABLE_RELEASES: '3',
      },
      async (url) => {
        if (url.includes('/releases?')) return Response.json(excessReleases);
        if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
        if (url.includes('/users/GlocalBan/packages/')) return new Response('', { status: 403 });
        return Response.json([]);
      },
    ),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.match(err.message, /GHCR_RETENTION_TOKEN/);
      assert.match(err.message, /read:packages/);
      assert.match(err.message, /Actions access/);
      assert.ok(!err.message.includes(secretToken));
      return true;
    },
  );

  // 403 on GHCR manifest inventory reports actor + token source without leaking token
  await assert.rejects(
    markChildren(
      [{ id: 1, name: 'sha256:' + 'f'.repeat(64), tags: ['2.4.0'] }],
      {
        GITHUB_ACTOR: 'github-actions[bot]',
        GHCR_RETENTION_USERNAME: 'GlocalBan',
        GHCR_RETENTION_TOKEN: secretToken,
      },
      'retail_store_system-gateway',
      async () => new Response('', { status: 403 }),
    ),
    (err) => {
      assert.match(err.message, /Manifest inventory HTTP 403/);
      assert.match(err.message, /GHCR_RETENTION_TOKEN/);
      assert.match(err.message, /actor=GlocalBan/);
      assert.ok(!err.message.includes(secretToken));
      return true;
    },
  );
});

test('apply mode safely skips <=3 rolling releases without PAT and enforces separated tokens when pruning', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const index = 'application/vnd.oci.image.index.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);

  // 1) <= 3 rolling releases without GHCR_RETENTION_TOKEN: warns and exits cleanly with 0 deletes
  const fewReleases = [
    { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2026-12-13T00:00:00Z' },
    { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2026-12-14T00:00:00Z' },
    { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2026-12-15T00:00:00Z' },
  ];
  let fewDeletes = 0;
  await cli(
    ['--apply'],
    {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'retain-releases',
      GITHUB_ACTOR: 'github-actions[bot]',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
      GITHUB_TOKEN: 'ghs_workflow_token',
      RELEASE_TAG: 'v2.2.0',
      TESTED_SHA: shaFor('c'),
      KEEP_STABLE_RELEASES: '3',
      PROTECT_MAJOR_ZERO_RELEASES: 'true',
    },
    async (url, opts) => {
      if (opts.method === 'DELETE') fewDeletes++;
      if (url.includes('/releases?')) return Response.json(fewReleases);
      throw new Error('Unexpected call when <=3 rolling releases: ' + url);
    },
  );
  assert.equal(fewDeletes, 0);

  // 2) > 3 rolling releases WITH GHCR_RETENTION_TOKEN + GHCR_RETENTION_USERNAME: prunes excess image & release, keeps milestones/children/tags
  const relList = [
    { id: 1, tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: '2025-01-01T00:00:00Z' },
    { id: 2, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z' },
    { id: 3, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z' },
    { id: 4, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z' },
    { id: 5, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z' },
    { id: 6, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z' },
  ];
  const shas = {
    'v1.0.0': shaFor('1'),
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };
  const mkVersions = (offset) => [
    { id: offset + 1, name: digest('1'), created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: ['1.0.0', 'sha-1111111'] } } },
    { id: offset + 2, name: digest('2'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
    { id: offset + 3, name: digest('3'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
    { id: offset + 4, name: digest('4'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
    { id: offset + 5, name: digest('5'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
    { id: offset + 6, name: digest('6'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
    { id: offset + 7, name: digest('7'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: [] } } },
  ];
  const state = {
    releases: relList.map((r) => ({ ...r })),
    retail_store_system: mkVersions(100),
    'retail_store_system-gateway': mkVersions(200),
  };
  const deleted = [];
  const request = async (url, opts) => {
    const method = opts.method || 'GET';
    assert.ok(!url.includes('/git/refs/tags'), 'Must never touch Git tags');
    if (url.startsWith('https://ghcr.io/token?')) {
      assert.equal(
        opts.headers.Authorization,
        'Basic ' + Buffer.from('GlocalBan:ghp_apply_pat').toString('base64'),
      );
      return Response.json({ token: 'ghcr_apply_bearer' });
    }
    if (url.startsWith('https://ghcr.io/v2/')) {
      if (url.endsWith(digest('6'))) {
        return Response.json({ mediaType: index, manifests: [{ mediaType: manifest, digest: digest('7') }] });
      }
      return Response.json({ mediaType: manifest });
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghs_apply_repo');
      return Response.json(state.releases);
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
      assert.equal(opts.headers.Authorization, 'Bearer ghs_apply_repo');
      const tagName = decodeURIComponent(url.split('/commits/')[1]);
      return Response.json({ sha: shas[tagName] });
    }
    const relMatch = url.match(/\/repos\/GlocalBan\/retail_store_system\/releases\/(\d+)$/);
    if (relMatch) {
      assert.equal(opts.headers.Authorization, 'Bearer ghs_apply_repo');
      const id = Number(relMatch[1]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'release', id });
        state.releases = state.releases.filter((r) => r.id !== id);
        return new Response(null, { status: 204 });
      }
      return Response.json(state.releases.find((r) => r.id === id));
    }
    const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
    if (pkgListMatch) {
      assert.equal(opts.headers.Authorization, 'Bearer ghp_apply_pat');
      return Response.json(state[pkgListMatch[1]]);
    }
    const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
    if (pkgItemMatch) {
      assert.equal(opts.headers.Authorization, 'Bearer ghp_apply_pat');
      const pkg = pkgItemMatch[1];
      const id = Number(pkgItemMatch[2]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'image', pkg, id });
        state[pkg] = state[pkg].filter((v) => v.id !== id);
        return new Response(null, { status: 204 });
      }
      return Response.json(state[pkg].find((v) => v.id === id));
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  await cli(
    ['--apply'],
    {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'retain-releases',
      GITHUB_ACTOR: 'github-actions[bot]',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
      GITHUB_TOKEN: 'ghs_apply_repo',
      GHCR_RETENTION_TOKEN: 'ghp_apply_pat',
      GHCR_RETENTION_USERNAME: 'GlocalBan',
      RELEASE_TAG: 'v2.4.0',
      TESTED_SHA: shaFor('6'),
      KEEP_STABLE_RELEASES: '3',
      PROTECT_MAJOR_ZERO_RELEASES: 'true',
    },
    request,
  );

  assert.deepEqual(deleted, [
    { kind: 'image', pkg: 'retail_store_system', id: 103 },
    { kind: 'image', pkg: 'retail_store_system-gateway', id: 203 },
    { kind: 'release', id: 3 },
  ]);
  // OCI child manifests (107, 207) and major milestones (1, 2) must remain untouched
  assert.ok(state.retail_store_system.some((v) => v.id === 107));
  assert.ok(state['retail_store_system-gateway'].some((v) => v.id === 207));
  assert.ok(state.releases.some((r) => r.tag_name === 'v1.0.0'));
  assert.ok(state.releases.some((r) => r.tag_name === 'v2.0.0'));
});

test('pg-cutover-runbook documents release sync, GHCR PAT permissions, and zero local paths', () => {
  const doc = fs.readFileSync('docs/pg-cutover-runbook.md', 'utf8');
  for (const needle of [
    'Create or sync GitHub Release',
    'GHCR_RETENTION_TOKEN',
    'read:packages',
    'delete:packages',
    'Actions access',
    'retail_store_system',
    'retail_store_system-gateway',
    'KEPT_RELEASE_DIGEST',
  ]) {
    assert.ok(doc.includes(needle), `Missing runbook section item: ${needle}`);
  }
  assert.doesNotMatch(doc, /[A-Za-z]:\\|\/Users\/|\/home\//);
});

test('RF22-AUD-01: kept release digests are separated by package and bare digests protect defensively', () => {
  assert.equal(typeof extractReleaseDigests, 'function');
  assert.equal(typeof collectProtectedReleaseDigests, 'function');

  const dErp = 'sha256:' + 'a'.repeat(64);
  const dGw = 'sha256:' + 'b'.repeat(64);
  const dManualErp = 'sha256:' + 'c'.repeat(64);
  const dManualGw = 'sha256:' + 'd'.repeat(64);
  const dBare = 'sha256:' + 'e'.repeat(64);
  const dPruned = 'sha256:' + 'f'.repeat(64);

  const markerBody = buildVerifiedImagesSection({
    repository: 'GlocalBan/retail_store_system',
    tag: 'v2.0.0',
    commitSha: '1'.repeat(40),
    erpDigest: dErp,
    gatewayDigest: dGw,
  });
  const parsedMarker = extractReleaseDigests(markerBody);
  assert.ok(parsedMarker.retail_store_system.has(dErp));
  assert.ok(!parsedMarker.retail_store_system.has(dGw), 'Gateway digest must not bleed into ERP');
  assert.ok(parsedMarker['retail_store_system-gateway'].has(dGw));
  assert.ok(!parsedMarker['retail_store_system-gateway'].has(dErp), 'ERP digest must not bleed into Gateway');

  const manualBody = [
    '## Manual Release Notes',
    `- ERP image: @${dManualErp}`,
    `- Supplier Gateway image: ${dManualGw}`,
    `- Extra pinned checksum: ${dBare}`,
  ].join('\n');
  const parsedManual = extractReleaseDigests(manualBody);
  assert.ok(parsedManual.retail_store_system.has(dManualErp));
  assert.ok(!parsedManual.retail_store_system.has(dManualGw));
  assert.ok(parsedManual['retail_store_system-gateway'].has(dManualGw));
  assert.ok(!parsedManual['retail_store_system-gateway'].has(dManualErp));
  assert.ok(parsedManual.retail_store_system.has(dBare));
  assert.ok(parsedManual['retail_store_system-gateway'].has(dBare));

  const rels = [
    { ...release('v2.0.0', 0), body: markerBody + '\n' + manualBody },
    { ...release('v2.1.0', 1), body: `ghcr.io/glocalban/retail_store_system@${dPruned}` },
    release('v2.2.0', 2),
    release('v2.3.0', 3),
    release('v2.4.0', 4),
  ];
  const erpVersions = [
    { id: 101, name: 'sha256:' + '1'.repeat(64), created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: ['2.0.0'] } } },
    { id: 102, name: 'sha256:' + '2'.repeat(64), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
    { id: 103, name: 'sha256:' + '3'.repeat(64), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.2.0'] } } },
    { id: 104, name: 'sha256:' + '4'.repeat(64), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.3.0'] } } },
    { id: 105, name: 'sha256:' + '5'.repeat(64), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.4.0'] } } },
    { id: 190, name: dErp, created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: [] } } },
    { id: 191, name: dGw, created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: [] } } },
    { id: 192, name: dBare, created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: [] } } },
    { id: 193, name: dPruned, created_at: '2025-01-01T00:00:00Z', metadata: { container: { tags: [] } } },
  ];
  const erpPlan = planPackage(rels, erpVersions, 3, 'retail_store_system');
  const byId = Object.fromEntries(erpPlan.map((x) => [x.id, x]));
  assert.equal(byId[190].reason, 'KEPT_RELEASE_DIGEST');
  assert.equal(byId[190].prune, false);
  assert.equal(byId[191].prune, true, 'Gateway-only digest must not protect ERP');
  assert.equal(byId[192].reason, 'KEPT_RELEASE_DIGEST');
  assert.equal(byId[192].prune, false);
  assert.equal(byId[193].prune, true, 'Digest only in pruned release v2.1.0 must not be protected');
});

test('RF22-AUD-01: kept milestone protects untagged >24h non-child ERP (199) and Gateway (299) in dry-run and apply', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);
  const erpPinned = digest('e');
  const gwPinned = digest('d');

  const scenarios = [
    {
      label: 'cd-verified-images',
      v200Body: buildVerifiedImagesSection({
        repository: 'GlocalBan/retail_store_system',
        tag: 'v2.0.0',
        commitSha: shaFor('2'),
        erpDigest: erpPinned,
        gatewayDigest: gwPinned,
      }),
    },
    {
      label: 'manual-notes',
      v200Body: [
        '## Milestone v2.0.0 (manual notes)',
        `- ERP pinned digest: \`ghcr.io/glocalban/retail_store_system@${erpPinned}\``,
        `- Gateway pinned digest: \`ghcr.io/glocalban/retail_store_system-gateway@${gwPinned}\``,
      ].join('\n'),
    },
  ];

  for (const { label, v200Body } of scenarios) {
    const shas = {
      'v2.0.0': shaFor('2'),
      'v2.2.0': shaFor('4'),
      'v2.3.0': shaFor('5'),
      'v2.4.0': shaFor('6'),
    };
    const mkState = () => ({
      releases: [
        { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z', body: v200Body },
        { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
        { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
        { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
        { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
      ],
      retail_store_system: [
        { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
        { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
        { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
        { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
        { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
        { id: 198, name: digest('9'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
        { id: 199, name: erpPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      ],
      'retail_store_system-gateway': [
        { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
        { id: 202, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
        { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
        { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
        { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
        { id: 298, name: digest('8'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
        { id: 299, name: gwPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      ],
    });

    const mkRequest = (state, deleted) => async (url, opts) => {
      const method = opts.method || 'GET';
      assert.ok(!url.includes('/git/refs/tags'), 'Must never touch Git tags');
      if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
      if (url.startsWith('https://ghcr.io/v2/')) return Response.json({ mediaType: manifest });
      if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(state.releases);
      if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
        const tagName = decodeURIComponent(url.split('/commits/')[1]);
        return Response.json({ sha: shas[tagName] });
      }
      const relMatch = url.match(/\/repos\/GlocalBan\/retail_store_system\/releases\/(\d+)$/);
      if (relMatch) {
        const id = Number(relMatch[1]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'release', id });
          state.releases = state.releases.filter((r) => r.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state.releases.find((r) => r.id === id));
      }
      const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
      if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
      const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
      if (pkgItemMatch) {
        const pkg = pkgItemMatch[1];
        const id = Number(pkgItemMatch[2]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'image', pkg, id });
          state[pkg] = state[pkg].filter((v) => v.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state[pkg].find((v) => v.id === id));
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    // 1) --dry-run check
    const dryLogs = [];
    const origLog = console.log;
    console.log = (line) => dryLogs.push(line);
    try {
      await cli(
        ['--dry-run'],
        {
          GITHUB_TOKEN: 'ghs_repo',
          GHCR_RETENTION_TOKEN: 'ghp_pat',
          GHCR_RETENTION_USERNAME: 'GlocalBan',
          KEEP_STABLE_RELEASES: '3',
          PROTECT_MAJOR_ZERO_RELEASES: 'true',
        },
        mkRequest(mkState(), []),
      );
    } finally {
      console.log = origLog;
    }
    const parsedLogs = dryLogs.map((l) => JSON.parse(l));
    const erp199 = parsedLogs.find((x) => x.kind === 'image' && x.package === 'retail_store_system' && x.id === 199);
    const gw299 = parsedLogs.find((x) => x.kind === 'image' && x.package === 'retail_store_system-gateway' && x.id === 299);
    const erp198 = parsedLogs.find((x) => x.kind === 'image' && x.package === 'retail_store_system' && x.id === 198);
    assert.equal(erp199?.action, 'KEPT', `${label}: ERP 199 must be KEPT in dry-run`);
    assert.equal(erp199?.reason, 'KEPT_RELEASE_DIGEST', `${label}: ERP 199 must report KEPT_RELEASE_DIGEST`);
    assert.equal(gw299?.action, 'KEPT', `${label}: Gateway 299 must be KEPT in dry-run`);
    assert.equal(gw299?.reason, 'KEPT_RELEASE_DIGEST', `${label}: Gateway 299 must report KEPT_RELEASE_DIGEST`);
    assert.equal(erp198?.action, 'WOULD_PRUNE', `${label}: unreferenced untagged ERP 198 must be WOULD_PRUNE`);

    // 2) --apply check
    const applyState = mkState();
    const deleted = [];
    await cli(
      ['--apply'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'retain-releases',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
        GITHUB_TOKEN: 'ghs_repo',
        GHCR_RETENTION_TOKEN: 'ghp_pat',
        GHCR_RETENTION_USERNAME: 'GlocalBan',
        RELEASE_TAG: 'v2.4.0',
        TESTED_SHA: shaFor('6'),
        KEEP_STABLE_RELEASES: '3',
        PROTECT_MAJOR_ZERO_RELEASES: 'true',
      },
      mkRequest(applyState, deleted),
    );
    assert.ok(!deleted.some((d) => d.kind === 'image' && (d.id === 199 || d.id === 299)), `${label}: 199 and 299 must never be deleted`);
    assert.ok(applyState.retail_store_system.some((v) => v.id === 199), `${label}: ERP 199 must remain`);
    assert.ok(applyState['retail_store_system-gateway'].some((v) => v.id === 299), `${label}: Gateway 299 must remain`);
    assert.deepEqual(deleted, [
      { kind: 'image', pkg: 'retail_store_system', id: 102 },
      { kind: 'image', pkg: 'retail_store_system', id: 198 },
      { kind: 'image', pkg: 'retail_store_system-gateway', id: 202 },
      { kind: 'image', pkg: 'retail_store_system-gateway', id: 298 },
      { kind: 'release', id: 2 },
    ]);
  }
});

test('RF22-AUD-01: protected release digest OCI multi-arch index also protects its OCI child manifests', async () => {
  const ociIndex = 'application/vnd.oci.image.index.v1+json';
  const dockerList = 'application/vnd.docker.distribution.manifest.list.v2+json';
  const ociManifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);

  const erpIndexDigest = digest('a');
  const erpAmd64 = digest('b');
  const erpArm64 = digest('c');
  const gwListDigest = digest('d');
  const gwNestedIndex = digest('e');
  const gwLeaf = digest('f');

  const v200Body = buildVerifiedImagesSection({
    repository: 'GlocalBan/retail_store_system',
    tag: 'v2.0.0',
    commitSha: shaFor('2'),
    erpDigest: erpIndexDigest,
    gatewayDigest: gwListDigest,
  });

  const shas = {
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };
  const state = {
    releases: [
      { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z', body: v200Body },
      { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
      { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
      { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
      { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
    ],
    retail_store_system: [
      { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
      { id: 199, name: erpIndexDigest, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      { id: 196, name: erpAmd64, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      { id: 197, name: erpArm64, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
    ],
    'retail_store_system-gateway': [
      { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 202, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
      { id: 299, name: gwListDigest, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      // Note: gwNestedIndex is NOT listed in versions, only gwLeaf is listed; markChildren must follow nested index
      { id: 295, name: gwLeaf, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
    ],
  };

  const deleted = [];
  const request = async (url, opts) => {
    const method = opts.method || 'GET';
    if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
    if (url.startsWith('https://ghcr.io/v2/')) {
      if (url.endsWith(erpIndexDigest)) {
        return Response.json({
          mediaType: ociIndex,
          manifests: [
            { mediaType: ociManifest, digest: erpAmd64 },
            { mediaType: ociManifest, digest: erpArm64 },
          ],
        });
      }
      if (url.endsWith(gwListDigest)) {
        return Response.json({
          mediaType: dockerList,
          manifests: [{ mediaType: ociIndex, digest: gwNestedIndex }],
        });
      }
      if (url.endsWith(gwNestedIndex)) {
        return Response.json({
          mediaType: ociIndex,
          manifests: [{ mediaType: ociManifest, digest: gwLeaf }],
        });
      }
      return Response.json({ mediaType: ociManifest });
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(state.releases);
    if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
      const tagName = decodeURIComponent(url.split('/commits/')[1]);
      return Response.json({ sha: shas[tagName] });
    }
    const relMatch = url.match(/\/repos\/GlocalBan\/retail_store_system\/releases\/(\d+)$/);
    if (relMatch) {
      const id = Number(relMatch[1]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'release', id });
        state.releases = state.releases.filter((r) => r.id !== id);
        return new Response(null, { status: 204 });
      }
      return Response.json(state.releases.find((r) => r.id === id));
    }
    const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
    if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
    const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
    if (pkgItemMatch) {
      const pkg = pkgItemMatch[1];
      const id = Number(pkgItemMatch[2]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'image', pkg, id });
        state[pkg] = state[pkg].filter((v) => v.id !== id);
        return new Response(null, { status: 204 });
      }
      return Response.json(state[pkg].find((v) => v.id === id));
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  await cli(
    ['--apply'],
    {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'retain-releases',
      GITHUB_ACTOR: 'github-actions[bot]',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
      GITHUB_TOKEN: 'ghs_repo',
      GHCR_RETENTION_TOKEN: 'ghp_pat',
      GHCR_RETENTION_USERNAME: 'GlocalBan',
      RELEASE_TAG: 'v2.4.0',
      TESTED_SHA: shaFor('6'),
      KEEP_STABLE_RELEASES: '3',
      PROTECT_MAJOR_ZERO_RELEASES: 'true',
    },
    request,
  );

  assert.deepEqual(deleted, [
    { kind: 'image', pkg: 'retail_store_system', id: 102 },
    { kind: 'image', pkg: 'retail_store_system-gateway', id: 202 },
    { kind: 'release', id: 2 },
  ]);
  for (const id of [199, 196, 197]) {
    assert.ok(state.retail_store_system.some((v) => v.id === id), `ERP ${id} must remain`);
  }
  for (const id of [299, 295]) {
    assert.ok(state['retail_store_system-gateway'].some((v) => v.id === id), `Gateway ${id} must remain`);
  }
});

test('RF22-AUD-01: pre-delete guard re-verifies live release bodies and aborts before DELETE', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);
  const erp199Digest = digest('e');

  const shas = {
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };
  let releaseListCalls = 0;
  const state = {
    releases: [
      { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z', body: '' },
      { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
      { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
      { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
      { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
    ],
    retail_store_system: [
      { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 199, name: erp199Digest, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
    ],
    'retail_store_system-gateway': [
      { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
    ],
  };

  const deleted = [];
  const request = async (url, opts) => {
    const method = opts.method || 'GET';
    if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
    if (url.startsWith('https://ghcr.io/v2/')) return Response.json({ mediaType: manifest });
    if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
      releaseListCalls++;
      // Simulate v2.0.0 release body being edited right before pre-delete check to pin erp199Digest
      if (releaseListCalls >= 2) {
        return Response.json(
          state.releases.map((r) =>
            r.id === 1
              ? { ...r, body: `Pinned ERP: ghcr.io/glocalban/retail_store_system@${erp199Digest}` }
              : r,
          ),
        );
      }
      return Response.json(state.releases);
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
      const tagName = decodeURIComponent(url.split('/commits/')[1]);
      return Response.json({ sha: shas[tagName] });
    }
    const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
    if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
    const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
    if (pkgItemMatch) {
      const pkg = pkgItemMatch[1];
      const id = Number(pkgItemMatch[2]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'image', pkg, id });
        return new Response(null, { status: 204 });
      }
      return Response.json(state[pkg].find((v) => v.id === id));
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  await assert.rejects(
    cli(
      ['--apply'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'retain-releases',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
        GITHUB_TOKEN: 'ghs_repo',
        GHCR_RETENTION_TOKEN: 'ghp_pat',
        GHCR_RETENTION_USERNAME: 'GlocalBan',
        RELEASE_TAG: 'v2.4.0',
        TESTED_SHA: shaFor('6'),
        KEEP_STABLE_RELEASES: '3',
        PROTECT_MAJOR_ZERO_RELEASES: 'true',
      },
      request,
    ),
    /Protected release digest cannot be deleted/,
  );
  assert.deepEqual(deleted, [], 'Pre-delete guard must abort with 0 DELETE calls');
});

test('RF22-AUD-01-R2: extractReleaseDigests handles after-labels, before-labels, reversed order and ambiguous multi-digest lines', () => {
  const dA = 'sha256:' + 'a'.repeat(64);
  const dB = 'sha256:' + 'b'.repeat(64);

  // 1) Codex exact fixture: after-labels separated by '/'
  const afterSlash = extractReleaseDigests(`Rollback: @${dA} (ERP) / @${dB} (Gateway)`);
  assert.ok(afterSlash.retail_store_system.has(dA), 'ERP digest A must be protected in ERP');
  assert.ok(!afterSlash.retail_store_system.has(dB), 'Gateway digest B must not bleed into ERP');
  assert.ok(afterSlash['retail_store_system-gateway'].has(dB), 'Gateway digest B must be protected in Gateway');
  assert.ok(!afterSlash['retail_store_system-gateway'].has(dA), 'ERP digest A must not bleed into Gateway');

  // 2) Reversed order with after-labels
  const reversed = extractReleaseDigests(`@${dB} (Gateway) / @${dA} (ERP)`);
  assert.ok(reversed['retail_store_system-gateway'].has(dB));
  assert.ok(!reversed['retail_store_system-gateway'].has(dA));
  assert.ok(reversed.retail_store_system.has(dA));
  assert.ok(!reversed.retail_store_system.has(dB));

  // 3) Before-labels on one line separated by ','
  const beforeComma = extractReleaseDigests(`ERP: ${dA}, Gateway: ${dB}`);
  assert.ok(beforeComma.retail_store_system.has(dA));
  assert.ok(!beforeComma.retail_store_system.has(dB));
  assert.ok(beforeComma['retail_store_system-gateway'].has(dB));
  assert.ok(!beforeComma['retail_store_system-gateway'].has(dA));

  // 4) Other separators (|, ;, and, &)
  for (const sep of [' | ', '; ', ' and ', ' & ']) {
    const parsed = extractReleaseDigests(`Rollback: @${dA} (ERP)${sep}@${dB} (Supplier Gateway)`);
    assert.ok(parsed.retail_store_system.has(dA), `sep=${sep}: ERP A`);
    assert.ok(parsed['retail_store_system-gateway'].has(dB), `sep=${sep}: Gateway B`);
    assert.ok(!parsed.retail_store_system.has(dB), `sep=${sep}: no bleed B->ERP`);
    assert.ok(!parsed['retail_store_system-gateway'].has(dA), `sep=${sep}: no bleed A->Gateway`);
  }

  // 5) Ambiguous multi-digest line: fail-safe protects BOTH digests in BOTH packages
  const ambiguous = extractReleaseDigests(`Rollback ERP/Gateway: @${dA} @${dB}`);
  assert.ok(ambiguous.retail_store_system.has(dA));
  assert.ok(ambiguous['retail_store_system-gateway'].has(dA));
  assert.ok(ambiguous.retail_store_system.has(dB));
  assert.ok(ambiguous['retail_store_system-gateway'].has(dB));
  assert.ok(ambiguous.bare.has(dA));
  assert.ok(ambiguous.bare.has(dB));

  // 6) Space-separated parenthesized after-labels without slash
  const spaceParens = extractReleaseDigests(`Rollback: @${dA} (ERP) @${dB} (Gateway)`);
  assert.ok(spaceParens.retail_store_system.has(dA));
  assert.ok(spaceParens['retail_store_system-gateway'].has(dB));

  // 7) Space-separated unanchored middle label -> fail-safe protects both digests in both packages
  const unanchored = extractReleaseDigests(`@${dA} Gateway @${dB}`);
  assert.ok(unanchored.retail_store_system.has(dA));
  assert.ok(unanchored['retail_store_system-gateway'].has(dA));
  assert.ok(unanchored.retail_store_system.has(dB));
  assert.ok(unanchored['retail_store_system-gateway'].has(dB));

  // 8) Attached registry/package prefix mixed with bare/labeled digest on same line
  const mixedAttached = extractReleaseDigests(
    `Rollback: @${dA} / ghcr.io/glocalban/retail_store_system-gateway@${dB}`,
  );
  assert.ok(mixedAttached.retail_store_system.has(dA));
  assert.ok(mixedAttached['retail_store_system-gateway'].has(dA));
  assert.ok(mixedAttached['retail_store_system-gateway'].has(dB));
  assert.ok(!mixedAttached.retail_store_system.has(dB));
});

test('RF22-AUD-01-R2: multi-digest same-line release notes protect ERP (199) and Gateway (299) in both --dry-run and --apply with 0 image DELETEs', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);
  const erpPinned = digest('a');
  const gwPinned = digest('b');

  const scenarios = [
    {
      label: 'codex-after-labels-slash',
      v200Body: `Rollback: @${erpPinned} (ERP) / @${gwPinned} (Gateway)`,
    },
    {
      label: 'reversed-after-labels-slash',
      v200Body: `@${gwPinned} (Gateway) / @${erpPinned} (ERP)`,
    },
    {
      label: 'before-labels-comma',
      v200Body: `ERP: ${erpPinned}, Gateway: ${gwPinned}`,
    },
    {
      label: 'ambiguous-multi-digest-line',
      v200Body: `Rollback ERP/Gateway: @${erpPinned} @${gwPinned}`,
    },
  ];

  const shas = {
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };

  for (const { label, v200Body } of scenarios) {
    const mkState = () => ({
      releases: [
        { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z', body: v200Body },
        { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
        { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
        { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
        { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
      ],
      retail_store_system: [
        { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
        { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0', 'archive-pin'] } } },
        { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
        { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
        { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
        { id: 199, name: erpPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      ],
      'retail_store_system-gateway': [
        { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
        { id: 202, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0', 'archive-pin'] } } },
        { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
        { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
        { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
        { id: 299, name: gwPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
      ],
    });

    const mkRequest = (state, deleted) => async (url, opts) => {
      const method = opts.method || 'GET';
      assert.ok(!url.includes('/git/refs/tags'), 'Must never touch Git tags');
      if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
      if (url.startsWith('https://ghcr.io/v2/')) return Response.json({ mediaType: manifest });
      if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(state.releases);
      if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
        const tagName = decodeURIComponent(url.split('/commits/')[1]);
        return Response.json({ sha: shas[tagName] });
      }
      const relMatch = url.match(/\/repos\/GlocalBan\/retail_store_system\/releases\/(\d+)$/);
      if (relMatch) {
        const id = Number(relMatch[1]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'release', id });
          state.releases = state.releases.filter((r) => r.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state.releases.find((r) => r.id === id));
      }
      const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
      if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
      const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
      if (pkgItemMatch) {
        const pkg = pkgItemMatch[1];
        const id = Number(pkgItemMatch[2]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'image', pkg, id });
          state[pkg] = state[pkg].filter((v) => v.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state[pkg].find((v) => v.id === id));
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    // 1) --dry-run check
    const dryLogs = [];
    const origLog = console.log;
    console.log = (line) => dryLogs.push(line);
    try {
      await cli(
        ['--dry-run'],
        {
          GITHUB_TOKEN: 'ghs_repo',
          GHCR_RETENTION_TOKEN: 'ghp_pat',
          GHCR_RETENTION_USERNAME: 'GlocalBan',
          KEEP_STABLE_RELEASES: '3',
          PROTECT_MAJOR_ZERO_RELEASES: 'true',
        },
        mkRequest(mkState(), []),
      );
    } finally {
      console.log = origLog;
    }
    const parsedLogs = dryLogs.map((l) => JSON.parse(l));
    const erp199 = parsedLogs.find((x) => x.kind === 'image' && x.package === 'retail_store_system' && x.id === 199);
    const gw299 = parsedLogs.find((x) => x.kind === 'image' && x.package === 'retail_store_system-gateway' && x.id === 299);
    assert.equal(erp199?.action, 'KEPT', `${label}: ERP 199 must be KEPT in dry-run`);
    assert.equal(erp199?.reason, 'KEPT_RELEASE_DIGEST', `${label}: ERP 199 must report KEPT_RELEASE_DIGEST`);
    assert.equal(gw299?.action, 'KEPT', `${label}: Gateway 299 must be KEPT in dry-run`);
    assert.equal(gw299?.reason, 'KEPT_RELEASE_DIGEST', `${label}: Gateway 299 must report KEPT_RELEASE_DIGEST`);

    // 2) --apply check
    const applyState = mkState();
    const deleted = [];
    await cli(
      ['--apply'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'retain-releases',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
        GITHUB_TOKEN: 'ghs_repo',
        GHCR_RETENTION_TOKEN: 'ghp_pat',
        GHCR_RETENTION_USERNAME: 'GlocalBan',
        RELEASE_TAG: 'v2.4.0',
        TESTED_SHA: shaFor('6'),
        KEEP_STABLE_RELEASES: '3',
        PROTECT_MAJOR_ZERO_RELEASES: 'true',
      },
      mkRequest(applyState, deleted),
    );
    const deletedImages = deleted.filter((d) => d.kind === 'image');
    assert.deepEqual(deletedImages, [], `${label}: 0 image DELETE calls allowed`);
    assert.ok(applyState.retail_store_system.some((v) => v.id === 199), `${label}: ERP 199 must remain`);
    assert.ok(applyState['retail_store_system-gateway'].some((v) => v.id === 299), `${label}: Gateway 299 must remain`);
    assert.deepEqual(deleted, [{ kind: 'release', id: 2 }], `${label}: only excess release v2.1.0 is pruned`);
  }
});

test('RF22-AUD-01-R2: pre-delete guard uses hardened after-label extraction and aborts before deleting Gateway 299', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);
  const erpPinned = digest('a');
  const gwPinned = digest('b');

  const shas = {
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };
  let releaseListCalls = 0;
  const state = {
    releases: [
      { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2025-02-01T00:00:00Z', body: '' },
      { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
      { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
      { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
      { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
    ],
    retail_store_system: [
      { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0', 'archive-pin'] } } },
      { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
    ],
    'retail_store_system-gateway': [
      { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 202, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0', 'archive-pin'] } } },
      { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
      { id: 299, name: gwPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
    ],
  };

  const deleted = [];
  const request = async (url, opts) => {
    const method = opts.method || 'GET';
    if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
    if (url.startsWith('https://ghcr.io/v2/')) return Response.json({ mediaType: manifest });
    if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
      releaseListCalls++;
      if (releaseListCalls >= 2) {
        return Response.json(
          state.releases.map((r) =>
            r.id === 1
              ? { ...r, body: `Rollback: @${erpPinned} (ERP) / @${gwPinned} (Gateway)` }
              : r,
          ),
        );
      }
      return Response.json(state.releases);
    }
    if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
      const tagName = decodeURIComponent(url.split('/commits/')[1]);
      return Response.json({ sha: shas[tagName] });
    }
    const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
    if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
    const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
    if (pkgItemMatch) {
      const pkg = pkgItemMatch[1];
      const id = Number(pkgItemMatch[2]);
      if (method === 'DELETE') {
        deleted.push({ kind: 'image', pkg, id });
        return new Response(null, { status: 204 });
      }
      return Response.json(state[pkg].find((v) => v.id === id));
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  await assert.rejects(
    cli(
      ['--apply'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'retain-releases',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
        GITHUB_TOKEN: 'ghs_repo',
        GHCR_RETENTION_TOKEN: 'ghp_pat',
        GHCR_RETENTION_USERNAME: 'GlocalBan',
        RELEASE_TAG: 'v2.4.0',
        TESTED_SHA: shaFor('6'),
        KEEP_STABLE_RELEASES: '3',
        PROTECT_MAJOR_ZERO_RELEASES: 'true',
      },
      request,
    ),
    /Protected release digest cannot be deleted/,
  );
  assert.deepEqual(deleted, [], 'Pre-delete guard must abort with 0 DELETE calls');
});

test('RF221-REL-01: --apply retries on eventual-consistency lag (<=3 rolling releases) and confirms without skipping silently', async () => {
  const shaFor = (ch) => ch.repeat(40);
  const baseReleases = [
    { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2026-12-13T00:00:00Z' },
    { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2026-12-14T00:00:00Z' },
    { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2026-12-25T16:44:49Z' },
  ];
  const withNewRelease = [
    ...baseReleases,
    { id: 4, tag_name: 'v2.2.1', draft: false, prerelease: false, published_at: '2026-12-25T18:40:03Z' },
  ];

  let listCalls = 0;
  let deletes = 0;
  const delays = [];
  const logs = [];
  const origLog = console.log;
  console.log = (line) => logs.push(line);
  try {
    await cli(
      ['--apply'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'retain-releases',
        GITHUB_ACTOR: 'github-actions[bot]',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
        GITHUB_TOKEN: 'ghs_repo',
        RELEASE_TAG: 'v2.2.1',
        TESTED_SHA: shaFor('d'),
        KEEP_STABLE_RELEASES: '3',
        PROTECT_MAJOR_ZERO_RELEASES: 'true',
      },
      async (url, opts) => {
        if (opts.method === 'DELETE') deletes++;
        if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
          listCalls++;
          return Response.json(listCalls < 3 ? baseReleases : withNewRelease);
        }
        throw new Error(`Unexpected call: ${opts.method || 'GET'} ${url}`);
      },
      { sleep: async (ms) => delays.push(ms) },
    );
  } finally {
    console.log = origLog;
  }

  assert.equal(listCalls, 3);
  assert.deepEqual(delays, [2000, 4000]);
  assert.equal(deletes, 0);
  assert.ok(!logs.some((l) => l.includes('KEPT: no published stable release for this tag')));
  assert.ok(logs.some((l) => l.includes('KEPT: all images (no excess stable releases)')));
  const events = logs.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.action === 'RELEASE_CONFIRM_RETRY').length, 2);
  const confirmed = events.find((e) => e.action === 'RELEASE_CONFIRMED');
  assert.equal(confirmed?.tag, 'v2.2.1');
  assert.equal(confirmed?.attempt, 3);
  assert.equal(confirmed?.id, 4);
});

test('RF221-REL-01: --apply retries on eventual-consistency lag with excess rolling releases and prunes safely', async () => {
  const manifest = 'application/vnd.oci.image.manifest.v1+json';
  const digest = (ch) => 'sha256:' + ch.repeat(64);
  const shaFor = (ch) => ch.repeat(40);
  const erpPinned = digest('a');
  const gwPinned = digest('b');
  const shas = {
    'v2.0.0': shaFor('2'),
    'v2.2.0': shaFor('4'),
    'v2.3.0': shaFor('5'),
    'v2.4.0': shaFor('6'),
  };

  const state = {
    releases: [
      {
        id: 1,
        tag_name: 'v2.0.0',
        draft: false,
        prerelease: false,
        published_at: '2025-02-01T00:00:00Z',
        body: `ERP @${erpPinned} | Gateway @${gwPinned}`,
      },
      { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2025-03-01T00:00:00Z', body: '' },
      { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2025-04-01T00:00:00Z', body: '' },
      { id: 4, tag_name: 'v2.3.0', draft: false, prerelease: false, published_at: '2025-05-01T00:00:00Z', body: '' },
      { id: 5, tag_name: 'v2.4.0', draft: false, prerelease: false, published_at: '2025-06-01T00:00:00Z', body: '' },
    ],
    retail_store_system: [
      { id: 101, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 102, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      { id: 103, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 104, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 105, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
      { id: 199, name: erpPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
    ],
    'retail_store_system-gateway': [
      { id: 201, name: digest('1'), created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: ['2.0.0', 'sha-2222222'] } } },
      { id: 202, name: digest('2'), created_at: '2025-03-01T00:00:00Z', metadata: { container: { tags: ['2.1.0'] } } },
      { id: 203, name: digest('3'), created_at: '2025-04-01T00:00:00Z', metadata: { container: { tags: ['2.2.0', 'sha-4444444'] } } },
      { id: 204, name: digest('4'), created_at: '2025-05-01T00:00:00Z', metadata: { container: { tags: ['2.3.0', 'sha-5555555'] } } },
      { id: 205, name: digest('5'), created_at: '2025-06-01T00:00:00Z', metadata: { container: { tags: ['2.4.0', 'sha-6666666'] } } },
      { id: 299, name: gwPinned, created_at: '2025-02-01T00:00:00Z', metadata: { container: { tags: [] } } },
    ],
  };

  let listCalls = 0;
  const delays = [];
  const deleted = [];
  await cli(
    ['--apply'],
    {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'retain-releases',
      GITHUB_ACTOR: 'github-actions[bot]',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
      GITHUB_TOKEN: 'ghs_repo',
      GHCR_RETENTION_TOKEN: 'ghp_pat',
      GHCR_RETENTION_USERNAME: 'GlocalBan',
      RELEASE_TAG: 'v2.4.0',
      TESTED_SHA: shaFor('6'),
      KEEP_STABLE_RELEASES: '3',
      PROTECT_MAJOR_ZERO_RELEASES: 'true',
      RELEASE_CONFIRM_MAX_ATTEMPTS: '4',
      RELEASE_CONFIRM_DELAY_MS: '50',
    },
    async (url, opts) => {
      const method = opts.method || 'GET';
      if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'ghcr_tok' });
      if (url.startsWith('https://ghcr.io/v2/')) return Response.json({ mediaType: manifest });
      if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) {
        listCalls++;
        if (listCalls === 1) return Response.json(state.releases.filter((r) => r.tag_name !== 'v2.4.0'));
        return Response.json(state.releases);
      }
      if (url.includes('/repos/GlocalBan/retail_store_system/commits/')) {
        const tagName = decodeURIComponent(url.split('/commits/')[1]);
        return Response.json({ sha: shas[tagName] });
      }
      const relMatch = url.match(/\/repos\/GlocalBan\/retail_store_system\/releases\/(\d+)$/);
      if (relMatch) {
        const id = Number(relMatch[1]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'release', id });
          state.releases = state.releases.filter((r) => r.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state.releases.find((r) => r.id === id));
      }
      const pkgListMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\?/);
      if (pkgListMatch) return Response.json(state[pkgListMatch[1]]);
      const pkgItemMatch = url.match(/\/users\/GlocalBan\/packages\/container\/([^/]+)\/versions\/(\d+)$/);
      if (pkgItemMatch) {
        const pkg = pkgItemMatch[1];
        const id = Number(pkgItemMatch[2]);
        if (method === 'DELETE') {
          deleted.push({ kind: 'image', pkg, id });
          state[pkg] = state[pkg].filter((v) => v.id !== id);
          return new Response(null, { status: 204 });
        }
        return Response.json(state[pkg].find((v) => v.id === id));
      }
      throw new Error(`Unexpected ${method} ${url}`);
    },
    { sleep: async (ms) => delays.push(ms) },
  );

  assert.deepEqual(delays, [50]);
  assert.deepEqual(deleted, [
    { kind: 'image', pkg: 'retail_store_system', id: 102 },
    { kind: 'image', pkg: 'retail_store_system-gateway', id: 202 },
    { kind: 'release', id: 2 },
  ]);
  assert.ok(state.retail_store_system.some((v) => v.id === 199));
  assert.ok(state['retail_store_system-gateway'].some((v) => v.id === 299));
  assert.ok(state.releases.some((r) => r.tag_name === 'v2.0.0'));
  assert.ok(state.releases.some((r) => r.tag_name === 'v2.2.0'));
  assert.ok(state.releases.some((r) => r.tag_name === 'v2.3.0'));
  assert.ok(state.releases.some((r) => r.tag_name === 'v2.4.0'));
});

test('RF221-REL-01: exhausted retries fail closed for missing, draft, prerelease and required dry-run with 0 deletes', async () => {
  const shaFor = (ch) => ch.repeat(40);
  const stableRows = [
    { id: 1, tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: '2026-12-13T00:00:00Z' },
    { id: 2, tag_name: 'v2.1.0', draft: false, prerelease: false, published_at: '2026-12-14T00:00:00Z' },
    { id: 3, tag_name: 'v2.2.0', draft: false, prerelease: false, published_at: '2026-12-25T16:44:49Z' },
  ];
  const applyBaseEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_JOB: 'retain-releases',
    GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'GlocalBan/retail_store_system',
    GITHUB_TOKEN: 'ghs_repo',
    RELEASE_TAG: 'v2.2.1',
    TESTED_SHA: shaFor('d'),
    KEEP_STABLE_RELEASES: '3',
    PROTECT_MAJOR_ZERO_RELEASES: 'true',
    RELEASE_CONFIRM_MAX_ATTEMPTS: '3',
    RELEASE_CONFIRM_DELAY_MS: '100',
  };

  const cases = [
    {
      label: 'missing',
      rows: stableRows,
      pattern: /Published stable release for v2\.2\.1 not confirmed after 3 attempt\(s\) \(not present/,
      checkEvent: (e) => e.foundId === null && e.foundDraft === false && e.foundPrerelease === false,
    },
    {
      label: 'draft',
      rows: [...stableRows, { id: 44, tag_name: 'v2.2.1', draft: true, prerelease: false, published_at: null }],
      pattern: /found draft release id=44/,
      checkEvent: (e) => e.foundId === 44 && e.foundDraft === true && e.foundPrerelease === false,
    },
    {
      label: 'prerelease',
      rows: [...stableRows, { id: 45, tag_name: 'v2.2.1', draft: false, prerelease: true, published_at: '2026-12-25T18:40:00Z' }],
      pattern: /found prerelease id=45/,
      checkEvent: (e) => e.foundId === 45 && e.foundDraft === false && e.foundPrerelease === true,
    },
  ];

  for (const c of cases) {
    const delays = [];
    const logs = [];
    let deletes = 0;
    let packageCalls = 0;
    const origLog = console.log;
    console.log = (line) => logs.push(line);
    try {
      await assert.rejects(
        cli(
          ['--apply'],
          applyBaseEnv,
          async (url, opts) => {
            if (opts.method === 'DELETE') deletes++;
            if (url.includes('/packages/')) packageCalls++;
            if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(c.rows);
            throw new Error(`Unexpected call (${c.label}): ${url}`);
          },
          { sleep: async (ms) => delays.push(ms) },
        ),
        c.pattern,
      );
    } finally {
      console.log = origLog;
    }
    assert.deepEqual(delays, [100, 200], c.label);
    assert.equal(deletes, 0, c.label);
    assert.equal(packageCalls, 0, c.label);
    const notConfirmed = logs
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l))
      .find((e) => e.action === 'RELEASE_NOT_CONFIRMED');
    assert.ok(notConfirmed && c.checkEvent(notConfirmed), `${c.label}: expected RELEASE_NOT_CONFIRMED metadata`);
  }

  // --dry-run with REQUIRE_PUBLISHED_RELEASE=true retries and fails closed when unconfirmed
  const dryDelays = [];
  await assert.rejects(
    cli(
      ['--dry-run'],
      {
        GITHUB_TOKEN: 'ghs_repo',
        RELEASE_TAG: 'v2.2.1',
        REQUIRE_PUBLISHED_RELEASE: 'true',
        RELEASE_CONFIRM_MAX_ATTEMPTS: '2',
        RELEASE_CONFIRM_DELAY_MS: '25',
      },
      async (url) => {
        if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(stableRows);
        throw new Error(`Unexpected dry-run call: ${url}`);
      },
      { sleep: async (ms) => dryDelays.push(ms) },
    ),
    /Published stable release for v2\.2\.1 not confirmed after 2 attempt\(s\)/,
  );
  assert.deepEqual(dryDelays, [25]);

  // --dry-run with REQUIRE_PUBLISHED_RELEASE=true requires valid stable RELEASE_TAG
  await assert.rejects(
    cli(
      ['--dry-run'],
      { GITHUB_TOKEN: 'ghs_repo', REQUIRE_PUBLISHED_RELEASE: 'true' },
      async () => {
        throw new Error('Should not call API without valid RELEASE_TAG');
      },
    ),
    /RELEASE_TAG must be a stable vX\.Y\.Z tag when REQUIRE_PUBLISHED_RELEASE=true/,
  );

  // --dry-run without REQUIRE_PUBLISHED_RELEASE still works without RELEASE_TAG
  await cli(
    ['--dry-run'],
    { GITHUB_TOKEN: 'ghs_repo' },
    async (url) => {
      if (url.includes('/repos/GlocalBan/retail_store_system/releases?')) return Response.json(stableRows);
      if (url.includes('/commits/')) return Response.json({ sha: shaFor('a') });
      if (url.includes('/packages/')) return Response.json([]);
      throw new Error(`Unexpected default dry-run call: ${url}`);
    },
  );
});

test('RF221-REL-01: invalid retry env bounds fail closed before any API call', async () => {
  const noFetch = async () => {
    throw new Error('Must not call API when retry env bounds are invalid');
  };
  for (const bad of ['0', '11', 'abc']) {
    await assert.rejects(
      cli(['--dry-run'], { GITHUB_TOKEN: 'ghs_repo', RELEASE_CONFIRM_MAX_ATTEMPTS: bad }, noFetch),
      /RELEASE_CONFIRM_MAX_ATTEMPTS must be an integer between 1 and 10/,
    );
  }
  for (const bad of ['-1', '20000']) {
    await assert.rejects(
      cli(['--dry-run'], { GITHUB_TOKEN: 'ghs_repo', RELEASE_CONFIRM_DELAY_MS: bad }, noFetch),
      /RELEASE_CONFIRM_DELAY_MS must be an integer between 0 and 15000/,
    );
  }
});
