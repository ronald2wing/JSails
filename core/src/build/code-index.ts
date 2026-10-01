/**
 * The `.jsails/index.json` code index: one source-derived description of the
 * app, written by `jsails build:meta` (from the build's project index) and
 * read by every introspection surface.
 *
 * ## What is in it
 *
 * Only facts derivable from source without importing a module: routes, models,
 * server components, and the autoload symbol table. The plugin graph, command
 * descriptors, and config keys need the resolved app config (a module import),
 * so they are not here — a consumer that needs them still loads the config.
 *
 * ## Staleness
 *
 * The index carries a content fingerprint of every source file, `.jsails`
 * files included, under the convention and autoload directories
 * ({@link isFingerprintInput}). A
 * consumer recomputes it before trusting the index, so a stale index is a
 * hard error (`stale_index`) rather than a silently wrong answer. Only
 * introspection checks it; nothing on the serving path does.
 *
 * Content hashes, not mtimes: an mtime changes on checkout, on a clock skew,
 * and on a `touch`, so it reports staleness that is not real and misses a
 * change that preserved the timestamp.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AUTOLOAD_DIRECTORIES, CONVENTION_DIRS, isIndexedSource } from '../compiler/conventions.js';
import { walkSortedFiles } from '../compiler/sorted-file-walk.js';
import { JsailsError } from '../errors/jsails-error.js';
import { compareStrings } from '../support/compare-strings.js';

/**
 * The directories the fingerprint covers: the convention directories and every
 * autoload directory, without one nested inside another so no file counts
 * twice.
 */
const FINGERPRINT_DIRS: readonly string[] = outermostDirectories([
  ...Object.values(CONVENTION_DIRS),
  ...AUTOLOAD_DIRECTORIES.map(([directory]) => directory),
]);

/** `dirs` without duplicates and without any entry nested inside another. */
function outermostDirectories(dirs: readonly string[]): readonly string[] {
  const unique = [...new Set(dirs)];
  return unique
    .filter((dir) => !unique.some((other) => other !== dir && dir.startsWith(`${other}/`)))
    .sort(compareStrings);
}

/**
 * One source file the fingerprint covers, with its content hash.
 *
 * @internal
 */
export interface FingerprintInput {
  /** Posix-relative path from the project root. */
  readonly path: string;
  /** Hex SHA-256 of the file's bytes. */
  readonly sha256: string;
}

/**
 * Whether the project file at posix path `path` is a fingerprint input: a
 * source the project index reads under a convention or autoload directory.
 */
export function isFingerprintInput(path: string): boolean {
  return isIndexedSource(path) && FINGERPRINT_DIRS.some((dir) => path.startsWith(`${dir}/`));
}

/** The fingerprint of an input list: SHA-256 over its sorted `path\0hash` lines. */
export function computeFingerprint(inputs: readonly FingerprintInput[]): string {
  const lines = [...inputs]
    .sort((a, b) => compareStrings(a.path, b.path))
    .map((input) => `${input.path}\0${input.sha256}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Hash every fingerprint input of the tree under `rootDir`. */
function collectInputHashes(rootDir: string): readonly FingerprintInput[] {
  const inputs: FingerprintInput[] = [];
  for (const dir of FINGERPRINT_DIRS) {
    for (const relative of walkSortedFiles(join(rootDir, dir))) {
      const path = `${dir}/${relative}`;
      if (!isFingerprintInput(path)) continue;
      const sha256 = createHash('sha256')
        .update(readFileSync(join(rootDir, dir, relative), 'utf8'))
        .digest('hex');
      inputs.push({ path, sha256 });
    }
  }
  return inputs;
}

/** The artifact file name, relative to `.jsails/`. */
export const CODE_INDEX_FILE = 'index.json';

/** Schema version of the index. Bumping it invalidates every existing one. */
export const CODE_INDEX_VERSION = 2;

/**
 * A page or API route, as the index records it.
 *
 * @internal
 */
export interface IndexedRoute {
  readonly kind: 'page' | 'api';
  readonly route: string;
  readonly dynamic: boolean;
  readonly catchAll: boolean;
  readonly optionalCatchAll: boolean;
  readonly params: readonly string[];
  /** Project-relative source path. */
  readonly file: string;
  /** Number of layout modules wrapping the route. */
  readonly layoutCount: number;
}

/** A model, as the index records it. */
export interface IndexedModel {
  readonly className: string;
  readonly tableName: string;
  readonly fields: readonly IndexedField[];
}

/** A model field: a column or a relation. */
export interface IndexedField {
  readonly field: 'column' | 'relation';
  readonly name: string;
  readonly kind: string;
  readonly nullable?: boolean;
  readonly target?: string;
}

/** A server component, as the index records it. */
export interface IndexedComponent {
  /** The id it is served and signed under. */
  readonly id: string;
  readonly exportName: string;
  /** Project-relative source path. */
  readonly relative: string;
}

/** A symbol a module exports for autoloading. */
export interface IndexedSymbol {
  readonly name: string;
  /** The injection namespace the symbol belongs to (`app` or `server`). */
  readonly context: string;
}

/** A module that contributes autoloadable symbols. */
export interface IndexedModule {
  readonly relative: string;
  readonly context: string;
  readonly autoloadable: boolean;
  readonly symbols: readonly IndexedSymbol[];
}

/**
 * The parsed `.jsails/index.json`.
 *
 * @internal
 */
export interface CodeIndex {
  readonly version: number;
  /** The content fingerprint of the tree this index describes ({@link computeFingerprint}). */
  readonly fingerprint: string;
  readonly routes: readonly IndexedRoute[];
  readonly models: readonly IndexedModel[];
  readonly components: readonly IndexedComponent[];
  readonly modules: readonly IndexedModule[];
}

/** An index failure. Value-free: paths are project-relative. */
export class CodeIndexError extends JsailsError {
  constructor(
    readonly code: 'missing_index' | 'invalid_index' | 'stale_index',
    message: string,
    options?: { readonly suggestion?: string },
  ) {
    super(message, options);
  }
}

/** Serialize an index as the artifact's JSON text. */
export function emitCodeIndex(index: CodeIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}

/**
 * Parse the artifact text. A malformed document or a wrong version is
 * `invalid_index` — the file was written by something other than this build
 * step.
 */
export function parseCodeIndex(raw: string): CodeIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CodeIndexError('invalid_index', 'the .jsails code index is not valid JSON', {
      suggestion: 'run "jsails build:meta" to regenerate it',
    });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new CodeIndexError('invalid_index', 'the .jsails code index is not an object');
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== CODE_INDEX_VERSION) {
    throw new CodeIndexError(
      'invalid_index',
      `the .jsails code index has version ${String(record.version)}, expected ${CODE_INDEX_VERSION}`,
      { suggestion: 'run "jsails build:meta" to regenerate it' },
    );
  }
  if (
    typeof record.fingerprint !== 'string' ||
    !Array.isArray(record.routes) ||
    !Array.isArray(record.models) ||
    !Array.isArray(record.components) ||
    !Array.isArray(record.modules)
  ) {
    throw new CodeIndexError('invalid_index', 'the .jsails code index is missing a section');
  }
  return Object.freeze({
    version: CODE_INDEX_VERSION,
    fingerprint: record.fingerprint,
    routes: record.routes as readonly IndexedRoute[],
    models: record.models as readonly IndexedModel[],
    components: record.components as readonly IndexedComponent[],
    modules: record.modules as readonly IndexedModule[],
  });
}

/**
 * Read and verify the index for the tree under `rootDir`. The fingerprint is
 * recomputed first, so a stale index is reported as `stale_index` rather
 * than returned as a wrong answer.
 */
export function readCodeIndex(rootDir: string): CodeIndex {
  let raw: string;
  try {
    raw = readFileSync(join(rootDir, '.jsails', CODE_INDEX_FILE), 'utf8');
  } catch {
    throw new CodeIndexError('missing_index', 'the .jsails code index is missing', {
      suggestion: 'run "jsails build:meta" to generate it',
    });
  }
  const index = parseCodeIndex(raw);
  if (index.fingerprint !== computeFingerprint(collectInputHashes(rootDir))) {
    throw new CodeIndexError(
      'stale_index',
      'the .jsails code index no longer matches the source tree',
      { suggestion: 'run "jsails build:meta" to regenerate it' },
    );
  }
  return index;
}

/** Whether an index artifact exists for the tree under `rootDir`. */
export function hasCodeIndex(rootDir: string): boolean {
  return existsSync(join(rootDir, '.jsails', CODE_INDEX_FILE));
}
