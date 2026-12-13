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
  const job = parse(fs.readFileSync('.github/workflows/cd.yml', 'utf8')).jobs['retain-releases'];
  assert.deepEqual(job.needs, ['publish']);
  for (const clause of [
    "needs.publish.result == 'success'",
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "startsWith(inputs.release_tag, 'v')",
  ])
    assert.ok(job.if.includes(clause));
  const last = job.steps.at(-1);
  assert.equal(last.env.KEEP_STABLE_RELEASES, '3');
  assert.equal(last.env.PROTECT_MAJOR_ZERO_RELEASES, 'true');
  assert.ok(
    last.run.includes('github-actions[bot]') &&
      last.run.includes('--dry-run') &&
      last.run.includes('--apply'),
  );
});
