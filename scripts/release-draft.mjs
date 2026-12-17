#!/usr/bin/env node
// scripts/release-draft.mjs
//
// ONE DRAFT RELEASE PER TAG, MADE BEFORE THE PLATFORM BUILDS START.
//
// electron-builder's GitHub publisher (electron-publish, getOrCreateRelease)
// lists the repo's releases and reuses a DRAFT whose tag_name matches; only
// when there is none does it create one. The Windows, Linux and macOS jobs
// publish in parallel, so on v1.57.0 all three found none at the same moment
// and made three drafts for one tag. The mac-feed job then read the wrong one
// (`gh release download <tag>` picked the Linux draft) and failed with "no
// assets match the file pattern". 1.56.0 got lucky; it is a race.
//
// So the `release-draft` job runs this BEFORE the builds:
//   ensure  — no release for the tag: create the draft (name = version, the
//             same shape electron-builder would make); one draft: reuse it;
//             anything else: fail, and say what is there.
//   check   — exactly one DRAFT for the tag, or fail. The mac-feed job runs
//             it before it downloads by tag.
//
// Env: GH_TOKEN (or GITHUB_TOKEN), GITHUB_REPOSITORY (owner/repo), RELEASE_TAG
// (vX.Y.Z). No dependencies: plain Node 22 fetch.

/** What to do, given every release of the repo and the tag being released. */
export function planDraft(releases, tag) {
  const same = releases.filter((r) => r.tag_name === tag);
  if (same.length === 0) return { action: 'create' };
  const drafts = same.filter((r) => r.draft);
  if (same.length === 1 && drafts.length === 1) return { action: 'reuse', id: drafts[0].id };
  if (drafts.length !== same.length) {
    return { action: 'error', reason: `${tag} is already published (release ${same.find((r) => !r.draft).id}); bump the version instead` };
  }
  return {
    action: 'error',
    reason: `${same.length} draft releases exist for ${tag} (ids ${same.map((r) => r.id).join(', ')}); keep one, move its missing assets onto it, delete the rest`,
  };
}

async function gh(path, init = {}) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GH_TOKEN is not set');
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Every release, drafts included (an authenticated list shows drafts). */
async function allReleases(repo) {
  const out = [];
  for (let page = 1; ; page++) {
    const batch = await gh(`/repos/${repo}/releases?per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

async function main() {
  const mode = process.argv[2];
  const repo = process.env.GITHUB_REPOSITORY;
  const tag = process.env.RELEASE_TAG;
  if (!['ensure', 'check'].includes(mode) || !repo || !/^v\d+\.\d+\.\d+$/.test(tag ?? '')) {
    console.error('usage: GITHUB_REPOSITORY=owner/repo RELEASE_TAG=vX.Y.Z release-draft.mjs ensure|check');
    process.exit(2);
  }
  const plan = planDraft(await allReleases(repo), tag);
  if (plan.action === 'error') {
    console.error(`::error::${plan.reason}`);
    process.exit(1);
  }
  if (mode === 'check') {
    if (plan.action !== 'reuse') {
      console.error(`::error::no draft release exists for ${tag}`);
      process.exit(1);
    }
    console.log(`one draft release for ${tag}: ${plan.id}`);
    return;
  }
  if (plan.action === 'reuse') {
    console.log(`reusing draft release ${plan.id} for ${tag}`);
    return;
  }
  const created = await gh(`/repos/${repo}/releases`, {
    method: 'POST',
    body: JSON.stringify({ tag_name: tag, name: tag.slice(1), draft: true, prerelease: false }),
  });
  console.log(`created draft release ${created.id} for ${tag}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`::error::${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
