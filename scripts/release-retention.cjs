'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { packages, recordedImages, pinnedDigests } = require('./record-release.cjs');

function windowSize(value = 3) {
  const n = Number(value);
  assert.ok(
    /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(n) && n >= 3,
    'KEEP_STABLE_RELEASES must be an integer >= 3',
  );
  return n;
}

function parseStable(tag) {
  const m = typeof tag === 'string' && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
  return m ? m.slice(1).map(BigInt) : null;
}

function descending(a, b) {
  const left = parseStable(a),
    right = parseStable(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? -1 : 1;
  }
  return 0;
}

function stable(r) {
  return !r.draft && !r.prerelease && r.published_at !== null && parseStable(r.tag_name);
}
function isInitialMajorMilestone(r) {
  return Boolean(stable(r) && /^v?[1-9]\d*\.0\.0$/.test(r.tag_name));
}

function planReleases(releases, keep = 3) {
  keep = windowSize(keep);
  const rolling = [
    ...new Set(
      releases
        .filter((r) => stable(r) && !isInitialMajorMilestone(r))
        .map((r) => r.tag_name.replace(/^v/, '')),
    ),
  ].sort(descending);
  return releases.map((r) => {
    const slot = rolling.indexOf(r.tag_name.replace(/^v/, ''));
    const reason = !stable(r)
      ? 'KEPT_OUT_OF_SCOPE'
      : isInitialMajorMilestone(r)
        ? 'KEPT_MAJOR_MILESTONE'
        : slot < keep
          ? 'KEPT_ROLLING_TOP_' + keep
          : 'PRUNE_EXCESS_STABLE';
    return { id: r.id, tag: r.tag_name, reason, prune: reason === 'PRUNE_EXCESS_STABLE' };
  });
}

const shaTag = /^sha-[a-f0-9]{7,40}$/;
function tagsOf(v) {
  const tags = v.metadata?.container?.tags ?? v.tags;
  assert.ok(
    Array.isArray(tags) && tags.every((t) => typeof t === 'string'),
    'Missing container tags',
  );
  return tags;
}

function planRetention(releases, versions, keep = 3) {
  const decisions = planReleases(releases, keep);
  const protectedTags = new Set(['latest']);
  const obsolete = new Set();
  const addSha = (sha) => {
    if (/^[a-f0-9]{7,40}$/.test(sha)) {
      for (let n = 7; n <= sha.length; n++) protectedTags.add('sha-' + sha.slice(0, n));
    }
  };
  decisions.forEach(({ tag, prune }, i) => {
    const release = releases[i];
    const version = tag.replace(/^v/, '');
    if (prune) {
      obsolete.add(tag);
      obsolete.add(version);
      obsolete.add('v' + version);
      return;
    }
    protectedTags.add(tag);
    protectedTags.add(version);
    protectedTags.add('v' + version);
    if (parseStable(tag)) {
      const [major, minor] = version.split('.');
      for (const prefix of ['', 'v']) {
        protectedTags.add(prefix + major);
        protectedTags.add(prefix + major + '.' + minor);
      }
    }
    addSha(release.sha ?? release.target_commitish);
  });
  // Keep the two newest SHA builds, and two independent main builds even
  // when release aliases occupy the newest positions.
  const builds = versions.filter((v) => tagsOf(v).some((t) => shaTag.test(t)));
  for (const v of builds)
    assert.ok(Number.isFinite(Date.parse(v.created_at)), 'Missing build time');
  builds.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  const main = builds.filter((v) => !tagsOf(v).some(parseStable) || tagsOf(v).includes('latest'));
  const recent = new Set([...builds.slice(0, 2), ...main.slice(0, 2)]);
  const excess = decisions.some((r) => r.prune);
  const images = versions.map((v) => {
    const tags = tagsOf(v);
    const reason = tags.includes('latest')
      ? 'KEPT_LATEST'
      : tags.some((t) => protectedTags.has(t) || /^v?[1-9]\d*\.0\.0$/.test(t))
        ? 'KEPT_RELEASE'
        : recent.has(v)
          ? 'KEPT_MAIN_SHA'
          : !excess
            ? 'KEPT_NO_EXCESS'
            : v.recentUpload
              ? 'KEPT_RECENT_UPLOAD'
              : v.referenced
                ? 'KEPT_MANIFEST'
                : tags.some((t) => !obsolete.has(t) && !shaTag.test(t))
                  ? 'KEPT_UNKNOWN_TAG'
                  : 'PRUNE_STALE_IMAGE';
    return { id: v.id, tags, reason, prune: reason === 'PRUNE_STALE_IMAGE' };
  });
  return { releases: decisions, images };
}

function planPackage(releases, versions, keep = 3, name = packages[0]) {
  assert.ok(packages.includes(name));
  const retainedDigests = new Set();
  for (const [i, decision] of planReleases(releases, keep).entries()) {
    if (decision.prune) continue;
    const body = releases[i].body ?? '';
    const record = recordedImages(body);
    if (record && releases[i].sha)
      assert.equal(record.sha, releases[i].sha, 'Release record commit differs');
    for (const digest of pinnedDigests(body, name)) retainedDigests.add(digest);
  }
  const images = planRetention(releases, versions, keep).images.map((item, i) =>
    item.prune && retainedDigests.has(versions[i].name)
      ? { ...item, prune: false, reason: 'KEPT_RELEASE_DIGEST' }
      : item);
  const stableTags = [...new Set(versions.flatMap(tagsOf).filter(parseStable)
    .map(tag => tag.replace(/^v/, '')).filter(tag => !/^[1-9]\d*\.0\.0$/.test(tag)))].sort(descending);
  const floor = new Set(stableTags.slice(0, keep));
  return images.map(item => {
    if (!item.prune || (stableTags.length > keep && !item.tags.some(t => floor.has(t.replace(/^v/, '')))))
      return item;
    return { ...item, prune: false, reason: 'KEPT_PACKAGE_FLOOR' };
  });
}

module.exports = { parseStable, descending, isInitialMajorMilestone, planReleases, planRetention,
  packages, planPackage, markChildren, cli };

function audit(action, kind, item) {
  console.log(JSON.stringify({ action, kind, ...item }));
}

async function cli(args, env, request = fetch) {
  const keep = windowSize(env.KEEP_STABLE_RELEASES);
  assert.equal(env.PROTECT_MAJOR_ZERO_RELEASES ?? 'true', 'true');
  const apply = args.includes('--apply');
  assert.ok(
    args.every((a) => ['--dry-run', '--apply', '--fixture', '--allow-unpublished-gateway'].includes(a)) &&
      (!apply || args.length === 1),
    'Invalid options',
  );
  const fixture = args.includes('--fixture');
  const repo = 'GlocalBan/retail_store_system';
  const tag = env.RELEASE_TAG;
  if (apply) {
    assert.ok(
      env.GITHUB_ACTIONS === 'true' &&
        env.GITHUB_JOB === 'retain-releases' &&
        env.GITHUB_ACTOR === 'github-actions[bot]' &&
        env.GITHUB_RUN_ATTEMPT === '1' &&
        env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
        env.GITHUB_REF === 'refs/heads/main' &&
        env.GITHUB_REPOSITORY === repo &&
        parseStable(tag) &&
        /^v/.test(tag) &&
        /^[a-f0-9]{40}$/.test(env.TESTED_SHA),
      'Expected verified main release',
    );
  }
  const releasePath = '/repos/' + repo + '/releases';
  // GitHub documents /users/{username}/packages reads for public packages only.
  // Never address /user with an unverified PAT from another namespace.
  const ownerToken = env.GHCR_RETENTION_USERNAME?.toLowerCase() === 'glocalban';
  const packageRoot = (ownerToken ? '/user' : '/users/GlocalBan') + '/packages/container/';
  const imagePath = name => packageRoot + name + '/versions';
  const unpublished = new Set();
  async function api(path, method = 'GET') {
    const isPackage = path === '/user' || path.startsWith(packageRoot);
    const token = isPackage ? env.GHCR_RETENTION_TOKEN : env.GITHUB_TOKEN;
    assert.ok(token, 'Required API token missing for ' + path);
    const result = await request('https://api.github.com' + path, {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (result.status === 404 && !apply && args.includes('--allow-unpublished-gateway') &&
        path === imagePath(packages[1]) + '?per_page=100&page=1') {
      unpublished.add(packages[1]);
      audit('UNPUBLISHED_404', 'image', { package: packages[1] });
      return [];
    }
    assert.ok(result.ok, method + ' ' + path + ' HTTP ' + result.status);
    if (method === 'DELETE') {
      assert.equal(result.status, 204);
      return;
    }
    return result.json();
  }
  async function all(path) {
    const rows = [];
    for (let page = 1; ; page++) {
      const data = await api(path + '?per_page=100&page=' + page);
      assert.ok(Array.isArray(data));
      rows.push(...data);
      if (data.length < 100) break;
    }
    assert.ok(rows.every((r) => Number.isSafeInteger(r.id) && r.id > 0));
    assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
    return rows;
  }
  async function inventory() {
    if (fixture) {
      const data = JSON.parse(fs.readFileSync(0, 'utf8'));
      return { releases: data.releases, images: data.packages ?? { [packages[0]]: data.versions } };
    }
    const releases = await all(releasePath);
    for (const r of releases) {
      assert.ok(typeof r.draft === 'boolean' && typeof r.prerelease === 'boolean');
      if (!r.draft) assert.ok(r.published_at);
    }
    const plans = planReleases(releases, keep);
    const checkPublication = apply || Boolean(tag && env.TESTED_SHA &&
      (env.ERP_DIGEST || env.GATEWAY_DIGEST));
    if (checkPublication && !releases.some((r) => stable(r) && r.tag_name === tag)) {
      console.log('KEPT: no published stable release for this tag');
      return { releases, images: {}, skip: true };
    }
    // Preview must enumerate both packages even below the retention threshold.
    // This verifies read access without requiring any release to be prunable.
    if (apply && !plans.some((r) => r.prune))
      console.log('KEPT: all images (no excess stable releases)');
    for (const [i, r] of releases.entries()) {
      if (plans[i].prune || r.draft) continue;
      const commit = await api('/repos/' + repo + '/commits/' + encodeURIComponent(r.tag_name));
      assert.match(commit.sha, /^[a-f0-9]{40}$/);
      r.sha = commit.sha;
    }
    if (ownerToken) {
      const owner = await api('/user');
      assert.equal(owner.login?.toLowerCase(), 'glocalban', 'GHCR token owner mismatch');
    }
    const images = {};
    for (const name of packages) {
      const versions = await all(imagePath(name));
      if (checkPublication) {
        const release = releases.find(r => r.tag_name === tag);
        const record = recordedImages(release.body ?? '');
        const expected = name === packages[0] ? env.ERP_DIGEST : env.GATEWAY_DIGEST;
        const field = name === packages[0] ? 'erp' : 'gateway';
        assert.match(expected, /^sha256:[a-f0-9]{64}$/);
        assert.ok(record?.sha === env.TESTED_SHA && record[field] === expected &&
          release.sha === env.TESTED_SHA && versions.some(v =>
            v.name === expected && tagsOf(v).includes(tag.slice(1)) &&
            tagsOf(v).includes('sha-' + release.sha.slice(0, 7))),
          'Published release not confirmed for ' + name);
      }
      if (versions.length) await markChildren(versions, env, name, request);
      for (const v of versions) {
        assert.ok(Number.isFinite(Date.parse(v.created_at)));
        if (Date.parse(v.created_at) > Date.now() - 86400000) v.recentUpload = true;
      }
      images[name] = versions;
      if (!unpublished.has(name)) audit('INVENTORIED', 'image', { package: name, versions: versions.length });
    }
    return { releases, images };
  }

  const { releases, images, skip } = await inventory();
  if (skip) return;
  const decisions = planReleases(releases, keep);
  // Finish both registry walks and validate all plans before any deletion.
  const plans = Object.entries(images).map(([name, versions]) => [
    'image', imagePath(name), planPackage(releases, versions, keep, name).map(item => ({ ...item, package: name })), versions,
  ]);
  plans.push(['release', releasePath, decisions]);
  let pruned = 0, candidates = 0;
  for (const [kind, path, items, versions] of plans) {
    for (const item of items) {
      if (!item.prune) {
        audit('KEPT', kind, item);
        continue;
      }
      candidates++;
      if (!apply) {
        audit('WOULD_PRUNE', kind, item);
        continue;
      }
      // Recheck that a tag move or changed release cannot broaden the plan.
      const snapshot = (rows) =>
        rows
          .filter((r) => !r.removed)
          .map((r) => [r.id, r.tag, r.reason])
          .sort((a, b) => a[0] - b[0]);
      const currentReleases = await all(releasePath);
      assert.deepEqual(
        snapshot(planReleases(currentReleases, keep)),
        snapshot(decisions),
        'Release inventory changed',
      );
      const notes = rows => rows.map(r => [r.id, r.body ?? '']).sort((a, b) => a[0] - b[0]);
      const removed = new Set(decisions.filter(r => r.removed).map(r => r.id));
      assert.deepEqual(notes(currentReleases), notes(releases.filter(r => !removed.has(r.id))),
        'Release image records changed');
      const current = await api(path + '/' + item.id);
      assert.equal(current.id, item.id);
      if (kind === 'image') {
        const remaining = versions.filter(v => !v.removed);
        const list = rows => rows.map(v => [v.id, v.name, tagsOf(v)]).sort((a,b) => a[0]-b[0]);
        assert.deepEqual(list(await all(path)), list(remaining), 'Package inventory changed');
        assert.deepEqual(tagsOf(current), item.tags);
        assert.equal(current.name, versions.find((v) => v.id === item.id).name);
      } else {
        assert.ok(
          stable(current) && current.tag_name === item.tag && !isInitialMajorMilestone(current),
        );
      }
      await api(path + '/' + item.id, 'DELETE');
      if (kind === 'release') item.removed = true;
      else versions.find(v => v.id === item.id).removed = true;
      audit('PRUNED', kind, item);
      pruned++;
    }
  }
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', candidates, pruned }));
}

// Buildx indexes can reference untagged platform images and attestations.
// Keep every child of every index, including nested indexes. Fail closed on
// missing registry access or unrecognized media types.
async function markChildren(versions, env, name, request = fetch) {
  assert.ok(packages.includes(name));
  const image = 'glocalban/' + name;
  assert.ok(env.GHCR_RETENTION_USERNAME && env.GHCR_RETENTION_TOKEN, 'GHCR retention credentials required');
  const auth = Buffer.from(env.GHCR_RETENTION_USERNAME + ':' + env.GHCR_RETENTION_TOKEN).toString('base64');
  async function get(url, authorization, accept = 'application/json') {
    const r = await request('https://ghcr.io/' + url, {
      headers: { Authorization: authorization, Accept: accept },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    assert.ok(r.ok, 'Manifest inventory HTTP ' + r.status);
    return r.json();
  }
  const { token } = await get(
    'token?service=ghcr.io&scope=repository:' + image + ':pull',
    'Basic ' + auth,
  );
  assert.ok(token);
  const types = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ];
  const children = new Set();
  for (const v of versions) {
    assert.match(v.name, /^sha256:[a-f0-9]{64}$/);
    const doc = await get(
      'v2/' + image + '/manifests/' + v.name,
      'Bearer ' + token,
      types.join(', '),
    );
    assert.ok(types.includes(doc.mediaType));
    if (types.slice(0, 2).includes(doc.mediaType)) {
      assert.ok(Array.isArray(doc.manifests) && doc.manifests.length, 'Invalid index');
      for (const child of doc.manifests) {
        assert.ok(types.includes(child.mediaType), 'Unknown child media type');
        assert.match(child.digest, /^sha256:[a-f0-9]{64}$/);
        children.add(child.digest);
      }
    }
  }
  for (const v of versions) v.referenced = children.has(v.name);
}

if (require.main === module)
  cli(process.argv.slice(2), process.env).catch((err) => {
    console.error('Retention stopped:', err.message);
    process.exitCode = 1;
  });
