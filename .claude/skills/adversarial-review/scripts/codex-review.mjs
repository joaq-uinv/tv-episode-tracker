#!/usr/bin/env node
// Runs one adversarial Codex review of the current branch against a base ref.
//   node <skill>/scripts/codex-review.mjs --base origin/main [--focus "auth"] [--out .proof/review]
// Exit code: 0 approve, 1 needs-attention, 2 tool failure. Never record a 2 as a pass.
//
// Why it looks like this:
// - `codex exec`, not `codex review`: review refuses a custom prompt together with
//   --base and accepts no -s sandbox flag.
// - The diff is not inlined: the prompt names the scope and Codex runs git itself.
// - The verdict is read only from the -o last-message file. Codex can print an early
//   "approve" before it has read anything, and a run that executed no command is an
//   unread review (exit 2).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'needs-attention'] },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['title', 'file', 'line', 'severity', 'scenario'],
        properties: {
          title: { type: 'string' }, file: { type: 'string' }, line: { type: 'integer' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          scenario: { type: 'string', description: 'concrete inputs or state that produce the wrong result' },
        },
      },
    },
  },
};

// CODEX_BIN overrides the codex launcher; a .js/.cjs/.mjs file runs under this node (used by tests).
export function codexLauncher(env = process.env) {
  const bin = env.CODEX_BIN || 'codex';
  return /\.[cm]?js$/.test(bin) ? [process.execPath, bin] : [bin];
}

export function buildPrompt({ base, focus }) {
  return [
    'You are an adversarial reviewer. Try to break this change; do not summarize it.',
    `Scope: the commits on HEAD that are not on ${base}. Read them yourself with \`git diff ${base}...HEAD\` and open any file you need.`,
    'Report only defects you can tie to a concrete failure: inputs or state, then the wrong output, crash or leak.',
    'Prioritize: bugs a real user would hit, anything a user would see, security or privacy problems.',
    focus ? `Extra focus: ${focus}.` : '',
    'verdict is "approve" only if you found nothing that meets that bar.',
  ].filter(Boolean).join('\n');
}

// The prompt goes on stdin, not argv: a multi-line argument does not survive cmd.exe on Windows.
export function buildCodexArgs({ root, schema, last }) {
  return ['exec', '-s', 'read-only', '-C', root, '--output-schema', schema, '-o', last];
}

// On Windows, `codex` is an npm .cmd shim that only runs through cmd.exe.
export function quoteForCmd(args) {
  return args.map((a) => (/[\s&^|<>()]/.test(a) ? `"${a}"` : a));
}

// Codex logs each command it runs as a line "exec" followed by the command.
export function isGrounded(log) {
  return /^exec\s*$/m.test(log);
}

export function parseVerdict(text) {
  try {
    const v = JSON.parse(text);
    if (v && (v.verdict === 'approve' || v.verdict === 'needs-attention')) return { verdict: v.verdict, findings: v.findings ?? [] };
  } catch { /* fall through */ }
  return null;
}

function main(argv) {
  const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
  const base = opt('--base');
  if (!base) { console.error('usage: codex-review.mjs --base <ref> [--focus text] [--out dir]'); return 2; }
  const out = resolve(opt('--out', '.proof/review'));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, '.gitignore'), '*\n'); // review logs never get committed by a git add -A
  const schema = join(out, 'schema.json');
  const last = join(out, 'last-message.json');
  writeFileSync(schema, JSON.stringify(SCHEMA, null, 2));
  const bin = codexLauncher();
  // Nothing to review means nothing was reviewed: never let Codex approve an empty diff.
  const diff = spawnSync('git', ['diff', '--quiet', `${base}...HEAD`], { encoding: 'utf8' });
  if (diff.status === 0) { console.log(`TOOL-FAILURE: nothing to review: ${base}...HEAD is empty (commit the change first)`); return 2; }
  if (diff.status !== 1) { console.log(`TOOL-FAILURE: cannot diff ${base}...HEAD: ${(diff.stderr || diff.error?.message || '').trim()}`); return 2; }
  const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).stdout?.trim();
  if (dirty) console.log('WARNING: uncommitted changes are not part of this review');
  rmSync(last, { force: true }); // a verdict from an earlier round must never be read as this one's
  const viaCmd = process.platform === 'win32' && bin.length === 1;
  const args = buildCodexArgs({ root: process.cwd(), schema, last });
  const r = spawnSync(bin[0], viaCmd ? quoteForCmd(args) : [...bin.slice(1), ...args], {
    input: buildPrompt({ base, focus: opt('--focus') }),
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: viaCmd,
    timeout: Number(process.env.CODEX_TIMEOUT_MS) || 20 * 60 * 1000, // a login prompt must not hang the agent
  });
  const log = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n[runner] ${r.error.message}` : ''}`;
  writeFileSync(join(out, 'codex.log'), log);
  if (r.error?.code === 'ETIMEDOUT' || r.signal) { console.log(`TOOL-FAILURE: codex timed out or was killed (${r.signal ?? r.error.code}); log in ${join(out, 'codex.log')}`); return 2; }
  if (r.status !== 0) { console.log(`TOOL-FAILURE: codex exited ${r.status ?? r.error?.code}; log in ${join(out, 'codex.log')}`); return 2; }
  const verdict = existsSync(last) ? parseVerdict(readFileSync(last, 'utf8')) : null;
  if (!verdict) { console.log(`TOOL-FAILURE: no valid verdict in ${last}`); return 2; }
  if (!isGrounded(log)) { console.log('TOOL-FAILURE: codex ran no command, so it never read the diff (unread review)'); return 2; }
  console.log(JSON.stringify(verdict, null, 2));
  if (verdict.verdict === 'approve' && verdict.findings.length)
    console.log(`NOTE: approve with ${verdict.findings.length} finding(s): triage and record them`);
  return verdict.verdict === 'approve' ? 0 : 1;
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
