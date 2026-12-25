import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * A cold scheduled tick evaluates every module the Worker's entry imports
 * statically, and that start-up CPU counts against the tick's 10 ms
 * (architecture §8). The HTTP API is imported dynamically on the first
 * request (apps/worker/src/index.ts); this test keeps its heavy libraries
 * off the static import graph of the entry.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'apps/worker/src/index.ts');
const WORKSPACE = { '@tet/shared': join(ROOT, 'packages/shared/src/index.ts') };
const FORBIDDEN = [/^zod(\/|$)/, /^@simplewebauthn\//, /^hono(\/|$)/];

/** Static, value-level imports and re-exports of a module (not `import type`, not `import()`). */
export function staticImports(source) {
  const specs = [];
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (const m of source.matchAll(re)) specs.push(m[1]);
  return specs;
}

function resolveLocal(from, spec) {
  if (WORKSPACE[spec]) return WORKSPACE[spec];
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && candidate.endsWith('.ts')) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${from}`);
}

function packagesReachedFrom(entry) {
  const seen = new Set();
  const packages = new Map();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of staticImports(readFileSync(file, 'utf8'))) {
      const local = resolveLocal(file, spec);
      if (local) queue.push(local);
      else if (!packages.has(spec)) packages.set(spec, file.slice(ROOT.length + 1));
    }
  }
  return { files: seen, packages };
}

test('the scheduled entry statically imports no Zod, WebAuthn or Hono', () => {
  const { files, packages } = packagesReachedFrom(ENTRY);
  assert.ok(files.size > 10, 'the walk found the entry’s modules');
  const offenders = [...packages].filter(([spec]) => FORBIDDEN.some((re) => re.test(spec)));
  assert.deepEqual(offenders, []);
});

test('the walk sees the HTTP API when it is imported statically', () => {
  const { packages } = packagesReachedFrom(join(ROOT, 'apps/worker/src/http/api.ts'));
  assert.ok([...packages.keys()].some((spec) => /^zod/.test(spec)));
  assert.ok([...packages.keys()].some((spec) => /^hono/.test(spec)));
});

test('staticImports skips type-only and dynamic imports', () => {
  const src = [
    "import type { A } from 'zod';",
    "import { b } from './b';",
    "export { c } from '../c';",
    "export * from './d';",
    "const { app } = await import('./http/api');",
    "import './side-effect';",
  ].join('\n');
  assert.deepEqual(staticImports(src), ['./b', '../c', './d', './side-effect']);
});
