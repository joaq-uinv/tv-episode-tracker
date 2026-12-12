#!/usr/bin/env node
// Record a terminal session: run commands, capture output and exit codes.
//   node record-terminal.mjs --out .proof/before [--cwd ../proof-before] -- "cmd 1" "cmd 2"
// Writes <out>.log (plain transcript) and <out>.cast (asciicast v2, plays in
// asciinema-player). No shell redirection is involved, so agent permission
// prompts for ">" do not block it, and it works where `script` does not exist (Windows).
// Always exits 0: a failing command is part of the evidence, recorded as [exit N].
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function formatLog(steps) {
  return steps.map((s) => `$ ${s.cmd}\n${s.stdout}${s.stderr}[exit ${s.code}]\n`).join('\n');
}

// What the console shows: each command with the last lines of its output.
// The full output goes to the .log; dumping megabytes here floods an agent's context.
export function summarize(steps, maxLines = 20) {
  return steps.map((s) => {
    const lines = (s.stdout + s.stderr).replace(/\n$/, '').split('\n').filter((l, i, a) => a.length > 1 || l);
    const hidden = Math.max(0, lines.length - maxLines);
    const shown = lines.slice(hidden).map((l) => (l.length > 300 ? `${l.slice(0, 300)} ... (${l.length} chars)` : l));
    return [`$ ${s.cmd}`, ...(hidden ? [`... ${hidden} more lines in the .log`] : []), ...shown, `[exit ${s.code}]`].join('\n');
  }).join('\n\n') + '\n';
}

export function toAsciicast(steps, { width = 100, height = 30, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const crlf = (t) => t.replace(/\r?\n/g, '\r\n');
  const ev = [];
  for (const s of steps) {
    ev.push([s.start, 'o', `$ ${s.cmd}\r\n`]);
    if (s.stdout || s.stderr) ev.push([s.end, 'o', crlf(s.stdout + s.stderr)]);
    ev.push([s.end + 0.01, 'o', `[exit ${s.code}]\r\n\r\n`]);
  }
  return [JSON.stringify({ version: 2, width, height, timestamp }), ...ev.map((e) => JSON.stringify(e))].join('\n') + '\n';
}

export function record(cmds, { cwd = process.cwd() } = {}) {
  const t0 = performance.now();
  const at = () => Number(((performance.now() - t0) / 1000).toFixed(3));
  return cmds.map((cmd) => {
    const start = at();
    // spawnSync's default 1 MB buffer would kill a verbose test run and hide why.
    const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } });
    const why = r.error ? `[recorder: ${r.error.message}]\n` : '';
    return { cmd, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + why, code: r.status ?? 1, start, end: at() };
  });
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf('--');
  const opts = {};
  for (let i = 0; i < (sep < 0 ? argv.length : sep); i++) if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
  const cmds = sep < 0 ? [] : argv.slice(sep + 1);
  if (!opts.out || cmds.length === 0) { console.error('usage: record-terminal.mjs --out .proof/before [--cwd dir] -- "cmd 1" "cmd 2"'); process.exit(2); }
  const steps = record(cmds, { cwd: resolve(opts.cwd ?? '.') });
  const out = resolve(opts.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.log`, formatLog(steps));
  writeFileSync(`${out}.cast`, toAsciicast(steps));
  process.stdout.write(summarize(steps));
  console.log(`\nwrote ${out}.log and ${out}.cast`);
}
