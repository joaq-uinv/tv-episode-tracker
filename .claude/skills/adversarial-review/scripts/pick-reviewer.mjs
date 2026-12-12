#!/usr/bin/env node
// Picks who reviews a change, in this order:
//   1. the project's own review rule, if its agent instructions define one;
//   2. Codex, if the codex CLI runs;
//   3. a subagent on a different model than the author.
// Run from the project root:
//   node <skill>/scripts/pick-reviewer.mjs --current-model <your model id>
// Prints one JSON object. Always exits 0.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codexLauncher } from './codex-review.mjs';

const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'];
// A line that names a review procedure, not one that merely mentions reviews.
// The hyphenated skill name is left out: a line pointing at this skill is not a procedure.
const RULE = /adversarial review|codex[- ]review|review(?:ed)? (?:by|with|via|through) (?:codex|a subagent|another (?:agent|model))/i;

// files: { 'CLAUDE.md': text | null, ... } -> { file, line, text } | null
export function projectReviewRule(files) {
  for (const [file, text] of Object.entries(files)) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const i = lines.findIndex((l) => RULE.test(l));
    if (i >= 0) return { file, line: i + 1, text: lines[i].trim() };
  }
  return null;
}

export function otherModel(current) {
  const id = String(current ?? '').toLowerCase();
  if (id.includes('sonnet')) return 'opus';
  return 'sonnet'; // opus, haiku, fable or unknown: sonnet is a different model for all but sonnet itself
}

export function pickReviewer({ projectRule, codexAvailable, currentModel }) {
  // The fallback rides along: if the matched line forbids reviews or only names this skill,
  // the agent goes straight to it instead of skipping the review.
  if (projectRule) return {
    reviewer: 'project', rule: projectRule,
    next: `follow ${projectRule.file}:${projectRule.line}; if that line forbids reviews or only names this skill, use fallback`,
    fallback: pickReviewer({ projectRule: null, codexAvailable, currentModel }),
  };
  const here = dirname(fileURLToPath(import.meta.url));
  if (codexAvailable) return {
    reviewer: 'codex',
    command: `node ${join(here, 'codex-review.mjs')} --base <base ref>`,
  };
  const known = /opus|sonnet|haiku|fable/i.test(String(currentModel ?? ''));
  return {
    reviewer: 'subagent', model: otherModel(currentModel),
    ...(known ? {} : { note: 'author model unknown: the reviewer may be the same model; say so in the record' }),
  };
}

function codexRuns() {
  const bin = codexLauncher();
  try {
    execFileSync(bin[0], [...bin.slice(1), 'exec', '--help'], { stdio: 'ignore', timeout: 15000, shell: process.platform === 'win32' && bin.length === 1 });
    return true;
  } catch { return false; }
}

// Node realpaths import.meta.url but not argv[1]: compare real paths so the CLI still
// runs when the skill is reached through a symlink.
function isMain() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--current-model');
  const currentModel = i >= 0 ? args[i + 1] : undefined;
  const files = Object.fromEntries(INSTRUCTION_FILES.map((f) => [f, existsSync(f) ? readFileSync(f, 'utf8') : null]));
  console.log(JSON.stringify(pickReviewer({ projectRule: projectReviewRule(files), codexAvailable: codexRuns(), currentModel }), null, 2));
}
