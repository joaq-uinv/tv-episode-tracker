#!/usr/bin/env node
// Preflight for recording before/after proof. Each check encodes a failure that
// has cost a real recording session. Run from the project root:
//   node <skill>/scripts/check-proof-env.mjs [--need docker,ffmpeg,gh] [--json]
// Exit code: 0 = no FAIL, 1 = at least one FAIL.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const result = (status, check, detail, fix) => ({ status, check, detail, ...(fix ? { fix } : {}) });

// Node major the project asks for: .nvmrc first, then package.json engines.
export function requiredNodeMajor({ nvmrc, engines }) {
  const fromNvmrc = nvmrc && /(\d+)/.exec(nvmrc.trim().replace(/^v/, ''));
  if (fromNvmrc) return Number(fromNvmrc[1]);
  const fromEngines = engines && /(\d+)/.exec(engines);
  return fromEngines ? Number(fromEngines[1]) : null;
}

export function checkNodeVersion(required, actualVersion) {
  const actual = Number(actualVersion.replace(/^v/, '').split('.')[0]);
  if (required == null) return result('PASS', 'node-version', `node ${actualVersion}; project pins no version`);
  if (actual === required) return result('PASS', 'node-version', `node ${actualVersion} matches ${required}`);
  return result('FAIL', 'node-version', `node ${actualVersion}, project wants ${required}`,
    `put Node ${required} first on PATH (e.g. nvm use ${required}) before running tests or the app`);
}

// Under WSL a Windows npm (/mnt/c/...) breaks on Linux paths and installs the wrong binaries.
export function checkNpmPath(npmPath, { isWsl }) {
  if (!npmPath) return result('FAIL', 'npm-path', 'npm not found on PATH', 'install Node/npm or fix PATH');
  if (isWsl && npmPath.startsWith('/mnt/'))
    return result('FAIL', 'npm-path', `npm resolves to Windows binary ${npmPath}`,
      'prepend the Linux node bin dir to PATH (e.g. ~/.nvm/versions/node/<v>/bin)');
  return result('PASS', 'npm-path', npmPath);
}

// A partial install can exit 0 with a handful of packages; Node then resolves
// packages from a parent directory and tests fail in confusing ways.
export function checkNodeModules(lock, installedNames) {
  if (!lock) return result('PASS', 'node-modules', 'no package-lock.json; skipped');
  // Optional and os/cpu-specific packages (esbuild, rollup, fsevents binaries)
  // are only installed on their own platform, so they are not required.
  const expected = Object.entries(lock.packages || {})
    .filter(([k, v]) => /^node_modules\/(@[^/]+\/)?[^/]+$/.test(k) && !v.optional && !v.os && !v.cpu)
    .map(([k]) => k)
    .map((k) => k.slice('node_modules/'.length));
  if (expected.length === 0) return result('PASS', 'node-modules', 'lockfile lists no packages');
  const installed = new Set(installedNames);
  const missing = expected.filter((n) => !installed.has(n));
  const ratio = (expected.length - missing.length) / expected.length;
  if (ratio >= 0.95) return result('PASS', 'node-modules', `${expected.length - missing.length}/${expected.length} packages installed`);
  return result('FAIL', 'node-modules', `${expected.length - missing.length}/${expected.length} packages installed (e.g. missing ${missing.slice(0, 3).join(', ')})`,
    'run a clean install in this directory (npm ci) and re-check');
}

function which(cmd) {
  try { return execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); }
  catch { return null; }
}
function runs(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 20000 }); return true; } catch { return false; }
}
function listInstalled(dir) {
  if (!existsSync(dir)) return [];
  const names = [];
  for (const e of readdirSync(dir)) {
    if (e.startsWith('.')) continue;
    if (e.startsWith('@')) for (const s of readdirSync(join(dir, e))) names.push(`${e}/${s}`);
    else names.push(e);
  }
  return names;
}

export function runChecks({ cwd = process.cwd(), need = [] } = {}) {
  const read = (f) => (existsSync(join(cwd, f)) ? readFileSync(join(cwd, f), 'utf8') : null);
  const pkg = read('package.json');
  const lock = read('package-lock.json');
  const isWsl = process.platform === 'linux' && existsSync('/proc/version') && /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  const out = [];
  if (pkg) {
    out.push(checkNodeVersion(requiredNodeMajor({ nvmrc: read('.nvmrc'), engines: JSON.parse(pkg).engines?.node }), process.version));
    out.push(checkNpmPath(which('npm'), { isWsl }));
    out.push(checkNodeModules(lock && JSON.parse(lock), listInstalled(join(cwd, 'node_modules'))));
  }
  const level = (name) => (need.includes(name) ? 'FAIL' : 'WARN');
  const docker = runs('docker', ['version']);
  out.push(docker ? result('PASS', 'docker', 'docker daemon reachable')
    : result(level('docker'), 'docker', 'docker not reachable', 'start Docker; browser recording and ffmpeg fallback use containers'));
  const ffmpeg = which('ffmpeg');
  out.push(ffmpeg ? result('PASS', 'ffmpeg', ffmpeg)
    : docker ? result('PASS', 'ffmpeg', 'no native ffmpeg; compose-before-after.mjs will use the docker image')
      : result(level('ffmpeg'), 'ffmpeg', 'no ffmpeg and no docker', 'install ffmpeg or Docker'));
  const gh = runs('gh', ['auth', 'status']);
  out.push(gh ? result('PASS', 'gh', 'gh authenticated') : result(level('gh'), 'gh', 'gh missing or not logged in', 'gh auth login (needed only to publish media to a PR)'));
  return out;
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  const args = process.argv.slice(2);
  const needArg = args.indexOf('--need');
  const need = needArg >= 0 ? args[needArg + 1].split(',') : [];
  const out = runChecks({ need });
  if (args.includes('--json')) console.log(JSON.stringify(out, null, 2));
  else for (const r of out) console.log(`[${r.status}] ${r.check}: ${r.detail}${r.fix ? `\n        fix: ${r.fix}` : ''}`);
  process.exit(out.some((r) => r.status === 'FAIL') ? 1 : 0);
}
