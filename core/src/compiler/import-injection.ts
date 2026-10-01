/**
 * Import injection: the one transform that turns a bare name into a real named
 * import of its provider.
 *
 * A module's free identifiers (`scope-walker.ts`: never a shadowed name, a type
 * position or a property) that the symbol table offers on the emit site's side
 * are imported from their providers, at the top of the module after a hashbang
 * and a directive prologue. Nothing is ever put on `globalThis`.
 *
 * The transform is pure: text to text, with the source map the bundler
 * composes.
 */

import { posix } from 'node:path';

import { RolldownMagicString } from 'rolldown';
import { parseSync, type ESTree } from 'rolldown/utils';

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { compareStrings } from '../support/compare-strings.js';
import { collectUnmatchedIdentifiers } from './scope-walker.js';
import type { SymbolEntry, SymbolSide, SymbolTable } from './symbol-table.js';

const INJECTION_ERRORS = {
  unparseable: {
    kind: 'invalid',
    message: 'could not parse {file}',
    context: { file: 'relative-path' },
  },
} as const;

/**
 * Import injection's codes, `injection.*`.
 *
 * @internal
 */
export const InjectionErrors: ErrorRegistry<'injection', typeof INJECTION_ERRORS> = defineErrors(
  'injection',
  INJECTION_ERRORS,
);

/** One injected import. */
export interface InjectedImport {
  readonly name: string;
  readonly from: string;
}

/** A version 3 source map of an injected module. */
export interface InjectionSourceMap {
  readonly version: 3;
  readonly sources: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

/** Outcome of {@link injectImportsWithMap}. */
export interface InjectionResult {
  readonly code: string;
  readonly injected: readonly InjectedImport[];
  readonly map: InjectionSourceMap;
}

/** Options for {@link injectImportsWithMap}. */
export interface InjectionOptions {
  /** What the module is called in a message: a path relative to the project root. */
  readonly file: string;
  /** The name the parser reads the language from, when `file` does not say it. */
  readonly parseAs?: string;
  readonly table: SymbolTable;
  readonly side: SymbolSide;
  /** The specifier that imports the project file at `path` from this module. */
  readonly specifierOf: (path: string) => string;
}

/** Parse `code`, refusing a syntax error value-free. */
function parse(code: string, file: string, parseAs: string): ESTree.Program {
  try {
    const result = parseSync(parseAs, code, { sourceType: 'module' });
    if (!result.errors.some((error) => error.severity === 'Error')) return result.program;
  } catch {
    // The parser's message holds source text; the typed error below names the file.
  }
  throw new InjectionErrors.Error('unparseable', { file });
}

/**
 * The order injected imports are written, and so evaluated, in: packages, then
 * project files, each by specifier or path. It never depends on the importing
 * module, so the build's cycle check reads the order the module will have.
 */
export function compareProviders(a: SymbolEntry, b: SymbolEntry): number {
  const key = (entry: SymbolEntry): string =>
    'package' in entry.source ? `0${entry.source.package}` : `1${entry.source.path}`;
  return compareStrings(key(a), key(b)) || compareStrings(a.name, b.name);
}

/** The offset after the hashbang and the directive prologue: where an import may go. */
function insertionOffset(code: string, program: ESTree.Program): number {
  let end = 0;
  if (code.startsWith('#!')) {
    const newline = code.indexOf('\n');
    end = newline < 0 ? code.length : newline + 1;
  }
  for (const statement of program.body) {
    if (statement.type !== 'ExpressionStatement') break;
    if (typeof (statement as { directive?: unknown }).directive !== 'string') break;
    end = statement.end;
  }
  if (end === 0 || code[end - 1] === '\n') return end;
  // The rest of the directive's line moves with it only when it is blank or a
  // comment; code on it stays below the imports.
  const newline = code.indexOf('\n', end);
  const rest = code.slice(end, newline < 0 ? code.length : newline);
  if (rest.trim() === '' || rest.trimStart().startsWith('//')) {
    return newline < 0 ? code.length : newline + 1;
  }
  return end;
}

/** A `'`-quoted module specifier. */
function quote(specifier: string): string {
  return `'${specifier.replace(/[\\']/g, '\\$&')}'`;
}

/** What injection adds to a module, and where. */
interface InjectionPlan {
  readonly offset: number;
  readonly text: string;
  readonly injected: readonly InjectedImport[];
}

function planInjection(code: string, options: InjectionOptions): InjectionPlan | null {
  const program = parse(code, options.file, options.parseAs ?? options.file);
  const matches: SymbolEntry[] = [];
  for (const name of collectUnmatchedIdentifiers(program)) {
    const entry = options.table.lookup(name, options.side);
    if (entry !== undefined) matches.push(entry);
  }
  if (matches.length === 0) return null;
  matches.sort(compareProviders);

  const bySpecifier = new Map<string, string[]>();
  const injected: InjectedImport[] = [];
  for (const entry of matches) {
    const from =
      'package' in entry.source ? entry.source.package : options.specifierOf(entry.source.path);
    // A `.jsails` component is its module's default export.
    const binding = entry.export === 'default' ? `default as ${entry.name}` : entry.name;
    const names = bySpecifier.get(from);
    if (names === undefined) bySpecifier.set(from, [binding]);
    else names.push(binding);
    injected.push(Object.freeze({ name: entry.name, from }));
  }
  const imports = [...bySpecifier].map(
    ([from, names]) => `import { ${names.join(', ')} } from ${quote(from)};\n`,
  );
  const offset = insertionOffset(code, program);
  const onNewLine = offset === 0 || code[offset - 1] === '\n';
  return {
    offset,
    text: (onNewLine ? '' : '\n') + imports.join(''),
    injected: Object.freeze(injected),
  };
}

/**
 * Import what `code` leaves free and the table offers, with a source map from
 * the result to `code`. Returns `null` when there is nothing to import.
 */
export function injectImportsWithMap(
  code: string,
  options: InjectionOptions,
): InjectionResult | null {
  const plan = planInjection(code, options);
  if (plan === null) return null;
  const magic = new RolldownMagicString(code);
  if (plan.offset === 0) magic.prepend(plan.text);
  else magic.appendLeft(plan.offset, plan.text);
  const generated = magic.generateMap({ hires: true, source: options.file });
  return {
    code: magic.toString(),
    injected: plan.injected,
    // Not frozen: the bundler normalizes a transform map in place.
    map: {
      version: 3,
      sources: [...generated.sources],
      names: [...generated.names],
      mappings: generated.mappings,
    },
  };
}

/** The posix specifier of `to` from the module at `from`, both relative to one root. */
export function relativeSpecifier(from: string, to: string): string {
  const relative = posix.relative(posix.dirname(from), to);
  return relative.startsWith('.') ? relative : `./${relative}`;
}
