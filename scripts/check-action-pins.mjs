// Fails when a GitHub Actions workflow or local composite action uses an
// action by tag or branch instead of a full commit SHA. On a public repository
// a moved tag would run with the deploy secrets (ADR 0006, docs/plan.md).
//
// It reads YAML line by line, without a parser, and fails closed: every line
// that holds a `uses` key must have the strict one-line form
//   uses: owner/repo[/path]@<40-hex SHA> # vX.Y.Z
// so flow mappings, quoted keys, anchors and values on the next line are
// rejected rather than skipped. A `uses:` written inside a `run:` string is
// rejected too; reword it. Local actions (./path) are allowed because their
// own action.yml under .github/actions is scanned, and Docker images must be
// pinned by digest. The version comment is not checked against the SHA (that
// needs the network); Dependabot keeps the two in step.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCANNED_DIRS = ['.github/workflows', '.github/actions'];

const HAS_USES_KEY = /(?:^|[\s{,])["']?uses["']?\s*:/;
const STRICT = /^\s*(?:-\s+)?uses:\s*(['"]?)([^\s'"#]+)\1\s*(#.*)?$/;
const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
const VERSION_COMMENT = /^#\s*v?\d+(?:\.\d+){0,2}\b/;

/**
 * @param {string} text workflow or action YAML
 * @param {string} file name used in messages
 * @returns {string[]} one message per offending line
 */
export function findUnpinnedActions(text, file) {
  const problems = [];
  text.split('\n').forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, '');
    if (/^\s*#/.test(line) || !HAS_USES_KEY.test(line)) return;
    const where = `${file}:${i + 1}`;
    const match = STRICT.exec(line);
    if (!match) {
      problems.push(
        `${where}: write the action on one line as "uses: owner/repo@<sha> # vX.Y.Z" (block style, no anchors or flow mappings)`,
      );
      return;
    }
    const [, , ref, comment] = match;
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

/** @param {string} dir directory to walk for .yml and .yaml files */
function yamlFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return yamlFiles(path);
    return /\.ya?ml$/.test(name) ? [path] : [];
  });
}

/** @param {string} root repository root; defaults to this script's repository */
export function checkRepository(root = REPO_ROOT) {
  return SCANNED_DIRS.flatMap((dir) => yamlFiles(join(root, dir))).flatMap((path) =>
    findUnpinnedActions(readFileSync(path, 'utf8'), relative(root, path)),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkRepository();
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
}
