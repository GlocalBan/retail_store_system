'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

function windowSize(value = 3) {
  const n = Number(value);
  assert.ok(
    /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(n) && n >= 3,
    'KEEP_STABLE_RELEASES must be an integer >= 3',
  );
  return n;
}

function parseConfirmMaxAttempts(value = 6) {
  const raw = String(value);
  const n = Number(raw);
  assert.ok(
    /^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= 1 && n <= 10,
    'RELEASE_CONFIRM_MAX_ATTEMPTS must be an integer between 1 and 10',
  );
  return n;
}

function parseConfirmDelayMs(value = 2000) {
  const raw = String(value);
  const n = Number(raw);
  assert.ok(
    /^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= 0 && n <= 15000,
    'RELEASE_CONFIRM_DELAY_MS must be an integer between 0 and 15000',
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

const packages = ['retail_store_system', 'retail_store_system-gateway'];
const DIGEST_TOKEN_RE = /(?<![A-Za-z0-9])(sha256:[0-9a-f]{64})(?![0-9a-f])/gi;
const GATEWAY_ATTACHED_RE = /(?:^|[\s`"'(\[/:])retail_store_system-gateway(?::[^\s`"')\]@]+)?@$/i;
const ERP_ATTACHED_RE = /(?:^|[\s`"'(\[/:])retail_store_system(?::[^\s`"')\]@]+)?@$/i;
const ATTACHED_IMAGE_REF_TAIL_RE =
  /[^\s`"'(\[]*(?:retail_store_system-gateway|retail_store_system)(?::[^\s`"')\]@]+)?@$/i;
const GATEWAY_LINE_RE = /\bretail_store_system-gateway\b|\bsupplier[\s_-]*gateway\b|\bgateway\b/i;
const ERP_LINE_RE = /\bretail_store_system\b|\berp\b/i;

const shaTag = /^sha-[a-f0-9]{7,40}$/;
function tagsOf(v) {
  const tags = v.metadata?.container?.tags ?? v.tags;
  assert.ok(
    Array.isArray(tags) && tags.every((t) => typeof t === 'string'),
    'Missing container tags',
  );
  return tags;
}

function digestOf(v) {
  const raw = typeof v?.name === 'string' ? v.name : typeof v?.digest === 'string' ? v.digest : '';
  const m = /^sha256:[0-9a-f]{64}$/i.exec(raw.trim());
  return m ? m[0].toLowerCase() : null;
}

function detectPackageMentions(text) {
  if (!text) return { hasErp: false, hasGateway: false };
  const hasGateway = GATEWAY_LINE_RE.test(text);
  const withoutGateway = text.replace(/\bretail_store_system-gateway\b/gi, ' ');
  const hasErp = ERP_LINE_RE.test(withoutGateway);
  return { hasErp, hasGateway };
}

function splitTopLevelClauseSegments(text) {
  const segments = [];
  let segStart = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = 0;
  const isIdentOrPath = (ch) => ch !== undefined && /[A-Za-z0-9._-]/.test(ch);

  while (i < text.length) {
    const ch = text[i];
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      i++;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === ',' || ch === ';' || ch === '|' || ch === '&' || ch === '—' || ch === '–') {
        segments.push(text.slice(segStart, i));
        i++;
        segStart = i;
        continue;
      }
      if (ch === '/' && !(isIdentOrPath(text[i - 1]) && isIdentOrPath(text[i + 1]))) {
        segments.push(text.slice(segStart, i));
        i++;
        segStart = i;
        continue;
      }
      if (/\s/.test(ch)) {
        const sepMatch = /^(?:\s+and\s+|\s+-\s+)/i.exec(text.slice(i));
        if (sepMatch) {
          segments.push(text.slice(segStart, i));
          i += sepMatch[0].length;
          segStart = i;
          continue;
        }
      }
    }
    i++;
  }
  segments.push(text.slice(segStart));
  return segments;
}

function splitGapBetweenDigests(gap, nextIsAttached) {
  const cleaned = nextIsAttached ? gap.replace(ATTACHED_IMAGE_REF_TAIL_RE, '') : gap;
  const parts = splitTopLevelClauseSegments(cleaned);
  if (parts.length === 2) {
    return { afterPrev: parts[0], beforeNext: parts[1], ambiguous: false };
  }
  if (parts.length > 2) {
    const middle = parts.slice(1, -1).join(' ');
    const midMentions = detectPackageMentions(middle);
    return {
      afterPrev: parts[0],
      beforeNext: parts[parts.length - 1],
      ambiguous: midMentions.hasErp || midMentions.hasGateway,
    };
  }
  const mentions = detectPackageMentions(cleaned);
  if (!mentions.hasErp && !mentions.hasGateway) {
    return { afterPrev: '', beforeNext: '', ambiguous: false };
  }
  const leadingParen = /^([`"'*_]*\s*(?:\([^)]*\)|\[[^\]]*\]))(.*)$/.exec(cleaned);
  if (leadingParen) {
    return { afterPrev: leadingParen[1], beforeNext: leadingParen[2], ambiguous: false };
  }
  if (/[:=]\s*[@`"'*_]*$/.test(cleaned)) {
    return { afterPrev: '', beforeNext: cleaned, ambiguous: false };
  }
  return { afterPrev: '', beforeNext: '', ambiguous: true };
}

function extractReleaseDigests(body) {
  const result = {
    retail_store_system: new Set(),
    'retail_store_system-gateway': new Set(),
    bare: new Set(),
    all: new Set(),
  };
  if (typeof body !== 'string' || !body) return result;
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const matches = [...line.matchAll(DIGEST_TOKEN_RE)];
    if (!matches.length) continue;

    const attachedPkg = matches.map((match) => {
      const before = line.slice(0, match.index);
      if (GATEWAY_ATTACHED_RE.test(before)) return 'retail_store_system-gateway';
      if (ERP_ATTACHED_RE.test(before)) return 'retail_store_system';
      return null;
    });

    const beforeSegments = new Array(matches.length).fill('');
    const afterSegments = new Array(matches.length).fill('');
    const gapAmbiguous = new Array(matches.length).fill(false);

    beforeSegments[0] = line.slice(0, matches[0].index);
    afterSegments[matches.length - 1] = line.slice(
      matches[matches.length - 1].index + matches[matches.length - 1][0].length,
    );

    for (let i = 0; i < matches.length - 1; i++) {
      const gapStart = matches[i].index + matches[i][0].length;
      const gapEnd = matches[i + 1].index;
      const gap = line.slice(gapStart, gapEnd);
      const split = splitGapBetweenDigests(gap, attachedPkg[i + 1] !== null);
      afterSegments[i] = split.afterPrev;
      beforeSegments[i + 1] = split.beforeNext;
      if (split.ambiguous) {
        gapAmbiguous[i] = true;
        gapAmbiguous[i + 1] = true;
      }
    }

    for (let i = 0; i < matches.length; i++) {
      const digest = matches[i][1].toLowerCase();
      result.all.add(digest);
      if (attachedPkg[i]) {
        result[attachedPkg[i]].add(digest);
        continue;
      }
      if (gapAmbiguous[i]) {
        result.bare.add(digest);
        for (const pkg of packages) result[pkg].add(digest);
        continue;
      }
      const beforeMentions = detectPackageMentions(beforeSegments[i]);
      const afterMentions = detectPackageMentions(afterSegments[i]);
      const hasGateway = beforeMentions.hasGateway || afterMentions.hasGateway;
      const hasErp = beforeMentions.hasErp || afterMentions.hasErp;
      if (hasGateway && !hasErp) {
        result['retail_store_system-gateway'].add(digest);
      } else if (hasErp && !hasGateway) {
        result.retail_store_system.add(digest);
      } else {
        result.bare.add(digest);
        for (const pkg of packages) result[pkg].add(digest);
      }
    }
  }
  return result;
}

function collectProtectedReleaseDigests(releases, keep = 3) {
  const decisions = planReleases(releases, keep);
  const protectedMap = {
    retail_store_system: new Set(),
    'retail_store_system-gateway': new Set(),
    bare: new Set(),
    all: new Set(),
  };
  decisions.forEach(({ prune }, i) => {
    if (prune) return;
    const extracted = extractReleaseDigests(releases[i]?.body);
    for (const pkg of packages) {
      for (const d of extracted[pkg]) protectedMap[pkg].add(d);
    }
    for (const d of extracted.bare) protectedMap.bare.add(d);
    for (const d of extracted.all) protectedMap.all.add(d);
  });
  return protectedMap;
}

function protectedDigestsFor(protectedMap, packageName = null) {
  if (packageName == null) return protectedMap.all;
  if (Object.prototype.hasOwnProperty.call(protectedMap, packageName)) {
    return protectedMap[packageName];
  }
  return protectedMap.bare;
}

function planRetention(releases, versions, keep = 3, packageName = null) {
  const decisions = planReleases(releases, keep);
  const protectedDigests = protectedDigestsFor(
    collectProtectedReleaseDigests(releases, keep),
    packageName,
  );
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
    const digest = digestOf(v);
    const reason = tags.includes('latest')
      ? 'KEPT_LATEST'
      : tags.some((t) => protectedTags.has(t) || /^v?[1-9]\d*\.0\.0$/.test(t))
        ? 'KEPT_RELEASE'
        : digest && protectedDigests.has(digest)
          ? 'KEPT_RELEASE_DIGEST'
          : v.referencedByReleaseDigest
            ? 'KEPT_MANIFEST'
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

const RELEASE_IMAGES_START = '<!-- cd-verified-images:start -->';
const RELEASE_IMAGES_END = '<!-- cd-verified-images:end -->';
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function buildVerifiedImagesSection({ repository, tag, commitSha, erpDigest, gatewayDigest }) {
  assert.ok(
    typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository),
    'Invalid repository',
  );
  assert.ok(
    typeof tag === 'string' &&
      /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(tag),
    'Invalid release tag',
  );
  assert.match(String(commitSha), FULL_SHA_RE, 'Invalid commit SHA');
  assert.match(String(erpDigest), SHA256_RE, 'Invalid ERP digest');
  assert.match(String(gatewayDigest), SHA256_RE, 'Invalid Gateway digest');
  const pkg = 'ghcr.io/' + repository.toLowerCase();
  const version = tag.slice(1);
  return [
    RELEASE_IMAGES_START,
    '## Ảnh đã kiểm chứng',
    '',
    `- Commit: \`${commitSha}\``,
    `- ERP · \`${pkg}:${version}\``,
    `  - \`${pkg}@${erpDigest}\``,
    `- Supplier Gateway · \`${pkg}-gateway:${version}\``,
    `  - \`${pkg}-gateway@${gatewayDigest}\``,
    RELEASE_IMAGES_END,
  ].join('\n');
}

function mergeReleaseBody(existingBody, params) {
  const section = buildVerifiedImagesSection(params);
  const pkg = 'ghcr.io/' + params.repository.toLowerCase();
  const erpRef = `${pkg}@${params.erpDigest}`;
  const gwRef = `${pkg}-gateway@${params.gatewayDigest}`;
  const raw = typeof existingBody === 'string' ? existingBody : '';
  const normalized = raw.replace(/\r\n/g, '\n');
  const startIdx = normalized.indexOf(RELEASE_IMAGES_START);
  const endIdx = normalized.indexOf(RELEASE_IMAGES_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const next =
      normalized.slice(0, startIdx) + section + normalized.slice(endIdx + RELEASE_IMAGES_END.length);
    return { body: next, changed: next !== normalized };
  }
  if (!normalized.trim()) {
    const next = `## RetailFlow ${params.tag}\n\n${section}\n`;
    return { body: next, changed: true };
  }
  if (normalized.includes(erpRef) && normalized.includes(gwRef)) {
    return { body: normalized, changed: false };
  }
  const next = `${normalized.trimEnd()}\n\n${section}\n`;
  return { body: next, changed: true };
}

function resolveTokens(env = {}) {
  const githubToken = typeof env.GITHUB_TOKEN === 'string' ? env.GITHUB_TOKEN.trim() : '';
  const retentionToken =
    typeof env.GHCR_RETENTION_TOKEN === 'string' ? env.GHCR_RETENTION_TOKEN.trim() : '';
  const retentionUser =
    typeof env.GHCR_RETENTION_USERNAME === 'string' ? env.GHCR_RETENTION_USERNAME.trim() : '';
  const githubActor = typeof env.GITHUB_ACTOR === 'string' ? env.GITHUB_ACTOR.trim() : '';
  return {
    releaseToken: githubToken || retentionToken,
    packageToken: retentionToken || githubToken,
    packageUser: retentionUser || githubActor || 'GlocalBan',
    hasDedicatedPackageToken: Boolean(retentionToken),
  };
}

function planPackage(releases, versions, keep = 3, packageName = null) {
  const images = planRetention(releases, versions, keep, packageName).images;
  const stableTags = [...new Set(versions.flatMap(tagsOf).filter(parseStable)
    .map(tag => tag.replace(/^v/, '')).filter(tag => !/^[1-9]\d*\.0\.0$/.test(tag)))].sort(descending);
  const floor = new Set(stableTags.slice(0, keep));
  return images.map(item => {
    if (!item.prune || (stableTags.length > keep && !item.tags.some(t => floor.has(t.replace(/^v/, '')))))
      return item;
    return { ...item, prune: false, reason: 'KEPT_PACKAGE_FLOOR' };
  });
}

module.exports = {
  parseStable,
  descending,
  isInitialMajorMilestone,
  planReleases,
  planRetention,
  packages,
  planPackage,
  extractReleaseDigests,
  collectProtectedReleaseDigests,
  markChildren,
  cli,
  buildVerifiedImagesSection,
  mergeReleaseBody,
  resolveTokens,
};

function audit(action, kind, item) {
  console.log(JSON.stringify({ action, kind, ...item }));
}

async function cli(args, env, request = fetch, options = {}) {
  const keep = windowSize(env.KEEP_STABLE_RELEASES);
  assert.equal(env.PROTECT_MAJOR_ZERO_RELEASES ?? 'true', 'true');
  const confirmMaxAttempts = parseConfirmMaxAttempts(env.RELEASE_CONFIRM_MAX_ATTEMPTS ?? 6);
  const confirmDelayMs = parseConfirmDelayMs(env.RELEASE_CONFIRM_DELAY_MS ?? 2000);
  const apply = args.includes('--apply');
  assert.ok(
    args.every((a) => ['--dry-run', '--apply', '--fixture', '--allow-unpublished-gateway'].includes(a)) &&
      (!apply || args.length === 1),
    'Invalid options',
  );
  const requirePublishedRelease = apply || env.REQUIRE_PUBLISHED_RELEASE === 'true';
  const sleep =
    typeof options.sleep === 'function'
      ? options.sleep
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
  } else if (requirePublishedRelease) {
    assert.ok(
      parseStable(tag) && /^v/.test(tag),
      'RELEASE_TAG must be a stable vX.Y.Z tag when REQUIRE_PUBLISHED_RELEASE=true',
    );
  }
  const tokens = resolveTokens(env);
  const releasePath = '/repos/' + repo + '/releases';
  const imagePath = name => '/users/GlocalBan/packages/container/' + name + '/versions';
  async function api(path, method = 'GET') {
    const isUserPackagePath = path.startsWith('/users/');
    const token = isUserPackagePath ? tokens.packageToken : tokens.releaseToken;
    assert.ok(
      token,
      isUserPackagePath ? 'GHCR_RETENTION_TOKEN or GITHUB_TOKEN required' : 'GITHUB_TOKEN required',
    );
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
      audit('UNPUBLISHED_404', 'image', { package: packages[1] });
      return [];
    }
    if (result.status === 401 || result.status === 403) {
      const tokenSource = isUserPackagePath
        ? tokens.hasDedicatedPackageToken
          ? 'GHCR_RETENTION_TOKEN'
          : 'GITHUB_TOKEN (GHCR_RETENTION_TOKEN not set)'
        : 'GITHUB_TOKEN';
      const needed = isUserPackagePath
        ? apply
          ? 'Classic PAT with read:packages + delete:packages in environment ghcr-release'
          : 'token with read:packages (or GHCR_RETENTION_TOKEN Classic PAT) for /users/GlocalBan/packages/*'
        : 'contents:write on repository releases';
      audit('AUTH_ERROR', isUserPackagePath ? 'image' : 'release', {
        method,
        path,
        status: result.status,
        tokenSource,
        mode: apply ? 'apply' : 'dry-run',
      });
      throw new Error(
        `${method} ${path} HTTP ${result.status} using ${tokenSource}. Required: ${needed}. ` +
          'Verify package visibility and Actions access for retail_store_system and retail_store_system-gateway.',
      );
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
  async function loadReleases() {
    const rows = await all(releasePath);
    for (const r of rows) {
      assert.ok(typeof r.draft === 'boolean' && typeof r.prerelease === 'boolean');
      if (!r.draft) assert.ok(r.published_at);
    }
    return rows;
  }
  async function inventory() {
    if (fixture) {
      const data = JSON.parse(fs.readFileSync(0, 'utf8'));
      return { releases: data.releases, images: data.packages ?? { [packages[0]]: data.versions } };
    }
    let releases;
    if (!requirePublishedRelease) {
      releases = await loadReleases();
    } else {
      for (let attempt = 1; attempt <= confirmMaxAttempts; attempt++) {
        releases = await loadReleases();
        const confirmed = releases.find((r) => stable(r) && r.tag_name === tag);
        if (confirmed) {
          if (attempt > 1) {
            audit('RELEASE_CONFIRMED', 'release', {
              tag,
              id: confirmed.id,
              attempt,
              maxAttempts: confirmMaxAttempts,
            });
          }
          break;
        }
        const matching = releases.find((r) => r.tag_name === tag) || null;
        if (attempt < confirmMaxAttempts) {
          const waitMs = confirmDelayMs * attempt;
          audit('RELEASE_CONFIRM_RETRY', 'release', {
            tag,
            attempt,
            maxAttempts: confirmMaxAttempts,
            delayMs: waitMs,
            foundDraft: Boolean(matching?.draft),
            foundPrerelease: Boolean(matching?.prerelease),
          });
          await sleep(waitMs);
        } else {
          const detail = matching?.draft
            ? 'found draft release id=' + matching.id
            : matching?.prerelease
              ? 'found prerelease id=' + matching.id
              : matching
                ? 'release id=' + matching.id + ' is not published stable'
                : 'not present in ' + releasePath;
          audit('RELEASE_NOT_CONFIRMED', 'release', {
            tag,
            attempts: confirmMaxAttempts,
            mode: apply ? 'apply' : 'dry-run',
            foundId: matching?.id ?? null,
            foundDraft: Boolean(matching?.draft),
            foundPrerelease: Boolean(matching?.prerelease),
          });
          throw new Error(
            `Published stable release for ${tag} not confirmed after ${confirmMaxAttempts} attempt(s) (${detail}); aborting without deleting any releases or packages.`,
          );
        }
      }
    }
    const plans = planReleases(releases, keep);
    const hasExcess = plans.some((r) => r.prune);
    if (apply && !hasExcess) {
      if (!tokens.hasDedicatedPackageToken) {
        console.error(
          'WARN: GHCR_RETENTION_TOKEN is not set; configure a Classic PAT (read:packages, delete:packages) in environment ghcr-release before rolling stable releases exceed KEEP_STABLE_RELEASES.',
        );
      }
      console.log('KEPT: all images (no excess stable releases)');
      return { releases, images: {} };
    }
    if (apply && hasExcess && !tokens.hasDedicatedPackageToken) {
      audit('AUTH_ERROR', 'image', {
        status: 403,
        tokenSource: 'GITHUB_TOKEN (GHCR_RETENTION_TOKEN not set)',
        mode: 'apply',
      });
      throw new Error(
        'GHCR_RETENTION_TOKEN is required for --apply when pruning /users/GlocalBan/packages/*; ' +
          'configure a Classic PAT with read:packages and delete:packages in environment ghcr-release.',
      );
    }
    for (const [i, r] of releases.entries()) {
      if (plans[i].prune || r.draft) continue;
      const commit = await api('/repos/' + repo + '/commits/' + encodeURIComponent(r.tag_name));
      assert.match(commit.sha, /^[a-f0-9]{40}$/);
      r.sha = commit.sha;
    }
    const protectedDigestsByPackage = collectProtectedReleaseDigests(releases, keep);
    const images = {};
    for (const name of packages) {
      const versions = await all(imagePath(name));
      if (apply) {
        const release = releases.find(r => r.tag_name === tag);
        assert.ok(release.sha === env.TESTED_SHA && versions.some(v =>
          tagsOf(v).includes(tag.slice(1)) && tagsOf(v).includes('sha-' + release.sha.slice(0, 7))),
          'Published release not confirmed for ' + name);
      }
      if (versions.length) {
        await markChildren(
          versions,
          env,
          name,
          request,
          protectedDigestsFor(protectedDigestsByPackage, name),
        );
      }
      for (const v of versions) {
        assert.ok(Number.isFinite(Date.parse(v.created_at)));
        if (Date.parse(v.created_at) > Date.now() - 86400000) v.recentUpload = true;
      }
      images[name] = versions;
    }
    return { releases, images };
  }

  const { releases, images } = await inventory();
  const decisions = planReleases(releases, keep);
  const protectedDigestsByPackage = collectProtectedReleaseDigests(releases, keep);
  // Finish both registry walks and validate all plans before any deletion.
  const plans = Object.entries(images).map(([name, versions]) => [
    'image',
    imagePath(name),
    planPackage(releases, versions, keep, name).map((item) => ({ ...item, package: name })),
    versions,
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
      const liveReleases = await all(releasePath);
      assert.deepEqual(
        snapshot(planReleases(liveReleases, keep)),
        snapshot(decisions),
        'Release inventory changed',
      );
      const current = await api(path + '/' + item.id);
      assert.equal(current.id, item.id);
      if (kind === 'image') {
        const remaining = versions.filter(v => !v.removed);
        const list = rows => rows.map(v => [v.id, v.name, tagsOf(v)]).sort((a,b) => a[0]-b[0]);
        assert.deepEqual(list(await all(path)), list(remaining), 'Package inventory changed');
        assert.deepEqual(tagsOf(current), item.tags);
        const plannedVersion = versions.find((v) => v.id === item.id);
        assert.equal(current.name, plannedVersion.name);
        const currentDigest = digestOf(current);
        const liveProtected = protectedDigestsFor(
          collectProtectedReleaseDigests(liveReleases, keep),
          item.package,
        );
        const plannedProtected = protectedDigestsFor(protectedDigestsByPackage, item.package);
        assert.ok(
          !currentDigest || !liveProtected.has(currentDigest),
          'Protected release digest cannot be deleted: ' + currentDigest,
        );
        assert.ok(
          !plannedVersion.referenced && !plannedVersion.referencedByReleaseDigest,
          'Referenced OCI child manifest cannot be deleted: ' + currentDigest,
        );
        assert.deepEqual(
          [...liveProtected].sort(),
          [...plannedProtected].sort(),
          'Protected release digests changed',
        );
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
  console.log(
    JSON.stringify({
      mode: apply ? 'apply' : 'dry-run',
      candidates,
      pruned,
      packages: Object.fromEntries(Object.entries(images).map(([name, rows]) => [name, rows.length])),
    }),
  );
}

// Buildx indexes can reference untagged platform images and attestations.
// Keep every child of every index, including nested indexes. Fail closed on
// missing registry access or unrecognized media types.
async function markChildren(versions, env, name, request = fetch, protectedDigests = null) {
  assert.ok(packages.includes(name));
  const image = 'glocalban/' + name;
  const { packageToken, packageUser, hasDedicatedPackageToken } = resolveTokens(env);
  assert.ok(packageToken, 'GHCR_RETENTION_TOKEN or GITHUB_TOKEN required');
  const auth = Buffer.from(packageUser + ':' + packageToken).toString('base64');
  async function get(url, authorization, accept = 'application/json') {
    const r = await request('https://ghcr.io/' + url, {
      headers: { Authorization: authorization, Accept: accept },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 || r.status === 403) {
      const source = hasDedicatedPackageToken
        ? 'GHCR_RETENTION_TOKEN'
        : 'GITHUB_TOKEN (GHCR_RETENTION_TOKEN not set)';
      throw new Error(
        `Manifest inventory HTTP ${r.status} for ${image} using ${source} (actor=${packageUser}). ` +
          'Verify read:packages scope, package visibility, and Actions access for retail_store_system and retail_store_system-gateway.',
      );
    }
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
  const childGraph = new Map();
  const visited = new Set();
  const queue = [];
  for (const v of versions) {
    assert.match(v.name, /^sha256:[a-f0-9]{64}$/);
    queue.push(v.name);
  }
  while (queue.length) {
    const digest = queue.shift();
    if (visited.has(digest)) continue;
    visited.add(digest);
    const doc = await get(
      'v2/' + image + '/manifests/' + digest,
      'Bearer ' + token,
      types.join(', '),
    );
    assert.ok(types.includes(doc.mediaType));
    if (types.slice(0, 2).includes(doc.mediaType)) {
      assert.ok(Array.isArray(doc.manifests) && doc.manifests.length, 'Invalid index');
      const directChildren = new Set();
      for (const child of doc.manifests) {
        assert.ok(types.includes(child.mediaType), 'Unknown child media type');
        assert.match(child.digest, /^sha256:[a-f0-9]{64}$/);
        children.add(child.digest);
        directChildren.add(child.digest);
        if (types.slice(0, 2).includes(child.mediaType) && !visited.has(child.digest)) {
          queue.push(child.digest);
        }
      }
      childGraph.set(digest, directChildren);
    }
  }
  const protectedChildren = new Set();
  if (protectedDigests && protectedDigests.size) {
    const walk = [...protectedDigests].filter((d) => childGraph.has(d));
    const seen = new Set(walk);
    while (walk.length) {
      const parent = walk.shift();
      for (const child of childGraph.get(parent) || []) {
        protectedChildren.add(child);
        if (childGraph.has(child) && !seen.has(child)) {
          seen.add(child);
          walk.push(child);
        }
      }
    }
  }
  for (const v of versions) {
    v.referenced = children.has(v.name);
    if (protectedChildren.has(v.name)) v.referencedByReleaseDigest = true;
  }
  return { children, protectedChildren, childGraph };
}

if (require.main === module)
  cli(process.argv.slice(2), process.env).catch((err) => {
    console.error('Retention stopped:', err.message);
    process.exitCode = 1;
  });
