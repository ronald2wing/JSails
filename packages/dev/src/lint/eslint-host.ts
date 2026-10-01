/**
 * The ESLint a project installs, which `jsails lint` runs with the project's
 * own flat config (docs/design/sfc.md §4).
 *
 * ESLint is the app's development dependency, not `@jsails/dev`'s: it is
 * resolved from the project root, as `jsails typecheck` resolves `tsc`, and
 * described here by the few members `jsails lint` uses, so no declaration of
 * this package names a package it does not depend on.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { DevErrors } from '../commands/dev-errors.js';

/** The first ESLint major whose `ESLint` class reads a flat config and takes `ignorePatterns`. */
const FLAT_MAJOR = 9;

/** A fix ESLint proposes: replace the range of the linted text with `text`. */
export interface EslintFix {
  readonly range: readonly [number, number];
  readonly text: string;
}

/**
 * One message of a lint result. Lines and columns are 1-based (UTF-16
 * columns); the end is exclusive. A message without a line is about the file
 * as a whole (an explicitly named file the config ignores).
 */
export interface EslintMessage {
  readonly ruleId: string | null;
  /** 1 a warning, 2 an error. */
  readonly severity: number;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly fatal?: boolean;
  readonly fix?: EslintFix;
}

/** The lint result of one file. */
export interface EslintResult {
  /** The absolute path of the file. */
  readonly filePath: string;
  readonly messages: readonly EslintMessage[];
  /** The fixed text, when fixing changed the file. */
  readonly output?: string;
}

/** An `ESLint` instance. */
export interface EslintInstance {
  lintFiles(patterns: readonly string[]): Promise<EslintResult[]>;
}

/** The `ESLint` class: what `jsails lint` constructs it with is the class's own options. */
export interface EslintClass {
  new (options: Readonly<Record<string, unknown>>): EslintInstance;
  readonly version: string;
  outputFixes(results: readonly EslintResult[]): Promise<void>;
}

/**
 * Whether a result says ESLint did not lint the file at all: the one
 * file-level warning it gives a file passed by name that its config ignores
 * or no config object matches.
 */
export function notLinted(result: EslintResult): boolean {
  return result.messages.some(
    (message) =>
      message.ruleId === null &&
      message.line === undefined &&
      message.fatal !== true &&
      message.severity === 1,
  );
}

/**
 * The `ESLint` class of the project at `rootDir`.
 *
 * @throws `dev.eslint_not_installed`; `dev.eslint_unsupported` below ESLint 9.
 */
export async function loadProjectEslint(rootDir: string): Promise<EslintClass> {
  let entry: string;
  try {
    entry = createRequire(join(rootDir, 'package.json')).resolve('eslint');
  } catch (error) {
    throw new DevErrors.Error('eslint_not_installed', {}, { cause: error });
  }
  const module = (await import(pathToFileURL(entry).href)) as { readonly ESLint?: unknown };
  const candidate = module.ESLint;
  if (typeof candidate !== 'function') throw new DevErrors.Error('eslint_unsupported');
  const members = candidate as unknown as {
    readonly version?: unknown;
    readonly outputFixes?: unknown;
  };
  const major = Number.parseInt(String(members.version), 10);
  if (typeof members.outputFixes !== 'function' || !(major >= FLAT_MAJOR)) {
    throw new DevErrors.Error('eslint_unsupported');
  }
  return candidate as unknown as EslintClass;
}
