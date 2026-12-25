import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
 * The module specifiers a file evaluates when it is evaluated: value
 * imports and re-exports (not type-only ones), and `import()` calls outside
 * any function (those run at load too).
 */
export function loadTimeImports(source, fileName = 'module.ts') {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specs = [];
  const text = (node) => (ts.isStringLiteral(node) ? node.text : null);
  for (const st of file.statements) {
    if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      const typeOnly =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) specs.push(text(st.moduleSpecifier));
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
      else if (!packages.has(spec)) packages.set(spec, file.slice(ROOT.length + 1));
    }
  }
  return { files, packages };
}

/** Runtime dependencies of an installed package, as the Worker resolves it. */
function dependenciesOf(name) {
  if (name.startsWith('node:') || name.startsWith('cloudflare:')) return [];
  const require = createRequire(join(WORKER, 'package.json'));
  let dir;
  try {
    dir = dirname(require.resolve(`${name}/package.json`));
  } catch {
    return [];
  }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  return Object.keys(pkg.dependencies ?? {});
}

test('the scheduled entry reaches no Zod, WebAuthn or Hono at load', () => {
  const { files, packages } = reachedFrom(ENTRY);
  assert.ok(files.size > 10, 'the walk found the entry’s modules');
  const direct = [...packages].filter(([spec]) => forbidden(spec));
  assert.deepEqual(direct, []);
  const viaDependency = [...new Set([...packages.keys()].map(packageOf))].flatMap((name) =>
    dependenciesOf(name)
      .filter(forbidden)
      .map((dep) => `${name} → ${dep}`),
  );
  assert.deepEqual(viaDependency, []);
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
    "import { type U } from './type-only-named';",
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
    'zod',
  ]);
});
