#!/usr/bin/env node
// Side-by-side before/after video + GIF from two clips.
//   node compose-before-after.mjs --before a.webm --after b.webm --out proof/ [--width 1200] [--fps 6] [--dry-run]
// Uses native ffmpeg when present, else the linuxserver/ffmpeg Docker image.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

// Both inputs get tpad=clone so the shorter clip holds its last frame instead of
// ending the output early; both are scaled to the same height so hstack accepts them.
// duration = the longer clip, in seconds; -t cuts the endless padding there.
export function sideBySideArgs({ before, after, mp4, duration, height = 720 }) {
  const pad = `scale=-2:${height},tpad=stop_mode=clone:stop_duration=3600,setsar=1`;
  return ['-y', '-i', before, '-i', after,
    '-filter_complex', `[0:v]${pad}[l];[1:v]${pad}[r];[l][r]hstack=inputs=2[v]`,
    '-map', '[v]', '-t', String(duration), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4];
}

// Browser recordings (webm) often carry no duration in their header, so decode
// the clip and read the last "time=" ffmpeg prints.
export function parseDecodedDuration(stderr) {
  const all = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  if (all.length === 0) return null;
  const [, h, m, sec] = all[all.length - 1];
  return Number(h) * 3600 + Number(m) * 60 + Number(sec);
}

// palettegen/paletteuse keeps GIF colors readable at a small size.
export function gifArgs({ mp4, gif, width = 1200, fps = 6 }) {
  return ['-y', '-i', mp4, '-vf',
    `fps=${fps},scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer`,
    gif];
}

// Docker fallback. --entrypoint is required: the image's init system fails when run with --user.
// On Linux and macOS each dir is mounted at its own path. On Windows a Linux
// container cannot take "C:\\..." as a path, so each dir is mounted at /w<N>
// and every argument under it is rewritten (longest matching dir wins).
export function dockerWrap(args, dirs, uid, platform = process.platform) {
  const uniq = [...new Set(dirs)];
  if (platform !== 'win32') {
    const vols = uniq.flatMap((d) => ['-v', `${d}:${d}`]);
    return ['run', '--rm', ...(uid ? ['--user', uid] : []), ...vols, '-w', uniq[0], '--entrypoint', 'ffmpeg', 'linuxserver/ffmpeg:latest', ...args];
  }
  const norm = (p) => p.replace(/[\\/]+$/, '').toLowerCase();
  const byLength = uniq.map((d, i) => ({ d, i })).sort((a, b) => b.d.length - a.d.length);
  const mapArg = (a) => {
    const hit = byLength.find(({ d }) => a.toLowerCase().startsWith(norm(d) + '\\') || a.toLowerCase() === norm(d));
    return hit ? `/w${hit.i}${a.slice(norm(hit.d).length).replace(/\\/g, '/')}` : a;
  };
  const vols = uniq.flatMap((d, i) => ['-v', `${d}:/w${i}`]);
  return ['run', '--rm', ...vols, '-w', '/w0', '--entrypoint', 'ffmpeg', 'linuxserver/ffmpeg:latest', ...args.map(mapArg)];
}

function hasNativeFfmpeg() {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function parse(argv) {
  const o = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a.startsWith('--')) o[a.slice(2)] = argv[++i];
  }
  return o;
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  const o = parse(process.argv.slice(2));
  if (!o.before || !o.after || !o.out) {
    console.error('usage: compose-before-after.mjs --before <clip> --after <clip> --out <dir> [--width 1200] [--fps 6] [--dry-run]');
    process.exit(2);
  }
  const before = resolve(o.before), after = resolve(o.after), out = resolve(o.out);
  const mp4 = `${out}/before-after.mp4`, gif = `${out}/before-after.gif`;
  // Create the output dir before any docker call mounts it, or Docker creates it as root.
  if (!o.dryRun) mkdirSync(out, { recursive: true });
  const native = hasNativeFfmpeg();
  const uid = process.getuid ? `${process.getuid()}:${process.getgid()}` : null;
  const dirs = [out, dirname(before), dirname(after)];
  const run = (args, opts) => (native ? execFileSync('ffmpeg', args, opts) : execFileSync('docker', dockerWrap(args, dirs, uid), opts));
  const durationOf = (clip) => {
    if (o.dryRun) return 0;
    const r = spawnSync(native ? 'ffmpeg' : 'docker', native ? ['-i', clip, '-f', 'null', '-'] : dockerWrap(['-i', clip, '-f', 'null', '-'], dirs, uid), { encoding: 'utf8' });
    const d = parseDecodedDuration(r.stderr || '');
    if (d == null) throw new Error(`could not read the duration of ${clip}`);
    return d;
  };
  const duration = Math.max(durationOf(before), durationOf(after)) || 'DURATION';
  const steps = [sideBySideArgs({ before, after, mp4, duration }), gifArgs({ mp4, gif, width: Number(o.width) || 1200, fps: Number(o.fps) || 6 })];
  for (const args of steps) {
    const [cmd, full] = native ? ['ffmpeg', args] : ['docker', dockerWrap(args, dirs, uid)];
    console.log(`$ ${cmd} ${full.map((a) => (/[\s;[\]]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    if (!o.dryRun) { mkdirSync(out, { recursive: true }); run(args, { stdio: ['ignore', 'ignore', 'pipe'] }); }
  }
  if (!o.dryRun) console.log(`wrote ${mp4}\nwrote ${gif}`);
}
