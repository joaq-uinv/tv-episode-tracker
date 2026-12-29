import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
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

// A class `static {}` block runs at load, so it is not counted as a function.
const isFunctionLike = (node) => ts.isFunctionLike(node);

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
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  // The installed package's own name: an npm alias ("x": "npm:zod@4") is still zod.
  seen.set(dir, pkg.name ?? name);
  const optional = pkg.optionalDependencies ?? {};
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (!(dep in optional)) closureOf(dep, dir, seen);
  }
  const maybe = { ...pkg.peerDependencies, ...pkg.optionalDependencies };
  for (const dep of Object.keys(maybe)) {
    if (packageDir(dep, dir)) closureOf(dep, dir, seen);
  }
  return seen;
}

const isBuiltin = (spec) => /^(node|cloudflare):/.test(spec) || builtinModules.includes(spec);

/** What a module loads that is forbidden: by its own imports, or through a package's closure. */
function offendersFrom(entry) {
  const { files, packages } = reachedFrom(entry);
  const offenders = [...packages.keys()].filter(forbidden);
  for (const [spec, from] of packages) {
    if (isBuiltin(spec)) continue;
    const name = packageOf(spec);
    for (const dep of closureOf(name, dirname(from)).values()) {
      if (dep !== name && forbidden(dep)) offenders.push(`${name} → ${dep}`);
    }
  }
  return { files, offenders };
}

test('the scheduled entry reaches no Zod, WebAuthn or Hono at load', () => {
  const { files, offenders } = offendersFrom(ENTRY);
  assert.ok(files.size > 10, 'the walk found the entry’s modules');
  assert.deepEqual(offenders, []);
});

/**
 * Lays out packages as pnpm does: each package in its own directory, its
 * dependencies linked in its own node_modules. `layout` maps a directory name
 * to its package.json and the names linked next to it; `app` links `top`.
 */
function fixture(layout) {
  const root = mkdtempSync(join(tmpdir(), 'cold-tick-'));
  const store = join(root, 'store');
  for (const [dir, { pkg }] of Object.entries(layout)) {
    mkdirSync(join(store, dir), { recursive: true });
    writeFileSync(join(store, dir, 'package.json'), JSON.stringify(pkg));
  }
  const link = (from, as, dir) => {
    mkdirSync(dirname(join(from, 'node_modules', as)), { recursive: true });
    symlinkSync(join(store, dir), join(from, 'node_modules', as), 'dir');
  };
  for (const [dir, { links = {} }] of Object.entries(layout)) {
    for (const [as, target] of Object.entries(links)) link(join(store, dir), as, target);
  }
  const app = join(root, 'app');
  mkdirSync(app);
  link(app, 'top', 'top');
  return { app, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const names = (closure) => [...closure.values()].sort();

test('the dependency closure walks dependencies transitively, peers and aliases', (t) => {
  const { app, cleanup } = fixture({
    top: {
      pkg: { name: 'top', exports: { '.': './i.js' }, dependencies: { mid: '*' } },
      links: { mid: 'mid' },
    },
    mid: {
      pkg: { name: 'mid', peerDependencies: { zod: '*' }, dependencies: { aliased: 'npm:hono@4' } },
      links: { zod: 'zod', aliased: 'hono' },
    },
    zod: { pkg: { name: 'zod' } },
    hono: { pkg: { name: 'hono' } },
  });
  t.after(cleanup);
  assert.deepEqual(names(closureOf('top', app)), ['hono', 'mid', 'top', 'zod']);
});

test('the dependency closure walks installed optional dependencies', (t) => {
  const { app, cleanup } = fixture({
    top: { pkg: { name: 'top', optionalDependencies: { zod: '*' } }, links: { zod: 'zod' } },
    zod: { pkg: { name: 'zod' } },
  });
  t.after(cleanup);
  assert.deepEqual(names(closureOf('top', app)), ['top', 'zod']);
});

test('the dependency closure skips absent optional and peer dependencies, fails on others', (t) => {
  const { app, cleanup } = fixture({
    top: {
      pkg: {
        name: 'top',
        dependencies: { 'only-on-mac': '*' },
        optionalDependencies: { 'only-on-mac': '*' },
        peerDependencies: { zod: '*' },
      },
    },
  });
  t.after(cleanup);
  assert.deepEqual(names(closureOf('top', app)), ['top']);
  assert.throws(() => closureOf('no-such-package-here', app), /cannot find package/);
});

test('a module importing a package that depends on Zod is an offender', (t) => {
  const { app, cleanup } = fixture({
    top: { pkg: { name: 'top', dependencies: { mid: '*' } }, links: { mid: 'mid' } },
    mid: { pkg: { name: 'mid', dependencies: { zod: '*' } }, links: { zod: 'zod' } },
    zod: { pkg: { name: 'zod' } },
  });
  t.after(cleanup);
  const entry = join(app, 'entry.ts');
  writeFileSync(entry, "import 'top';\nimport 'node:crypto';\n");
  assert.deepEqual(offendersFrom(entry).offenders, ['top → zod']);
  writeFileSync(entry, "import { z } from 'zod';\n");
  assert.throws(() => offendersFrom(entry), /cannot find package zod/);
});

test('the dependency closure survives cycles and names a package without a name by its specifier', (t) => {
  const { app, cleanup } = fixture({
    top: { pkg: { dependencies: { loop: '*' } }, links: { loop: 'loop' } },
    loop: { pkg: { name: 'loop', dependencies: { top: '*' } }, links: { top: 'top' } },
  });
  t.after(cleanup);
  assert.deepEqual(names(closureOf('top', app)), ['loop', 'top']);
});

test('builtins are not packages', () => {
  assert.ok(isBuiltin('crypto') && isBuiltin('node:crypto') && isBuiltin('cloudflare:workers'));
  assert.ok(!isBuiltin('zod'));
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
    "class K { static { void import('./static-block'); } }",
  ].join('\n');
  assert.deepEqual(loadTimeImports(src).sort(), [
    '../e',
    './a',
    './b',
    './c',
    './eager',
    './f',
    './side-effect',
    './static-block',
    './type-named-still-loads',
    'zod',
  ]);
});
