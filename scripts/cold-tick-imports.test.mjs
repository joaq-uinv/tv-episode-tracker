import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * A cold scheduled tick evaluates every module the Worker's entry reaches
 * without a dynamic import inside a function. If start-up CPU counts
 * against the tick's CPU (to be confirmed in staging: architecture §8),
 * the HTTP API's libraries must stay off that path: the entry imports the
 * API on the first request only (apps/worker/src/index.ts). This test
 * walks the entry's imports with TypeScript's parser and fails if Zod,
 * WebAuthn or Hono, or a package depending on them, is reached.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(ROOT, 'apps/worker');
const ENTRY = join(WORKER, 'src/index.ts');
const SHARED = join(ROOT, 'packages/shared/src');
const FORBIDDEN = [/^zod(\/|$)/, /^@simplewebauthn\//, /^hono(\/|$)/];
const forbidden = (name) => FORBIDDEN.some((re) => re.test(name));

const isFunctionLike = (node) => ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node);

/**
 * The module specifiers a file evaluates when it is evaluated: imports and
 * re-exports (except `import type` and `export type`), and `import()` calls
 * outside any function (those run at load too). An `import()` inside a
 * function that is itself called at load is not seen.
 */
export function loadTimeImports(source, fileName = 'module.ts') {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specs = [];
  const text = (node) => (ts.isStringLiteral(node) ? node.text : null);
  for (const st of file.statements) {
    if (ts.isImportDeclaration(st)) {
      // Only `import type` is erased: with verbatimModuleSyntax (tsconfig.base.json),
      // `import { type X } from` stays as a side-effect import and loads the module.
      if (!st.importClause?.isTypeOnly) specs.push(text(st.moduleSpecifier));
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly) {
      specs.push(text(st.moduleSpecifier));
    }
  }
  const visit = (node, inFunction) => {
    if (
      !inFunction &&
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0]
    ) {
      specs.push(text(node.arguments[0]) ?? '<computed>');
    }
    ts.forEachChild(node, (child) => visit(child, inFunction || isFunctionLike(node)));
  };
  visit(file, false);
  return specs.filter((s) => s !== null);
}

function resolveLocal(from, spec) {
  let base;
  if (spec === '@tet/shared') base = join(SHARED, 'index');
  else if (spec.startsWith('@tet/shared/')) base = join(SHARED, spec.slice('@tet/shared/'.length));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && /\.tsx?$/.test(candidate)) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${from}`);
}

/** The package a bare specifier names ("drizzle-orm/d1" → "drizzle-orm"). */
const packageOf = (spec) =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/');

function reachedFrom(entry) {
  const files = new Set();
  const packages = new Map();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of loadTimeImports(readFileSync(file, 'utf8'), file)) {
      const local = resolveLocal(file, spec);
      if (local) queue.push(local);
      else if (!packages.has(spec)) packages.set(spec, file);
    }
  }
  return { files, packages };
}

/**
 * The directory of an installed package as Node resolves it from `fromDir`:
 * the first `node_modules/<name>` up the tree (pnpm links each package's own
 * dependencies next to it). Read from the filesystem, not `require.resolve`,
 * which refuses `package.json` when a package's `exports` hides it.
 */
function packageDir(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return realpathSync(dirname(candidate));
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Every package a package can load, transitively: its dependencies,
 * optional dependencies and peer dependencies. A package that cannot be
 * found fails the test, unless it is an optional or peer dependency that is
 * not installed (then it cannot be loaded either).
 */
function closureOf(name, fromDir, seen = new Map()) {
  const dir = packageDir(name, fromDir);
  if (!dir) throw new Error(`cannot find package ${name} from ${fromDir}`);
  if (seen.has(dir)) return seen;
  seen.set(dir, name);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  for (const dep of Object.keys(pkg.dependencies ?? {})) closureOf(dep, dir, seen);
  const maybe = { ...pkg.peerDependencies, ...pkg.optionalDependencies };
  for (const dep of Object.keys(maybe)) {
    if (packageDir(dep, dir)) closureOf(dep, dir, seen);
  }
  return seen;
}

const isBuiltin = (spec) => /^(node|cloudflare):/.test(spec);

test('the scheduled entry reaches no Zod, WebAuthn or Hono at load', () => {
  const { files, packages } = reachedFrom(ENTRY);
  assert.ok(files.size > 10, 'the walk found the entry’s modules');
  const direct = [...packages].filter(([spec]) => forbidden(spec));
  assert.deepEqual(direct, []);
  const viaDependency = [];
  for (const [spec, from] of packages) {
    if (isBuiltin(spec)) continue;
    const name = packageOf(spec);
    for (const dep of closureOf(name, dirname(from)).values()) {
      if (dep !== name && forbidden(dep)) viaDependency.push(`${name} → ${dep}`);
    }
  }
  assert.deepEqual(viaDependency, []);
});

test('the dependency closure finds packages that load Zod or Hono', () => {
  const api = closureOf('@simplewebauthn/server', WORKER);
  assert.ok(api.size > 3, 'transitive dependencies are walked');
  const drizzle = [...closureOf('drizzle-orm', WORKER).values()];
  assert.ok(drizzle.includes('drizzle-orm'));
  assert.throws(() => closureOf('no-such-package-here', WORKER), /cannot find package/);
});

test('the walk sees the HTTP API when it is imported statically', () => {
  const { packages } = reachedFrom(join(WORKER, 'src/http/api.ts'));
  assert.ok([...packages.keys()].some((spec) => /^zod/.test(spec)));
  assert.ok([...packages.keys()].some((spec) => /^hono/.test(spec)));
});

test('loadTimeImports reads what a module evaluates, and only that', () => {
  const src = [
    "/* x */ import { z } from 'zod';",
    "import a from './a'; import{b}from'./b';",
    'import {',
    "  c, // the schema's lib",
    '  d, /* a; b */',
    "} from './c';",
    "export { e } from '../e';",
    "export * from './f';",
    "import './side-effect';",
    "const eager = import('./eager');",
    "import type { T } from './type-only';",
    "import { type U } from './type-named-still-loads';",
    "export type { V } from './type-only-export';",
    "async function later() { return import('./lazy'); }",
    "const handler = { fetch: async () => (await import('./lazy-too')).x };",
    'const s = "import { y } from \'./in-a-string\'";',
  ].join('\n');
  assert.deepEqual(loadTimeImports(src).sort(), [
    '../e',
    './a',
    './b',
    './c',
    './eager',
    './f',
    './side-effect',
    './type-named-still-loads',
    'zod',
  ]);
});
