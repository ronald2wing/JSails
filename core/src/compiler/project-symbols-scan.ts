/**
 * The project's own symbols: which named value exports of the autoload
 * directories (`app/`, `server/`, `shared/`, ...) are bare names, and on which
 * side.
 *
 * The scan is **source-driven**: a module is parsed, never imported. A build
 * scan must not execute application code, and the declarations it feeds reach
 * `tsc` before any module is evaluated. `export *` is expanded within the
 * scanned set, so a re-exported symbol is a bare name too.
 *
 * It is two pure halves the build's project index calls: {@link
 * parseAutoloadExports} reads one module's direct exports from its source, and
 * {@link resolveAutoloadRegistry} resolves a whole file set from those cached
 * exports. Neither reads a file. Which name wins is not decided here: the
 * symbol table refuses a name with two providers.
 */

import { dirname, join, normalize } from 'node:path';

import { asNode, asNodeArray, nodeName, parseModule, type EstreeNode } from './estree.js';

import {
  AUTOLOADABLE_PREFIXES,
  AUTOLOAD_SYMBOL_FILTERS,
  AUTOLOAD_DIRECTORIES,
  type AutoloadContext,
} from './conventions.js';
import { isSfcComponentPart } from '../routing/component-parts.js';
import { compareStrings } from '../support/compare-strings.js';
import { JsailsError } from '../errors/jsails-error.js';

/* ------------------------------------------------------------------ */
/*  Types                                                             */
/* ------------------------------------------------------------------ */

/** Re-exported so consumers of the scanner keep importing their context type here. */
export type { AutoloadContext };

/** Error codes for {@link AutoloadError}. */
export type AutoloadErrorCode = 'unparseable' | 'invalid_symbol_name';

/** A single named export discovered in an autoloadable module. */
export interface AutoloadSymbol {
  readonly name: string;
  readonly context: AutoloadContext;
  /** Absolute source path; consumers rewrite the extension to its compiled form. */
  readonly file: string;
}

/** One source module in an autoload directory. */
export interface AutoloadEntry {
  readonly file: string; // absolute
  readonly relative: string; // posix-relative to rootDir
  readonly context: AutoloadContext;
  readonly autoloadable: boolean;
  readonly symbols: readonly AutoloadSymbol[];
}

/**
 * Frozen, deterministic scan result.
 *
 * @internal
 */
export interface AutoloadRegistry {
  readonly entries: readonly AutoloadEntry[];
}

/** Regular expression for a legal JavaScript identifier name. */
const IDENTIFIER_RE = /^[$_a-zA-Z][$\w]*$/;

/** A known source extension, anchored at the end of a path. Order matters. */
const MODULE_EXTENSION_RE = /\.(tsx|ts|mtsx|mts|jsx|mjs|js)$/;

/* ------------------------------------------------------------------ */
/*  Error                                                              */
/* ------------------------------------------------------------------ */

/** Raised when a scanned module cannot be read/parsed or violates a uniqueness rule. */
export class AutoloadError extends JsailsError {
  constructor(
    readonly code: AutoloadErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A module's direct `export`s: named exports, `export *` specifiers, and which
 * of the named ones are another module's export of the same name.
 *
 * @internal
 */
export interface AutoloadFileExports {
  readonly names: readonly string[];
  readonly stars: readonly string[];
  /** `export { name } from 'specifier'`: the name and the specifier. */
  readonly forwards: readonly { readonly name: string; readonly specifier: string }[];
}

/** No exports: a module whose source does not parse and is not autoloadable. */
const NO_EXPORTS: AutoloadFileExports = Object.freeze({
  names: Object.freeze([]),
  stars: Object.freeze([]),
  forwards: Object.freeze([]),
});

/**
 * One source module of an autoload directory, with its parsed direct exports.
 *
 * @internal
 */
export interface AutoloadSourceFile {
  /** Absolute source path. */
  readonly absolute: string;
  /** Posix path relative to the project root. */
  readonly relative: string;
  readonly context: AutoloadContext;
  readonly autoloadable: boolean;
  /** Its direct exports ({@link readAutoloadExports}). */
  readonly exports: AutoloadFileExports;
}

/**
 * The autoload context of the project file at posix path `relative`, or
 * `undefined` when it lies in no autoload directory.
 */
export function autoloadContextOf(relative: string): AutoloadContext | undefined {
  const top = relative.split('/')[0];
  return AUTOLOAD_DIRECTORIES.find(([directory]) => directory === top)?.[1];
}

/**
 * Whether the project file at posix path `relative` contributes symbols. A
 * part of a `.jsails` component (a folder's `x.ts`, a `x.server.ts`) is never
 * projected: its exports are the component's, not app-wide symbols. `exists`
 * answers whether a project path exists.
 */
export function isAutoloadablePath(relative: string, exists: (path: string) => boolean): boolean {
  if (isSfcComponentPart(relative, exists)) {
    return false;
  }
  for (const prefix of AUTOLOADABLE_PREFIXES) {
    if (relative.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve a file set into the frozen, deterministic registry: every
 * autoloadable module's names (its direct exports plus what `export *`
 * reaches within the set). Pure: it reads nothing.
 */
export function resolveAutoloadRegistry(files: readonly AutoloadSourceFile[]): AutoloadRegistry {
  // Keyed by the normalized path without extension: `resolveStar` builds its
  // lookup with `join`, which normalizes (to backslashes on Windows), so a file given
  // with `/` separators must be keyed the same way to be found.
  const byModulePath = new Map<string, string>();
  const directCache = new Map<string, FileExports>();
  const projected = new Set<string>();
  for (const file of files) {
    byModulePath.set(stripExtension(normalize(file.absolute)), file.absolute);
    if (file.autoloadable) projected.add(file.absolute);
    directCache.set(file.absolute, file.exports);
  }
  const resolution: ExportResolution = {
    byModulePath,
    directCache,
    projected,
    resolvedCache: new Map(),
  };

  // Materialize the entries; a module that is not autoloadable has no symbols.
  const entries: AutoloadEntry[] = files.map((file) => ({
    file: file.absolute,
    relative: file.relative,
    context: file.context,
    autoloadable: file.autoloadable,
    symbols: file.autoloadable ? extractSymbols(file, resolution) : [],
  }));

  // Deterministic order: code-unit sort by posix `relative`.
  entries.sort((a, b) => compareStrings(a.relative, b.relative));

  // Freeze the entries array and every entry + its symbols array and symbol
  // objects, so no consumer can mutate the registry after the scan.
  Object.freeze(entries);
  for (const entry of entries) {
    for (const symbol of entry.symbols) {
      Object.freeze(symbol);
    }
    Object.freeze(entry.symbols);
    Object.freeze(entry);
  }

  return Object.freeze({ entries });
}

/**
 * The direct exports of one module of an autoload directory. An autoloadable
 * module must parse; any other is read only as a possible `export *` target,
 * so one that does not parse contributes nothing instead of failing the scan.
 */
export function readAutoloadExports(
  source: string,
  absolute: string,
  relative: string,
  autoloadable: boolean,
): AutoloadFileExports {
  if (autoloadable) return parseAutoloadExports(source, absolute, relative);
  try {
    return parseAutoloadExports(source, absolute, relative);
  } catch {
    // Not a symbol source: its exports matter only to a re-export, and a
    // module that does not parse fails the compile on its own.
    return NO_EXPORTS;
  }
}

/**
 * Parse one module's direct named value exports and `export *` specifiers
 * from its source. Type-only exports and the default export are skipped.
 *
 * @throws {@link AutoloadError} (`unparseable`, `invalid_symbol_name`) naming `relative`.
 */
export function parseAutoloadExports(
  source: string,
  absolute: string,
  relative: string,
): AutoloadFileExports {
  let program: EstreeNode;
  try {
    program = parseModule(source, absolute);
  } catch {
    throw new AutoloadError('unparseable', `failed to parse autoload module "${relative}"`);
  }
  const names: string[] = [];
  const stars: string[] = [];
  const forwards: { readonly name: string; readonly specifier: string }[] = [];
  for (const statement of asNodeArray(program.body)) {
    collectExports(statement, names, stars, relative);
    const source = asNode(statement.source);
    if (statement.type !== 'ExportNamedDeclaration' || typeof source?.value !== 'string') continue;
    for (const specifier of asNodeArray(statement.specifiers)) {
      const name = exportedName(specifier);
      if (name !== undefined && nodeName(asNode(specifier.local)) === name) {
        forwards.push(Object.freeze({ name, specifier: source.value }));
      }
    }
  }
  return Object.freeze({
    names: Object.freeze(names),
    stars: Object.freeze(stars),
    forwards: Object.freeze(forwards),
  });
}

/* ------------------------------------------------------------------ */
/*  Symbol extraction                                                  */
/* ------------------------------------------------------------------ */

/**
 * Read and parse an autoloadable module, then return its named value exports as
 * symbols (sorted by name). `export *` re-exports are expanded within the walked
 * set so a re-exported symbol is still injectable.
 */
function extractSymbols(file: AutoloadSourceFile, resolution: ExportResolution): AutoloadSymbol[] {
  const names = resolveNames(file.absolute, resolution, new Set<string>());
  const directory = file.relative.split('/')[0] ?? '';
  const filter = AUTOLOAD_SYMBOL_FILTERS[directory];
  return [...names]
    .filter((name) => filter === undefined || filter(name))
    .filter((name) => !isForwarded(file.absolute, name, resolution))
    .sort(compareStrings)
    .map((name) => ({ name, context: file.context, file: file.absolute }));
}

/**
 * Whether `name` is a symbol of another module that contributes it itself: a
 * barrel's re-export is the same binding, not a second provider.
 */
function isForwarded(absolute: string, name: string, resolution: ExportResolution): boolean {
  const direct = resolution.directCache.get(absolute) ?? NO_EXPORTS;
  const specifiers = direct.names.includes(name)
    ? direct.forwards.filter((forward) => forward.name === name).map(({ specifier }) => specifier)
    : direct.stars;
  return specifiers.some((specifier) => {
    const target = resolveStar(absolute, specifier, resolution.byModulePath);
    return (
      target !== undefined &&
      target !== absolute &&
      resolution.projected.has(target) &&
      resolveNames(target, resolution, new Set([absolute])).has(name)
    );
  });
}

/* ------------------------------------------------------------------ */
/*  Export resolution                                                  */
/* ------------------------------------------------------------------ */

type FileExports = AutoloadFileExports;

/** The walked-set indexes and memo tables one scan resolves exports through. */
interface ExportResolution {
  /** Posix module path (without extension) to absolute file. */
  readonly byModulePath: ReadonlyMap<string, string>;
  /** Parsed direct exports per module. */
  readonly directCache: Map<string, FileExports>;
  /** The modules that contribute symbols themselves. */
  readonly projected: ReadonlySet<string>;
  /** Fully resolved export names per module. */
  readonly resolvedCache: Map<string, ReadonlySet<string>>;
}

/**
 * Resolve a module's full named-export set, following `export *` re-exports.
 * Memoized per module; a cycle contributes nothing further (`visiting` guards
 * re-entry), matching ESM's own cyclic-export semantics.
 */
function resolveNames(
  absolute: string,
  resolution: ExportResolution,
  visiting: Set<string>,
): ReadonlySet<string> {
  const { byModulePath, directCache, resolvedCache } = resolution;
  const cached = resolvedCache.get(absolute);
  if (cached !== undefined) {
    return cached;
  }
  if (visiting.has(absolute)) {
    return new Set<string>();
  }
  visiting.add(absolute);

  const direct = directCache.get(absolute) ?? NO_EXPORTS;
  const names = new Set<string>(direct.names);
  for (const specifier of direct.stars) {
    const target = resolveStar(absolute, specifier, byModulePath);
    if (target === undefined) {
      continue;
    }
    for (const name of resolveNames(target, resolution, visiting)) {
      names.add(name);
    }
  }

  visiting.delete(absolute);
  resolvedCache.set(absolute, names);
  return names;
}

/** Resolve an `export *` specifier to a walked module, or `undefined` if external. */
function resolveStar(
  fromAbsolute: string,
  specifier: string,
  byModulePath: ReadonlyMap<string, string>,
): string | undefined {
  // A bare specifier (`react`, `jsails`) is external to the autoload walk.
  if (!specifier.startsWith('.')) {
    return undefined;
  }
  return byModulePath.get(stripExtension(join(dirname(fromAbsolute), specifier)));
}

/* ------------------------------------------------------------------ */
/*  Export collection                                                  */
/* ------------------------------------------------------------------ */

/**
 * Collect the exported names and `export *` specifiers from one top-level
 * statement. Type-only exports (`export type { X }`, interfaces, type aliases)
 * are skipped — they have no runtime value. The `default` export is excluded.
 */
function collectExports(
  statement: EstreeNode,
  names: string[],
  stars: string[],
  relative: string,
): void {
  if (statement.type === 'ExportNamedDeclaration') {
    if (statement.exportKind === 'type') {
      return;
    }
    const declaration = asNode(statement.declaration);
    if (declaration !== undefined) {
      for (const name of declaredNames(declaration)) {
        addName(name, names, relative);
      }
      return;
    }
    for (const specifier of asNodeArray(statement.specifiers)) {
      if (specifier.exportKind === 'type') {
        continue;
      }
      const name = exportedName(specifier);
      if (name !== undefined) {
        addName(name, names, relative);
      }
    }
    return;
  }

  if (statement.type === 'ExportAllDeclaration') {
    // `export * as ns from '...'` names a symbol; a bare `export * from '...'`
    // contributes a star specifier resolved against the walked set.
    const exported = asNode(statement.exported);
    if (exported !== undefined) {
      const name =
        nodeName(exported) ?? (typeof exported.value === 'string' ? exported.value : undefined);
      if (name !== undefined) {
        addName(name, names, relative);
      }
      return;
    }
    const source = asNode(statement.source);
    if (source !== undefined && typeof source.value === 'string') {
      stars.push(source.value);
    }
  }
}

/** The runtime names a declaration statement introduces. */
function declaredNames(declaration: EstreeNode): readonly string[] {
  // `declare function foo(): void` / `declare const x` are ambient: type-only.
  if (declaration.declare === true) {
    return [];
  }
  switch (declaration.type) {
    case 'VariableDeclaration': {
      const names: string[] = [];
      for (const declarator of asNodeArray(declaration.declarations)) {
        collectBindingNames(asNode(declarator.id), names);
      }
      return names;
    }
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
    case 'TSEnumDeclaration': {
      const name = nodeName(asNode(declaration.id));
      return name !== undefined ? [name] : [];
    }
    default:
      // Interfaces, type aliases, and namespaces are type-only.
      return [];
  }
}

/** Collect every identifier bound by a destructuring/identifier pattern. */
function collectBindingNames(node: EstreeNode | undefined, out: string[]): void {
  if (node === undefined) {
    return;
  }
  switch (node.type) {
    case 'Identifier': {
      const name = nodeName(node);
      if (name !== undefined) {
        out.push(name);
      }
      return;
    }
    case 'AssignmentPattern':
      collectBindingNames(asNode(node.left), out);
      return;
    case 'RestElement':
      collectBindingNames(asNode(node.argument), out);
      return;
    case 'ArrayPattern':
      for (const element of asNodeArray(node.elements)) {
        collectBindingNames(asNode(element), out);
      }
      return;
    case 'ObjectPattern':
      for (const property of asNodeArray(node.properties)) {
        if (property.type === 'RestElement') {
          collectBindingNames(asNode(property.argument), out);
        } else if (property.type === 'Property') {
          collectBindingNames(asNode(property.value), out);
        }
      }
      return;
    default:
      return;
  }
}

/** The exported name of a specifier: `export { x as y }` → `y`. */
function exportedName(specifier: EstreeNode): string | undefined {
  const exported = asNode(specifier.exported);
  if (exported === undefined) {
    return undefined;
  }
  if (exported.type === 'Identifier') {
    return nodeName(exported);
  }
  if (exported.type === 'Literal' && typeof exported.value === 'string') {
    return exported.value;
  }
  return undefined;
}

/** Record a named export, refusing the `default` export and non-identifier names. */
function addName(name: string, out: string[], relative: string): void {
  if (name === 'default') {
    return;
  }
  if (!IDENTIFIER_RE.test(name)) {
    throw new AutoloadError(
      'invalid_symbol_name',
      `invalid export name in autoload module "${relative}": ${JSON.stringify(name)}`,
    );
  }
  out.push(name);
}

/* ------------------------------------------------------------------ */
/*  Parsing / naming                                                   */
/* ------------------------------------------------------------------ */

/** Strip a known module extension from a path (`x/foo.ts` → `x/foo`). */
function stripExtension(path: string): string {
  return path.replace(MODULE_EXTENSION_RE, '');
}
