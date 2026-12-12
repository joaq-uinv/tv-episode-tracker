// Fails when a GitHub Actions workflow or local composite action uses an
// action by tag or branch instead of a full commit SHA. On a public repository
// a moved tag would run with the deploy secrets (ADR 0006, docs/plan.md).
//
// It reads YAML line by line, without a parser. Every line that holds a
// `uses` key must have the strict one-line form
//   uses: owner/repo[/path]@<40-hex SHA> # vX.Y.Z
// so flow mappings, quoted keys, anchors and values on the next line are
// rejected rather than skipped, and so are explicit keys (`? `) and escape
// sequences (`\x`, `\u`), which could spell `uses` in disguise. A `uses:`
// written inside a `run:` string or a comment after code is rejected too;
// reword it. This catches every shape known to us, not every valid YAML; the
// repository setting that requires SHA-pinned actions is the complete
// backstop (docs/plan.md).
//
// Local actions are allowed only under ./.github/actions/, whose action.yml
// files are scanned here. Docker images must be pinned by digest. Limits: the
// version comment is not checked against the SHA, and a SHA that exists only
// in a fork of the action's repository would pass (an impostor commit); both
// need the network, so a reviewer checks Dependabot's SHAs against the tag.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCANNED_DIRS = ['.github/workflows', '.github/actions'];

const HAS_USES_KEY = /(?:^|[\s{,])["']?uses["']?\s*:/;
const STRICT = /^\s*(?:-\s+)?uses:\s*(['"]?)([^\s'"#]+)\1(?:\s+(#.*))?\s*$/;
const DISGUISED_KEY = /^\s*(?:-\s+)*\?(?:\s|$)|\\[xuU]/;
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
    if (/^\s*#/.test(line)) return;
    const where = `${file}:${i + 1}`;
    if (DISGUISED_KEY.test(line)) {
      problems.push(
        `${where}: explicit keys ("? ") and escape sequences are not allowed in workflows and actions`,
      );
      return;
    }
    if (!HAS_USES_KEY.test(line)) return;
    const match = STRICT.exec(line);
    if (!match) {
      problems.push(
        `${where}: write the action on one line as "uses: owner/repo@<sha> # vX.Y.Z" (block style, no anchors or flow mappings)`,
      );
      return;
    }
    const [, , ref, comment] = match;
    if (ref.startsWith('./')) {
      if (!/^\.\/\.github\/actions\/[\w.-]+(?:\/[\w.-]+)*$/.test(ref) || ref.includes('..')) {
        problems.push(
          `${where}: ${ref}: local actions must live under ./.github/actions/, where they are checked`,
        );
      }
      return;
    }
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
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return yamlFiles(path);
    return entry.isFile() && /\.ya?ml$/.test(entry.name) ? [path] : [];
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
