#!/usr/bin/env node
// Push proof media to a media-only branch and print the markdown for the PR body.
//   node publish-pr-media.mjs --pr 123 --files a.gif,b.mp4 [--branch pr-media] [--remote origin] [--repo owner/name] [--dry-run]
// GitHub's API cannot upload PR attachments; files on a branch render with ?raw=true.
// Every git call goes through execFileSync with an argument array: no shell, so no
// shell-specific expansion of "sha:refs/..." style arguments.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function repoFromRemoteUrl(url) {
  const m = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url.trim());
  return m ? m[1] : null;
}

export function buildMarkdown({ repo, branch, pr, files }) {
  const url = (f) => `https://github.com/${repo}/blob/${branch}/pr-${pr}/${encodeURIComponent(basename(f))}?raw=true`;
  const lines = [];
  for (const f of files) {
    const name = basename(f);
    if (/\.(gif|png|jpe?g|webp)$/i.test(name)) lines.push(`![${name}](${url(f)})`);
    else lines.push(`Full-quality video: [${name}](${url(f)})`);
  }
  return lines.join('\n\n');
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// The script only ever pushes to a media-only branch: never main, master or
// the remote's default branch, whatever --branch says.
export function assertMediaBranch(branch, defaultBranch) {
  const name = branch.replace(/^refs\/heads\//, '');
  if (['main', 'master', 'develop', 'trunk', defaultBranch].includes(name))
    throw new Error(`refusing to push to "${name}": --branch must name a media branch such as pr-media`);
  return name;
}

export function publish({ cwd, pr, files, branch = 'pr-media', remote = 'origin', repo, dryRun }) {
  const abs = files.map((f) => resolve(cwd, f));
  repo ??= repoFromRemoteUrl(git(cwd, 'remote', 'get-url', remote));
  if (!repo) throw new Error(`cannot tell the GitHub repo from remote "${remote}"; pass --repo owner/name`);
  let heads;
  try { heads = git(cwd, 'ls-remote', '--symref', remote, 'HEAD', `refs/heads/${branch.replace(/^refs\/heads\//, '')}`); }
  catch (e) { throw new Error(`could not reach remote "${remote}": ${e.message.split('\n')[0]}`); }
  const defaultBranch = /ref: refs\/heads\/(\S+)\s+HEAD/.exec(heads)?.[1];
  branch = assertMediaBranch(branch, defaultBranch);
  const exists = new RegExp(`\\srefs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(heads);
  const markdown = buildMarkdown({ repo, branch, pr, files: abs });
  if (dryRun) return { pushed: false, markdown, plan: abs.map((f) => `${f} -> ${branch}:pr-${pr}/${basename(f)}`) };

  if (exists) git(cwd, 'fetch', remote, `${branch}:refs/remotes/${remote}/${branch}`);
  const wt = mkdtempSync(join(tmpdir(), 'pr-media-'));
  try {
    if (exists) git(cwd, 'worktree', 'add', '--detach', wt, `${remote}/${branch}`);
    else {
      git(cwd, 'worktree', 'add', '--detach', wt);
      git(wt, 'checkout', '--orphan', `${branch}-tmp-${process.pid}`);
      git(wt, 'rm', '-rfq', '.');
    }
    mkdirSync(join(wt, `pr-${pr}`), { recursive: true });
    for (const f of abs) copyFileSync(f, join(wt, `pr-${pr}`, basename(f)));
    git(wt, 'add', `pr-${pr}`);
    git(wt, 'commit', '-qm', `media: PR ${pr} before/after proof`);
    git(wt, 'push', remote, `HEAD:refs/heads/${branch}`);
  } finally {
    try { git(cwd, 'worktree', 'remove', '--force', wt); } catch { rmSync(wt, { recursive: true, force: true }); }
    try { git(cwd, 'branch', '-D', `${branch}-tmp-${process.pid}`); } catch { /* only exists for a new branch */ }
  }
  return { pushed: true, markdown };
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  const o = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') o.dryRun = true; else if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
  }
  if (!o.pr || !o.files) { console.error('usage: publish-pr-media.mjs --pr <N> --files a.gif,b.mp4 [--branch pr-media] [--remote origin] [--repo owner/name] [--dry-run]'); process.exit(2); }
  const r = publish({ cwd: process.cwd(), pr: o.pr, files: o.files.split(','), branch: o.branch, remote: o.remote, repo: o.repo, dryRun: o.dryRun });
  if (r.plan) console.log(`dry run, nothing pushed:\n${r.plan.join('\n')}\n`);
  console.log(r.markdown);
}
