/**
 * Autoload scanner: builds the project symbol registry from source.
 *
 * Scans the autoload directories (`app/`, `server/`, `shared/`, ...) under `rootDir` for source
 * modules, reads and parses each autoloadable one, extracts its named value
 * exports, classifies each symbol's injection context (`'app'` for client+server,
 * `'server'` for server-only), resolves same-context duplicate names to a bare
 * winner plus a collision set, and returns a frozen, deterministic
 * {@link AutoloadRegistry}.
 *
 * The scan is **source-driven**: a module is parsed with `parseSync`, never
 * imported. A build scan must not execute application code — running a module's
 * top-level side effects at scan time turns a syntax-level discovery pass into a
 * runtime dependency, and the emitted declaration files feed `tsc` before any
 * module is ever evaluated. `export *` is expanded within the walked set so a
 * re-exported symbol is still injectable.
 *
 * The registry feeds import injection and the generated declarations; nothing
 * here is re-exported from a public barrel. Importing this module is inert — no
 * directories are walked until {@link scanAutoload} is called.
 *
 * The scan is two pure halves the build's project index calls one file at a
 * time: {@link parseAutoloadExports} reads one module's direct exports from
 * its source, and {@link resolveAutoloadRegistry} resolves a whole file set
 * (expanding `export *` and picking each name's winner) from those cached
 * exports. {@link scanAutoload} is the walk that feeds them.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { asNode, asNodeArray, nodeName, parseModule, type EstreeNode } from './estree.js';

import {
  AUTOLOADABLE_PREFIXES,
  AUTOLOAD_SYMBOL_FILTERS,
  AUTOLOAD_DIRECTORIES,
  SOURCE_EXTENSIONS,
  type AutoloadContext,
} from './conventions.js';
import { isSfcComponentPart } from '../routing/component-parts.js';
import { walkSortedFiles } from './sorted-file-walk.js';
import { isRecord } from '../json/shape.js';
import { compareStrings } from '../support/compare-strings.js';
import { JsailsError } from '../errors/jsails-error.js';

/* ------------------------------------------------------------------ */
/*  Types                                                             */
/* ------------------------------------------------------------------ */

/** Re-exported so consumers of the scanner keep importing their context type here. */
export type { AutoloadContext };

/**
 * Error codes for {@link AutoloadError}. `unparseable` and
 * `invalid_symbol_name` come from scanning source; `invalid_registry` and
 * `registry_missing` come from reading the serialized artifact.
 */
export type AutoloadErrorCode =
  'unparseable' | 'invalid_symbol_name' | 'invalid_registry' | 'registry_missing';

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
 * Per-name index: the same identifier may exist in both `'app'` and `'server'`
 * (disjoint injection namespaces), so the value is itself a context→symbol map.
 * A bare name→symbol map would silently drop one context.
 */
export type AutoloadSymbolIndex = ReadonlyMap<string, ReadonlyMap<AutoloadContext, AutoloadSymbol>>;

/**
 * Collision index: keyed by bare name, the value is the full duplicate set of
 * symbols that declared that name within a single context — the bare winner
 * first, then every loser, sorted by `relative` path. Only names with MORE THAN
 * ONE same-context symbol appear; the legitimate cross-context case (the same
 * name in `'app'` and `'server'`) is never a collision and stays in `byName`.
 */
export type AutoloadCollisionMap = ReadonlyMap<string, readonly AutoloadSymbol[]>;

/**
 * The resolved name index: `byName` holds the bare winner per name+context;
 * `collisions` holds the same-context duplicate sets that did not win. Both the
 * live scan ({@link buildByName}) and the serialized artifact
 * ({@link parseAutoloadJson}) produce this identical shape.
 */
interface AutoloadResolvedIndex {
  readonly byName: AutoloadSymbolIndex;
  readonly collisions: AutoloadCollisionMap;
}

/**
 * Frozen, deterministic scan result.
 *
 * @internal
 */
export interface AutoloadRegistry extends AutoloadResolvedIndex {
  readonly entries: readonly AutoloadEntry[];
}

/* ------------------------------------------------------------------ */
/*  Scanner                                                            */
/* ------------------------------------------------------------------ */

/** Options for {@link scanAutoload}. */
interface ScanAutoloadOptions {
  /**
   * File extensions accepted as source modules. Defaults to the
   * TypeScript/JavaScript source set, mirroring component resolution. */
  readonly extensions?: ReadonlySet<string>;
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

/* ------------------------------------------------------------------ */
/*  Main entry point                                                   */
/* ------------------------------------------------------------------ */

/**
 * Scan the autoload directories under `rootDir` and return a frozen, deterministic
 * {@link AutoloadRegistry}. The scanner reads and parses every source module in
 * an autoloadable directory to read its named value exports — it never imports
 * a module, so no application code runs at scan time.
 *
 * Scan is **inert until called**; importing this module never walks
 * directories, reads modules, or opens connections. */
export async function scanAutoload(
  rootDir: string,
  options: ScanAutoloadOptions = {},
): Promise<AutoloadRegistry> {
  const extensions = options.extensions ?? SOURCE_EXTENSIONS;
  const files: AutoloadSourceFile[] = [];
  for (const [directory, context] of AUTOLOAD_DIRECTORIES) {
    for (const nested of walkSortedFiles(join(rootDir, directory), { extensions })) {
      // A declaration file carries no runtime exports and is not a module.
      if (nested.endsWith('.d.ts')) {
        continue;
      }
      const relative = `${directory}/${nested}`;
      const absolute = join(rootDir, relative);
      const autoloadable = isAutoloadablePath(relative, (path) =>
        existsSync(join(rootDir, ...path.split('/'))),
      );
      files.push({
        absolute,
        relative,
        context,
        autoloadable,
        exports: readAutoloadExports(
          readSource(absolute, relative),
          absolute,
          relative,
          autoloadable,
        ),
      });
    }
  }
  return resolveAutoloadRegistry(files);
}

/**
 * A module's direct `export`s: named exports plus `export *` specifiers.
 *
 * @internal
 */
export interface AutoloadFileExports {
  readonly names: readonly string[];
  readonly stars: readonly string[];
}

/** No exports: a module whose source does not parse and is not autoloadable. */
const NO_EXPORTS: AutoloadFileExports = Object.freeze({
  names: Object.freeze([]),
  stars: Object.freeze([]),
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
 * reaches within the set), each name's bare winner, and the same-context
 * collisions. Pure: it reads nothing.
 */
export function resolveAutoloadRegistry(files: readonly AutoloadSourceFile[]): AutoloadRegistry {
  const byModulePath = new Map<string, string>();
  const directCache = new Map<string, FileExports>();
  for (const file of files) {
    byModulePath.set(stripExtension(file.absolute), file.absolute);
    directCache.set(file.absolute, file.exports);
  }
  const resolution: ExportResolution = {
    byModulePath,
    directCache,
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

  // Resolve the name index: the bare winner per name+context plus the
  // same-context collision sets. `buildByName` returns a fully-frozen result.
  const { byName, collisions } = buildByName(entries);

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

  return Object.freeze({ entries, byName, collisions });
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

/** Read one module's source, value-free on failure. */
function readSource(absolute: string, relative: string): string {
  try {
    return readFileSync(absolute, 'utf8');
  } catch {
    throw new AutoloadError('unparseable', `failed to read autoload module "${relative}"`);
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
  for (const statement of asNodeArray(program.body)) {
    collectExports(statement, names, stars, relative);
  }
  return Object.freeze({ names: Object.freeze(names), stars: Object.freeze(stars) });
}

/* ------------------------------------------------------------------ */
/*  Serialized registry (build artifact)                               */
/* ------------------------------------------------------------------ */

/**
 * Schema version of the `.jsails/autoload.json` artifact. Bumping it is a
 * breaking change: {@link parseAutoloadJson} refuses any other value, so a
 * stale artifact from an older build fails loudly instead of being misread.
 */
export const AUTOLOAD_JSON_VERSION = 1;

/** One autoloadable module in the serialized registry. */
interface AutoloadJsonEntry {
  /** Posix-relative source path (relative to the project root). */
  readonly file: string;
  readonly context: AutoloadContext;
  /** The module's autoloadable named exports. */
  readonly symbols: readonly string[];
}

/** The serialized autoload registry written by `jsails build:meta`. */
interface AutoloadJsonDocument {
  readonly version: number;
  readonly entries: readonly AutoloadJsonEntry[];
}

/**
 * Project a live scan registry onto its serialized form. Only autoloadable
 * entries carrying symbols are kept: the consuming Vite transform needs the
 * symbol→module mapping, not the full walk. The build scan is the single
 * producer; {@link parseAutoloadJson} is the single consumer, so the on-disk
 * format has exactly one definition.
 */
export function toAutoloadJson(registry: AutoloadRegistry): AutoloadJsonDocument {
  const entries = registry.entries
    .filter((entry) => entry.autoloadable && entry.symbols.length > 0)
    .map((entry) => ({
      file: entry.relative,
      context: entry.context,
      symbols: entry.symbols.map((symbol) => symbol.name),
    }));
  return { version: AUTOLOAD_JSON_VERSION, entries };
}

/**
 * Parse a serialized registry back into the resolved name index the Vite
 * transform consumes. Source paths are stored relative (the artifact is
 * portable) and are re-absolutized against `rootDir`. Every malformation — an
 * unknown version, a non-array `entries`, or a wrong entry shape — raises a
 * value-free {@link AutoloadError}: the raw document is never echoed.
 *
 * The artifact can encode a collision (two same-context entries naming the same
 * symbol), so this applies the same winner + collision resolution as
 * {@link buildByName} and returns the identical `{ byName, collisions }` shape.
 * Entries are re-sorted by `relative` before resolution so the winner rule does
 * not depend on the (untrusted) document order.
 */
export function parseAutoloadJson(document: unknown, rootDir: string): AutoloadResolvedIndex {
  if (!isRecord(document) || document.version !== AUTOLOAD_JSON_VERSION) {
    throw new AutoloadError('invalid_registry', 'unsupported autoload registry version');
  }
  if (!Array.isArray(document.entries)) {
    throw new AutoloadError('invalid_registry', 'autoload registry entries must be an array');
  }

  const entries: AutoloadJsonEntry[] = [];
  for (const raw of document.entries) {
    entries.push(parseAutoloadEntry(raw));
  }
  // Canonical order matches `scanAutoload`: relative-sorted, so the winner rule
  // is identical whether the index came from a live scan or the artifact.
  entries.sort((a, b) => compareStrings(a.file, b.file));

  const modules = entries.map((entry) => ({
    relative: entry.file,
    symbols: entry.symbols.map((name) =>
      Object.freeze({ name, context: entry.context, file: join(rootDir, entry.file) }),
    ),
  }));

  return buildByName(modules);
}

/** Validate one serialized entry, refusing any shape the producer never emits. */
function parseAutoloadEntry(raw: unknown): AutoloadJsonEntry {
  if (!isRecord(raw)) {
    throw new AutoloadError('invalid_registry', 'malformed autoload registry entry');
  }
  const { file, context, symbols } = raw;
  if (typeof file !== 'string' || !isContext(context) || !isStringArray(symbols)) {
    throw new AutoloadError('invalid_registry', 'malformed autoload registry entry');
  }
  return { file, context, symbols };
}

/** True for a non-null object usable as a record. */

/** True for a valid injection context literal. */
function isContext(value: unknown): value is AutoloadContext {
  return value === 'app' || value === 'server';
}

/** True for an array whose every element is a string. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/* ------------------------------------------------------------------ */
/*  Classification                                                     */
/* ------------------------------------------------------------------ */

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
    .sort(compareStrings)
    .map((name) => ({ name, context: file.context, file: file.absolute }));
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

/* ------------------------------------------------------------------ */
/*  Name resolution                                                    */
/* ------------------------------------------------------------------ */

/**
 * A module's contribution to name resolution: its canonical `relative` path and
 * its symbols. Both `AutoloadEntry` (the live scan) and a parsed JSON entry map
 * onto this shape, so one resolution rule serves both producers.
 */
interface NameResolutionModule {
  readonly relative: string;
  readonly symbols: readonly AutoloadSymbol[];
}

/**
 * Build the resolved name index from symbol-bearing modules in canonical
 * (relative-sorted) order.
 *
 * For each name + context the FIRST symbol encountered is the bare winner and
 * occupies `byName`; every later same-context symbol is a collision. The
 * collision value for a name is the winner-plus-losers of each colliding
 * context, each context's set sorted by `relative` (then name, constant per
 * key) and contexts ordered `'app'` before `'server'`. A name present once per
 * context never enters `collisions` — the cross-context case (same name in
 * `'app'` and `'server'`) is legitimate and both contexts stay in `byName`.
 *
 * The caller owns the order: `scanAutoload` passes entries already sorted by
 * `compareStrings(relative)`, and `parseAutoloadJson` re-sorts its entries the
 * same way, so both paths produce identical output for the same tree.
 */
function buildByName(modules: readonly NameResolutionModule[]): AutoloadResolvedIndex {
  // Map each symbol's absolute file back to its relative path, so collision sets
  // can be sorted by `relative` independent of input order.
  const relativeByFile = new Map<string, string>();
  for (const module of modules) {
    for (const symbol of module.symbols) {
      relativeByFile.set(symbol.file, module.relative);
    }
  }

  const byName = new Map<string, Map<AutoloadContext, AutoloadSymbol>>();
  // Per name, per colliding context: the winner plus every loser, in discovery
  // order. Populated only when a name has more than one same-context symbol.
  const losersByName = new Map<string, Map<AutoloadContext, AutoloadSymbol[]>>();

  for (const module of modules) {
    for (const symbol of module.symbols) {
      let contexts = byName.get(symbol.name);
      if (contexts === undefined) {
        contexts = new Map<AutoloadContext, AutoloadSymbol>();
        byName.set(symbol.name, contexts);
      }
      const winner = contexts.get(symbol.context);
      if (winner === undefined) {
        contexts.set(symbol.context, symbol);
        continue;
      }
      let byContext = losersByName.get(symbol.name);
      if (byContext === undefined) {
        byContext = new Map<AutoloadContext, AutoloadSymbol[]>();
        losersByName.set(symbol.name, byContext);
      }
      let group = byContext.get(symbol.context);
      if (group === undefined) {
        group = [winner];
        byContext.set(symbol.context, group);
      }
      group.push(symbol);
    }
  }

  const collisions = new Map<string, readonly AutoloadSymbol[]>();
  for (const [name, byContext] of losersByName) {
    const ordered = [...byContext.keys()].sort(compareStrings);
    const list: AutoloadSymbol[] = [];
    for (const context of ordered) {
      const group = byContext.get(context) ?? [];
      group.sort((a, b) => {
        const byRelative = compareStrings(
          relativeByFile.get(a.file) ?? '',
          relativeByFile.get(b.file) ?? '',
        );
        return byRelative !== 0 ? byRelative : compareStrings(a.name, b.name);
      });
      list.push(...group);
    }
    collisions.set(name, Object.freeze(list));
  }

  for (const contexts of byName.values()) {
    Object.freeze(contexts);
  }

  return Object.freeze({
    byName: Object.freeze(byName),
    collisions: Object.freeze(collisions),
  });
}
