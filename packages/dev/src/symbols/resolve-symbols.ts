/**
 * The project's symbol table: the framework's bare names, the installed
 * plugins', and the project's own exports, each name with exactly one provider.
 *
 * Two providers of one name is an error that names both, whichever kinds they
 * are: a name that silently meant one of two things is what injection exists
 * to rule out.
 */

import type { AutoloadName, AutoloadRegistry, SymbolEntry } from 'jsails/build';

/** A name more than one provider offers. */
export interface SymbolConflict {
  readonly name: string;
  /** Each provider, as the diagnostic names it. */
  readonly providers: readonly string[];
  /** The project files among them. */
  readonly files: readonly string[];
}

/** The table's entries and its conflicts, both sorted by name. */
export interface ResolvedSymbols {
  readonly entries: readonly SymbolEntry[];
  readonly conflicts: readonly SymbolConflict[];
}

function providerOf(entry: SymbolEntry): string {
  return 'package' in entry.source ? entry.source.package : entry.source.path;
}

/**
 * The project's symbols: every autoloadable module's exports. One that has the
 * name of a platform global (a model `Comment`) is imported by the modules that
 * mean it: offered bare, it would replace the global in all the others.
 */
export function projectSymbols(
  registry: AutoloadRegistry,
  isPlatformName: (name: string) => boolean,
): readonly SymbolEntry[] {
  return registry.entries.flatMap((module) =>
    module.symbols
      .filter((symbol) => !isPlatformName(symbol.name))
      .map((symbol) =>
        Object.freeze({
          name: symbol.name,
          sides: symbol.context === 'app' ? ('both' as const) : ('server' as const),
          source: Object.freeze({ path: module.relative }),
          type: true,
        }),
      ),
  );
}

/** Package names as entries. */
export function packageSymbols(names: readonly AutoloadName[]): readonly SymbolEntry[] {
  return names.map((name) =>
    Object.freeze({
      name: name.name,
      sides: name.sides,
      source: Object.freeze({ package: name.from }),
      type: name.type === true,
    }),
  );
}

/** Resolve `candidates` to one entry per name. A conflicting name has no entry. */
export function resolveSymbols(candidates: readonly SymbolEntry[]): ResolvedSymbols {
  const byName = new Map<string, SymbolEntry[]>();
  for (const entry of candidates) {
    const group = byName.get(entry.name);
    if (group === undefined) byName.set(entry.name, [entry]);
    else group.push(entry);
  }
  const entries: SymbolEntry[] = [];
  const conflicts: SymbolConflict[] = [];
  for (const name of [...byName.keys()].sort()) {
    const group = byName.get(name) ?? [];
    const [only, ...others] = group;
    if (only === undefined) continue;
    if (others.length === 0) {
      entries.push(only);
      continue;
    }
    conflicts.push(
      Object.freeze({
        name,
        providers: Object.freeze(group.map(providerOf).sort()),
        files: Object.freeze(
          group.flatMap((entry) => ('path' in entry.source ? [entry.source.path] : [])).sort(),
        ),
      }),
    );
  }
  return Object.freeze({ entries: Object.freeze(entries), conflicts: Object.freeze(conflicts) });
}
