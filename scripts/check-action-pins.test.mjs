import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkRepository, findUnpinnedActions } from './check-action-pins.mjs';

const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';

test('accepts an action pinned by SHA with a version comment', () => {
  assert.deepEqual(
    findUnpinnedActions(`      - uses: actions/checkout@${SHA} # v7.0.1`, 'ci.yml'),
    [],
  );
});

test('accepts quoted refs, sub-path actions, local actions and CRLF', () => {
  const yaml = [
    `      - uses: "github/codeql-action/init@${SHA}" # v3`,
    '      - uses: ./.github/actions/setup',
    `      - uses: actions/checkout@${SHA} # v7.0.1\r`,
  ].join('\n');
  assert.deepEqual(findUnpinnedActions(yaml, 'ci.yml'), []);
});

test('rejects a tag, a branch and a short SHA', () => {
  const yaml = [
    '      - uses: actions/checkout@v7',
    '        uses: pnpm/action-setup@main',
    '      - uses: actions/setup-node@8fccf15 # v7.2.0',
  ].join('\n');
  const problems = findUnpinnedActions(yaml, 'ci.yml');
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^ci\.yml:1: actions\/checkout@v7 must be pinned/);
  assert.match(problems[1], /^ci\.yml:2: /);
  assert.match(problems[2], /^ci\.yml:3: /);
});

test('rejects shapes the line check cannot read instead of skipping them', () => {
  const shapes = [
    '      - { uses: actions/checkout@v7 }',
    '      - {name: a, uses: actions/checkout@v7}',
    '      - uses:\n          actions/checkout@v7',
    '      - uses: &a actions/checkout@v7',
    '      - "uses": actions/checkout@v7',
    "      - 'uses': actions/checkout@v7",
    '      - uses: >-\n          actions/checkout@v7',
    '\t- uses:\tactions/checkout@v7',
  ];
  for (const shape of shapes) {
    assert.ok(findUnpinnedActions(shape, 'ci.yml').length >= 1, shape);
  }
});

test('rejects disguised keys', () => {
  const shapes = [
    '      - "u\\x73es": actions/checkout@v7',
    '      - ? uses\n        : actions/checkout@v7',
    '      - "\\u0075ses": actions/checkout@v7',
  ];
  for (const shape of shapes) {
    assert.ok(findUnpinnedActions(shape, 'ci.yml').length >= 1, shape);
  }
});

test('allows local actions only under .github/actions', () => {
  assert.deepEqual(findUnpinnedActions('      - uses: ./.github/actions/setup', 'ci.yml'), []);
  for (const ref of ['./tools/setup', './', './.github/actions/../../x']) {
    assert.equal(findUnpinnedActions(`      - uses: ${ref}`, 'ci.yml').length, 1, ref);
  }
});

test('requires a space before the version comment', () => {
  assert.equal(
    findUnpinnedActions(`      - uses: actions/checkout@${SHA}#v7.0.1`, 'ci.yml').length,
    1,
  );
});

test('rejects a pinned action without a version comment', () => {
  const problems = findUnpinnedActions(`      - uses: actions/checkout@${SHA}`, 'ci.yml');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /needs a version comment/);
});

test('requires Docker images to be pinned by digest', () => {
  assert.equal(findUnpinnedActions('      - uses: docker://alpine:3.20', 'ci.yml').length, 1);
  const digest = 'a'.repeat(64);
  assert.deepEqual(
    findUnpinnedActions(`      - uses: docker://alpine@sha256:${digest}`, 'ci.yml'),
    [],
  );
});

test('ignores commented-out lines', () => {
  assert.deepEqual(findUnpinnedActions('      # - uses: actions/checkout@v7', 'ci.yml'), []);
});

test('scans .yaml workflows and local composite actions', () => {
  const root = mkdtempSync(join(tmpdir(), 'pins-'));
  try {
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    mkdirSync(join(root, '.github/actions/setup'), { recursive: true });
    writeFileSync(
      join(root, '.github/workflows/a.yaml'),
      '      - uses: ./.github/actions/setup\n',
    );
    writeFileSync(
      join(root, '.github/actions/setup/action.yml'),
      '    - uses: actions/checkout@v7\n',
    );
    assert.deepEqual(checkRepository(root), [
      '.github/actions/setup/action.yml:1: actions/checkout@v7 must be pinned to a full 40-character commit SHA',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("this repository's workflows and actions are all pinned", () => {
  assert.deepEqual(checkRepository(), []);
});
