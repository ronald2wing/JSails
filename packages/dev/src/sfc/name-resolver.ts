/**
 * Name resolution for `.jsails` templates and `<script setup>`: the step of
 * the scope rule (sfc-plan §2.5) after the file's own bindings and the kind's
 * names, and before the JS built-ins.
 *
 * A {@link NameResolver} answers, for a name the file leaves free, the module
 * that exports it. The compiler imports it under that name, so a resolved
 * name is an ordinary identifier in the generated module. A resolved module
 * may be another `.jsails` file (`ui/tag-badge.jsails`, default export). The
 * resolver is passed in, so the lowering stays pure: a fixed table
 * ({@link nameTable}) in tests, the project's symbol table
 * ({@link symbolTableResolver}) in the build, the one table the injector
 * reads, so a name a template resolves is the name a module gets injected.
 *
 * The built-in list is fixed and holds no `lib.dom` name, so a prop called
 * `name` or `status` never binds to `window.name`; `globalThis.x` is the
 * explicit escape.
 */

import type { ResolvedSource, SymbolSide, SymbolTable } from 'jsails/build';

export type { ResolvedSource } from 'jsails/build';

/** A free name resolved to a module export. */
export interface ResolvedName {
  readonly source: ResolvedSource;
  /** The export to import: a name, or `default`. */
  readonly export: string;
}

/** Resolves a name a `.jsails` file leaves free, or returns `undefined`. */
export interface NameResolver {
  resolve(name: string): ResolvedName | undefined;
}

/** A resolver that resolves nothing. */
export const EMPTY_RESOLVER: NameResolver = Object.freeze({ resolve: () => undefined });

/**
 * The symbol table as the catalog step of the scope rule, for code emitted
 * on `side`: a name the table offers there is an import and never a prop.
 */
export function symbolTableResolver(table: SymbolTable, side: SymbolSide): NameResolver {
  return Object.freeze({
    resolve(name: string): ResolvedName | undefined {
      const entry = table.lookup(name, side);
      return entry === undefined
        ? undefined
        : Object.freeze({ source: entry.source, export: entry.export ?? name });
    },
  });
}

/** A resolver over a fixed table of names. */
export function nameTable(entries: Readonly<Record<string, ResolvedName>>): NameResolver {
  const table = new Map(Object.entries(entries));
  return Object.freeze({ resolve: (name: string) => table.get(name) });
}

/**
 * The JS built-ins a template or setup may name without a binding (step 6
 * of the scope rule). Anything else free and unresolved is a prop.
 */
export const BUILTIN_NAMES: ReadonlySet<string> = new Set([
  'Array',
  'BigInt',
  'Boolean',
  'Date',
  'Error',
  'Infinity',
  'Intl',
  'JSON',
  'Map',
  'Math',
  'NaN',
  'Number',
  'Object',
  'Promise',
  'RangeError',
  'RegExp',
  'Set',
  'String',
  'Symbol',
  'TypeError',
  'URL',
  'URLSearchParams',
  'decodeURIComponent',
  'encodeURIComponent',
  'globalThis',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'undefined',
]);

/**
 * The import specifier of `source` from the file `fromFile` (both project
 * paths): a package as written; a project file relative to the importer,
 * with a TypeScript extension written `.js` as NodeNext resolves it, and a
 * `.jsails` file kept as it is (its shadow's bridge answers it, and the
 * bundler compiles it).
 */
export function importSpecifier(fromFile: string, source: ResolvedSource): string {
  if ('package' in source) return source.package;
  const from = fromFile.split('/').slice(0, -1);
  const to = source.path.split('/');
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) {
    shared += 1;
  }
  const up = from.length - shared;
  const relative = [...Array<string>(up).fill('..'), ...to.slice(shared)].join('/');
  const specifier = up === 0 ? `./${relative}` : relative;
  return specifier.replace(/\.(?:ts|tsx|mts|cts)$/, (extension) =>
    extension === '.mts' ? '.mjs' : extension === '.cts' ? '.cjs' : '.js',
  );
}
