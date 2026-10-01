/**
 * `jsails lint`: ESLint over the project with its own config, `.jsails`
 * components included through their sidecar shadows (sfc-plan §3.6,
 * docs/design/sfc.md §4).
 *
 * Sync writes the shadows; the project's `tsc` then checks every program, and
 * a component with a type error is not linted (named once, and the run
 * fails): a type error cascades into `no-unsafe-*` messages in generated
 * code, so typed lint runs only on what type-checks, and a message in a gap
 * then always means a compiler bug. Two ESLint instances share the run: one
 * lints the author's files (`.` by default) with ESLint's own fixer, the
 * other the shadows, whose fixes are applied to the `.jsails` source only
 * where every edited range is Verbatim and the component, lowered again with
 * the fix, still lowers and copies its text as code (`source-fixes.ts`).
 * After a pass that wrote fixes the project is synced and type-checked again,
 * as ESLint re-lints between its own passes, and the shadows are linted once
 * more after the last such pass, so what is reported is what the files now
 * hold. A component a fix kept from lowering, or a sync after a fix that
 * fails, fails the run. A folder component's
 * `x.ts` is linted only through its shadow, which copies every line of it:
 * alone it would report the bindings only its template reads.
 *
 * Messages are remapped to the author's files (`remap-messages.ts`) and
 * printed as the build prints diagnostics, `file:line:column: severity rule:
 * message`. A message wholly in generated code is not printed: one line
 * counts them, and the exit code ignores them, since the author cannot act on
 * them; the repository's `sfc-lint` gate fails on them instead.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { SfcStage } from '../build/sfc-stage.js';
import { toPosixId } from '../sfc/framework.js';
import { sfcFolderPaths } from '../sfc/layout.js';
import type { SfcLowering } from '../sfc/lower.js';
import { shadowPath } from '../sfc/shadow.js';
import {
  loadProjectEslint,
  notLinted,
  type EslintClass,
  type EslintResult,
} from '../lint/eslint-host.js';
import {
  remapLintResults,
  type GeneratedLintMessage,
  type RemappedLintMessage,
} from '../lint/remap-messages.js';
import {
  applySourceEdits,
  shadowFixEdits,
  verifiedEdits,
  type SourceEdit,
} from '../lint/source-fixes.js';
import { DevErrors } from './dev-errors.js';
import { syncProject, type DevCommandOptions } from './sync.js';
import { projectTypeErrors } from './typecheck.js';

/**
 * What `jsails lint` runs with.
 *
 * @internal
 */
export interface DevLintOptions extends DevCommandOptions {
  /** Apply the fixes ESLint proposes (a shadow's only where they edit Verbatim text). */
  readonly fix?: boolean;
}

/** {@link lintProject}'s options: the ESLint it runs and what it lints besides the shadows. */
export interface LintProjectOptions extends DevLintOptions {
  /**
   * The `ESLint` class and the options every instance starts from; default:
   * the project's installed ESLint with `cwd` the project root.
   */
  readonly eslint?: {
    readonly ESLint: EslintClass;
    readonly options: Readonly<Record<string, unknown>>;
  };
  /** The author files to lint, as ESLint patterns; default `['.']`. */
  readonly patterns?: readonly string[];
}

/** The outcome of linting a project. */
export interface ProjectLint {
  /**
   * 1 when an error was reported, a component was not linted, one did not
   * lower (also after a fix), or the sync after a fix failed.
   */
  readonly code: number;
  readonly messages: readonly RemappedLintMessage[];
  /** Messages wholly in generated code (`sfc_internal`). */
  readonly generated: readonly GeneratedLintMessage[];
  /** The components not linted because they do not type-check. */
  readonly untyped: readonly string[];
  /** How many components did not lower at the last sync (sync printed why). */
  readonly failed: number;
  /** How many fixes were written to `.jsails` sources and their folder scripts. */
  readonly fixed: number;
}

/**
 * ESLint fixes a file in at most this many passes, then lints it once more;
 * so do the shadows.
 */
const FIX_PASSES = 10;

/**
 * The shadows are lintable whatever the project's config does with the rest
 * of `.jsails/`, unless it ignores the whole directory (which ESLint cannot
 * undo below it): bridges and script companions hold no author code.
 */
const SHADOW_IGNORES = Object.freeze([
  '**/.jsails/*',
  '!**/.jsails/sfc/',
  '**/*.d.jsails.ts',
  '**/*.jsails.script.ts',
]);

/** The absolute path of a project path. */
function absolute(rootDir: string, file: string): string {
  return join(rootDir, ...file.split('/'));
}

/** The folder scripts (`x/x.ts`) of the lowered components. */
function folderScripts(lowerings: readonly SfcLowering[]): readonly string[] {
  return lowerings
    .filter((lowering) => lowering.layout === 'folder')
    .map((lowering) => sfcFolderPaths(lowering.file).script);
}

/** The components (by project path) that each file of their shadows belongs to. */
function componentsOfFiles(lowerings: readonly SfcLowering[]): ReadonlyMap<string, string> {
  const owners = new Map<string, string>();
  for (const lowering of lowerings) {
    owners.set(lowering.file, lowering.file);
    for (const source of lowering.shadow?.sources ?? []) owners.set(source.name, lowering.file);
  }
  return owners;
}

/**
 * Write the source edits to their files; answers how many applied. A file
 * that changed since it was lowered is left alone.
 */
function writeEdits(
  rootDir: string,
  lowerings: readonly SfcLowering[],
  edits: readonly SourceEdit[],
): number {
  const lowered = new Map<string, string>();
  for (const lowering of lowerings) {
    for (const source of lowering.shadow?.sources ?? []) lowered.set(source.name, source.text);
  }
  let applied = 0;
  for (const file of new Set(edits.map((edit) => edit.file))) {
    const text = lowered.get(file);
    if (text === undefined || readFileSync(absolute(rootDir, file), 'utf8') !== text) continue;
    const result = applySourceEdits(
      text,
      edits.filter((edit) => edit.file === file),
    );
    if (result.applied === 0) continue;
    writeFileSync(absolute(rootDir, file), result.text);
    applied += result.applied;
  }
  return applied;
}

/** The lowerings that have a shadow. */
function lowered(lowerings: readonly SfcLowering[]): readonly SfcLowering[] {
  return lowerings.filter((lowering) => lowering.shadow !== null);
}

/**
 * The components of `lowerings` that do not type-check, every one when a
 * program failed without a diagnostic (whose output is printed).
 */
async function untypedComponents(
  options: DevCommandOptions,
  lowerings: readonly SfcLowering[],
): Promise<ReadonlySet<string>> {
  const untyped = new Set<string>();
  if (lowerings.length === 0) return untyped;
  const typed = await projectTypeErrors(options, lowerings);
  const owners = componentsOfFiles(lowerings);
  for (const error of typed.errors) {
    const owner = error.file === null ? undefined : owners.get(error.file);
    if (owner !== undefined) untyped.add(owner);
  }
  if (typed.failedSilently) {
    for (const line of typed.unparsed) options.stderr(line);
    for (const lowering of lowerings) untyped.add(lowering.file);
  }
  return untyped;
}

/** Lint the shadows of `components` with the project's config. */
async function lintShadows(
  eslint: NonNullable<LintProjectOptions['eslint']>,
  ignorePatterns: readonly string[],
  rootDir: string,
  components: readonly SfcLowering[],
): Promise<readonly EslintResult[]> {
  const shadows = new eslint.ESLint({
    ...eslint.options,
    ignorePatterns: [...ignorePatterns, ...SHADOW_IGNORES],
  });
  const results = await shadows.lintFiles(
    components.map((lowering) => absolute(rootDir, shadowPath(lowering.file))),
  );
  if (results.some(notLinted)) throw new DevErrors.Error('shadows_ignored');
  return results;
}

/**
 * The source edits of the fixes the shadows' `results` propose that
 * survive lowering each component again with them (`verifiedEdits`).
 */
function fixEdits(
  rootDir: string,
  stage: SfcStage,
  components: readonly SfcLowering[],
  results: readonly EslintResult[],
): readonly SourceEdit[] {
  const byShadow = new Map(
    components.map((lowering) => [absolute(rootDir, shadowPath(lowering.file)), lowering]),
  );
  return results.flatMap((result) => {
    const lowering = byShadow.get(result.filePath);
    const shadow = lowering?.shadow;
    if (lowering === undefined || shadow === undefined || shadow === null) return [];
    const proposed = shadowFixEdits(shadow, result.messages);
    if (proposed.length === 0) return [];
    return verifiedEdits(shadow, proposed, (texts) => {
      const again = stage.lowerWith(lowering.file, texts);
      return again.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
        ? null
        : again.shadow;
    });
  });
}

/**
 * Lint the project; see the module comment. Prints only what sync prints and
 * the components it does not lint.
 *
 * @throws `dev.eslint_not_installed`, `dev.eslint_unsupported`,
 *   `dev.shadows_ignored`, and what type-checking throws.
 */
export async function lintProject(options: LintProjectOptions): Promise<ProjectLint> {
  const { rootDir } = options;
  const eslint = options.eslint ?? {
    ESLint: await loadProjectEslint(rootDir),
    options: { cwd: rootDir },
  };
  const ignorePatterns = (eslint.options['ignorePatterns'] as readonly string[] | undefined) ?? [];
  const synced = await syncProject(options);
  if (synced.code !== 0) {
    return { code: 1, messages: [], generated: [], untyped: [], failed: 0, fixed: 0 };
  }

  let lowerings = lowered(synced.lowerings);
  let { stage, failed } = synced;

  // ESLint reads ignore patterns relative to its working directory.
  const cwd = typeof eslint.options['cwd'] === 'string' ? eslint.options['cwd'] : process.cwd();
  const patterns = options.patterns ?? ['.'];
  let authorResults: readonly EslintResult[] = [];
  if (patterns.length > 0) {
    const author = new eslint.ESLint({
      ...eslint.options,
      fix: options.fix === true,
      errorOnUnmatchedPattern: false,
      ignorePatterns: [
        ...ignorePatterns,
        '**/.jsails/**',
        ...folderScripts(synced.lowerings).map((file) =>
          toPosixId(relative(cwd, absolute(rootDir, file))),
        ),
      ],
    });
    authorResults = await author.lintFiles(patterns);
    if (options.fix === true) await eslint.ESLint.outputFixes(authorResults);
  }
  // After the author's files are fixed: a component reads what they declare.
  let untyped = await untypedComponents(options, lowerings);

  // The shadows' results, and the lowerings they were linted from, which
  // alone map them: after a fix the files hold other text.
  let shadowResults: readonly EslintResult[] = [];
  let linted: readonly SfcLowering[] = [];
  let fixed = 0;
  let syncFailed = false;
  for (let pass = 0; ; pass += 1) {
    linted = lowerings.filter((lowering) => !untyped.has(lowering.file));
    shadowResults =
      linted.length === 0 ? [] : await lintShadows(eslint, ignorePatterns, rootDir, linted);
    if (options.fix !== true || pass === FIX_PASSES || stage === null) break;
    const edits = fixEdits(rootDir, stage, linted, shadowResults);
    const applied = writeEdits(rootDir, linted, edits);
    if (applied === 0) break;
    fixed += applied;
    const again = await syncProject({ ...options, stdout: () => undefined });
    if (again.code !== 0) {
      syncFailed = true;
      break;
    }
    ({ stage, failed } = again);
    lowerings = lowered(again.lowerings);
    untyped = await untypedComponents(options, lowerings);
  }
  for (const file of [...untyped].sort()) {
    options.stderr(`${file}: not linted, it does not type-check (jsails typecheck shows why)`);
  }

  const remapped = remapLintResults([...authorResults, ...shadowResults], {
    root: rootDir,
    sources: linted,
  });
  const code =
    remapped.messages.some((message) => message.severity === 'error') ||
    untyped.size > 0 ||
    failed > 0 ||
    syncFailed
      ? 1
      : 0;
  return {
    code,
    messages: remapped.messages,
    generated: remapped.generated,
    untyped: [...untyped].sort(),
    failed,
    fixed,
  };
}

/** One message as the build prints a diagnostic. */
export function formatLintMessage(message: RemappedLintMessage): string {
  const where =
    message.position === null
      ? message.file
      : `${message.file}:${message.position.line}:${message.position.column}`;
  return `${where}: ${message.severity} ${message.ruleId ?? 'eslint'}: ${message.message}`;
}

/**
 * `jsails lint`: lint the project and print what it reports; resolves the
 * exit code.
 *
 * @throws `dev.eslint_not_installed`, `dev.eslint_unsupported`,
 *   `dev.shadows_ignored`, `dev.typescript_not_installed`, `dev.no_program`.
 * @internal
 */
export async function runLint(options: DevLintOptions): Promise<number> {
  const linted = await lintProject(options);
  for (const message of linted.messages) {
    for (const line of formatLintMessage(message).split('\n')) options.stdout(line);
  }
  if (linted.generated.length > 0) {
    options.stderr(
      `jsails lint: ${linted.generated.length} message(s) in code the .jsails compiler generated were left out (sfc_internal): a compiler bug, please report it`,
    );
  }
  const errors = linted.messages.filter((message) => message.severity === 'error').length;
  const warnings = linted.messages.length - errors;
  const fixes = linted.fixed === 0 ? '' : `, ${linted.fixed} .jsails fix(es) applied`;
  const unchecked = [
    ...(linted.untyped.length === 0 ? [] : [`${linted.untyped.length} component(s) not linted`]),
    ...(linted.failed === 0 ? [] : [`${linted.failed} not lowered`]),
  ].map((part) => `, ${part}`);
  options.stdout(
    linted.code === 0 && errors + warnings === 0
      ? `jsails lint: no problems${fixes}.`
      : `jsails lint: ${errors} error(s), ${warnings} warning(s)${unchecked.join('')}${fixes}.`,
  );
  return linted.code;
}
