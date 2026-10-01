/**
 * The symbol table: every bare name a project may write, its one provider, and
 * the side it may be written on.
 *
 * `@jsails/dev` builds the table once per build from the framework's catalog,
 * the plugins' manifests and the project's own exports, and refuses a name
 * with two providers. The injector, the ambient declarations, the `.jsails`
 * scope pass and the names `jsails console` offers come from that one table,
 * so a name that type-checks is a name that is injected.
 */

import type { AutoloadSides } from '../contracts/autoload.js';
import { compareStrings } from '../support/compare-strings.js';

/**
 * Where a bare name is imported from.
 *
 * @internal
 */
export type ResolvedSource =
  /** A package specifier, imported as written (`@jsails/content`). */
  | { readonly package: string }
  /**
   * A project file, as a normalized posix path relative to the project root
   * (`ui/tag-badge.jsails`, `shared/format-date.ts`).
   */
  | { readonly path: string };

/**
 * The side a module is emitted for: `server` sees every name, `client` only
 * the names offered to both sides.
 *
 * @internal
 */
export type SymbolSide = 'server' | 'client';

/**
 * One bare name and its provider.
 *
 * @internal
 */
export interface SymbolEntry {
  readonly name: string;
  readonly sides: AutoloadSides;
  /** A package specifier, or a project file relative to the project root. */
  readonly source: ResolvedSource;
  /** Whether the export is a type too, so a declaration names both. */
  readonly type: boolean;
  /**
   * The export the name is imported as, when it is not the name itself: a
   * `.jsails` component is its module's `default`.
   */
  readonly export?: 'default';
}

/**
 * The table: one entry per name, sorted by name.
 *
 * @internal
 */
export interface SymbolTable {
  readonly entries: readonly SymbolEntry[];
  /** The provider of `name` for code emitted on `side`. */
  lookup(name: string, side: SymbolSide): SymbolEntry | undefined;
  /** The entries code emitted on `side` may name. */
  on(side: SymbolSide): readonly SymbolEntry[];
}

/** Whether `entry` may be written in code emitted on `side`. */
function offered(entry: SymbolEntry, side: SymbolSide): boolean {
  return side === 'server' || entry.sides === 'both';
}

/** Build the table over `entries`, whose names are distinct. */
export function createSymbolTable(entries: readonly SymbolEntry[]): SymbolTable {
  const sorted = [...entries].sort((a, b) => compareStrings(a.name, b.name));
  const byName = new Map(sorted.map((entry) => [entry.name, entry]));
  return Object.freeze({
    entries: Object.freeze(sorted),
    lookup(name: string, side: SymbolSide): SymbolEntry | undefined {
      const entry = byName.get(name);
      return entry !== undefined && offered(entry, side) ? entry : undefined;
    },
    on: (side: SymbolSide) => sorted.filter((entry) => offered(entry, side)),
  });
}
