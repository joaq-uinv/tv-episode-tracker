// Fails when a GitHub Actions workflow uses an action by tag or branch instead
// of a full commit SHA. On a public repository a moved tag would run with the
// deploy secrets (ADR 0006, docs/plan.md). Local actions (./path) and Docker
// images pinned by digest are allowed.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const USES = /^\s*(?:-\s*)?uses:\s*(['"]?)([^\s'"#]+)\1\s*(#.*)?$/;
const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
const VERSION_COMMENT = /^#\s*v?\d+(?:\.\d+){0,2}\b/;

/**
 * @param {string} text workflow YAML
 * @param {string} file name used in messages
 * @returns {string[]} one message per unpinned `uses:`
 */
export function findUnpinnedActions(text, file) {
  const problems = [];
  text.split('\n').forEach((line, i) => {
    const match = USES.exec(line);
    if (!match) return;
    const [, , ref, comment] = match;
    const where = `${file}:${i + 1}`;
    if (ref.startsWith('./')) return;
    if (ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) {
        problems.push(`${where}: ${ref} must be pinned by image digest (@sha256:...)`);
      }
      return;
    }
    if (!PINNED.test(ref)) {
      problems.push(`${where}: ${ref} must be pinned to a full 40-character commit SHA`);
      return;
    }
    if (!comment || !VERSION_COMMENT.test(comment.trim())) {
      problems.push(`${where}: ${ref} needs a version comment such as "# v7.0.1"`);
    }
  });
  return problems;
}

/** @param {string} dir directory holding workflow files */
export function checkWorkflowDir(dir) {
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => findUnpinnedActions(readFileSync(join(dir, name), 'utf8'), join(dir, name)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkWorkflowDir('.github/workflows');
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
}
