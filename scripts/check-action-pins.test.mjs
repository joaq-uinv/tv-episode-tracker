import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWorkflowDir, findUnpinnedActions } from './check-action-pins.mjs';

const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';

test('accepts an action pinned by SHA with a version comment', () => {
  assert.deepEqual(
    findUnpinnedActions(`      - uses: actions/checkout@${SHA} # v7.0.1`, 'ci.yml'),
    [],
  );
});

test('accepts quoted refs, sub-path actions and local actions', () => {
  const yaml = [
    `      - uses: "github/codeql-action/init@${SHA}" # v3`,
    '      - uses: ./.github/actions/setup',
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

test("this repository's workflows are all pinned", () => {
  assert.deepEqual(checkWorkflowDir('.github/workflows'), []);
});
