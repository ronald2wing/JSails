/**
 * Guards three structural invariants of every workspace's `src/` and `test/`
 * tree that are cheap to state and easy to violate by accident:
 *
 *   1. A file and a directory never share a basename in the same parent. When
 *      `foo.ts` and `foo/` coexist, a reader cannot tell which one an importer
 *      means, and some tooling resolves them inconsistently. A test tree
 *      mirrors `src/`, so `foo.test.ts` beside `foo/` is the same ambiguity
 *      and is rejected the same way.
 *   2. Banned generic names (`utils`, `helpers`, `misc`, `internal`) never
 *      appear, as a file or as a directory. A module is named for the concept
 *      it holds, not for its role in a call chain. `internal` is banned because
 *      it names a visibility, not a concept: `disk-key.ts` says what it holds,
 *      `internal.ts` does not.
 *   3. A name never ends in a role suffix (`-helpers`, `-shared`, `-utils`,
 *      `-common`, `-misc`). The same reasoning as (2), applied to the compound
 *      names that slip past the exact-match list.
 *
 * Files are checked by their basename with the `.ts`/`.tsx` extension removed;
 * a test file is also checked by its subject, the basename without `.test`, so
 * `render-helpers.test.ts` is rejected like the `render-helpers.ts` it tests.
 * Named exceptions are listed below with the reason they are legitimate. The
 * script walks `src/` and `test/` of `core/` and of every `packages/<name>/`;
 * `templates/` and `dist/` are out of scope.
 *
 * Usage: node scripts/check-src-structure.mjs   (exit 1 on any violation)
 */
import nativeFs from 'node:fs';
import nativePath, { join } from 'node:path';

import { repoPath, repoRoot, workspaceDirs } from './workspaces.mjs';

const TREES = ['src', 'test'];
const SOURCE_EXTENSIONS = ['.ts', '.tsx'];

const BANNED_NAMES = new Set(['utils', 'helpers', 'misc', 'internal']);

// Role suffixes that name a module's position in a call chain rather than the
// concept it holds. Matched against the name after the extension is stripped,
// so `asset-helpers.ts`, `render-shared/`, and `asset-helpers.test.ts` are all
// rejected.
const BANNED_SUFFIXES = ['-helpers', '-shared', '-utils', '-common', '-misc'];

// Legitimate `X.ts` + `X/` (or `X.test.ts` + `X/`) pairs, keyed by their
// `/`-separated path relative to the tree root (`src/` or `test/`) on every
// platform. Each entry states why the pair
// is intentional. Keep this list empty by default: a new entry is a decision,
// not a convenience.
const COLLISION_EXCEPTIONS = new Map([]);

/** The `src/` and `test/` directories that exist in `workspaces`. */
export function treeRoots(workspaces = workspaceDirs()) {
  return workspaces
    .flatMap((dir) => TREES.map((tree) => join(dir, tree)))
    .filter((path) => nativeFs.statSync(path, { throwIfNoEntry: false })?.isDirectory());
}

/** The module a name is about: the name itself, or what a `.test` file tests. */
function subjectOf(name) {
  return name.endsWith('.test') ? name.slice(0, -'.test'.length) : name;
}

/** The violation a name carries by itself, or `undefined` when it is clean. */
function nameViolation(name) {
  const subject = subjectOf(name);
  if (BANNED_NAMES.has(subject)) return `banned generic name "${subject}"`;
  const suffix = BANNED_SUFFIXES.find((candidate) => subject.endsWith(candidate));
  if (suffix !== undefined)
    return `name ends in role suffix "${suffix}" — name the concept instead`;
  return undefined;
}

/**
 * The violations in `trees`, one message each, every path repo-relative and
 * `/`-separated. `pathApi` and `fs` default to this platform's; a test passes
 * another platform's.
 *
 * A directory collides only when the listing holds its exact name. Asking the
 * file system whether the path exists would report `form.ts` beside `Form/`
 * where names ignore case (Windows, macOS), and only there.
 */
export function structureViolations({
  root = repoRoot,
  trees = treeRoots(),
  pathApi = nativePath,
  fs = nativeFs,
  exceptions = COLLISION_EXCEPTIONS,
} = {}) {
  const violations = [];

  /** Whether `entry` of `dir` is a directory or a link to one. */
  const namesDirectory = (dir, entry) =>
    entry.isDirectory() ||
    (entry.isSymbolicLink() &&
      fs.statSync(pathApi.join(dir, entry.name), { throwIfNoEntry: false })?.isDirectory() ===
        true);

  const visit = (tree, dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const directories = new Set(
      entries.filter((entry) => namesDirectory(dir, entry)).map((entry) => entry.name),
    );

    for (const entry of entries) {
      const path = repoPath(pathApi.join(dir, entry.name), root, pathApi);

      if (entry.isDirectory()) {
        const violation = nameViolation(entry.name);
        if (violation !== undefined) violations.push(`${path}/: ${violation}`);
        continue;
      }

      const extension = SOURCE_EXTENSIONS.find((candidate) => entry.name.endsWith(candidate));
      if (!entry.isFile() || extension === undefined) continue;
      const basename = entry.name.slice(0, -extension.length);

      const violation = nameViolation(basename);
      if (violation !== undefined) {
        violations.push(`${path}: ${violation}`);
        continue;
      }

      const subject = subjectOf(basename);
      if (!directories.has(subject)) continue;
      if (!exceptions.has(repoPath(pathApi.join(dir, subject), tree, pathApi))) {
        violations.push(`${path}: file and directory share basename "${subject}/"`);
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory()) visit(tree, pathApi.join(dir, entry.name));
    }
  };

  for (const tree of trees) visit(tree, tree);
  return violations;
}

function main() {
  const trees = treeRoots();
  const violations = structureViolations({ trees });
  if (violations.length > 0) {
    console.error(`check-src-structure: ${violations.length} violation(s):`);
    for (const violation of violations) console.error(`  - ${violation}`);
    return 1;
  }
  console.log(
    `check-src-structure: ${trees.length} trees OK — no file/directory basename collisions, no banned generic names or role suffixes.`,
  );
  return 0;
}

if (import.meta.main) process.exitCode = main();
