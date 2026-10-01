/**
 * The order a server module evaluates its imports in.
 *
 * The bundler writes the project modules a chunk imports first, in the order
 * the whole graph would run, and every package after them. A server module is
 * loaded on its own, so its source order is what it means: a polyfill it
 * imports first runs first, and the order the index checked for cycles is the
 * order there is.
 */

import { posix } from 'node:path';

/** One statement of a parsed chunk, as far as the order reads it. */
interface Statement {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly source?: { readonly value?: unknown } | null;
}

/** The module graph as the bundler knows it. */
export interface ModuleGraph {
  /** What a module imports, in source order. */
  readonly importsOf: (id: string) => readonly string[];
  /** The chunk file a module is written to; a package is in none. */
  readonly fileOf: (id: string) => string | undefined;
}

/** A chunk of one module. */
export interface ModuleChunk {
  readonly fileName: string;
  readonly code: string;
  /** The module the chunk holds. */
  readonly id: string;
  /** The chunk's top-level statements. */
  readonly statements: readonly Statement[];
}

/**
 * `code` with its imports in the order its source has them, or `null` when
 * they are. Statements trade places, so no other line moves.
 */
export function orderImports(chunk: ModuleChunk, graph: ModuleGraph): string | null {
  const requests = chunk.statements.flatMap(({ start, end, source }) => {
    const specifier = source?.value;
    return typeof specifier === 'string' ? [{ start, end, specifier }] : [];
  });
  if (requests.length < 2) return null;
  const ranks = rankImports(chunk, graph);
  const rank = (specifier: string): number => ranks.get(specifier) ?? -1;
  const ordered = requests.toSorted((a, b) => rank(a.specifier) - rank(b.specifier));
  if (ordered.every((request, position) => request === requests[position])) return null;
  const { code } = chunk;
  let text = code.slice(0, requests[0]?.start);
  requests.forEach((slot, position) => {
    const request = ordered[position] ?? slot;
    const next = requests[position + 1]?.start;
    text += code.slice(request.start, request.end) + code.slice(slot.end, next);
  });
  return text;
}

/**
 * The position of each specifier of the chunk among the module's imports. A
 * module the chunk imports past the module that re-exports it stands where the
 * latter was. The bundler's own runtime is nobody's import, and comes first.
 */
function rankImports({ fileName, id }: ModuleChunk, graph: ModuleGraph): Map<string, number> {
  const specifierOf = (imported: string): string => {
    const file = graph.fileOf(imported);
    if (file === undefined) return imported;
    const path = posix.relative(posix.dirname(fileName), file);
    return path.startsWith('.') ? path : `./${path}`;
  };
  const imports = graph.importsOf(id);
  const ranks = new Map<string, number>();
  imports.forEach((imported, position) => {
    const specifier = specifierOf(imported);
    if (!ranks.has(specifier)) ranks.set(specifier, position);
  });
  const seen = new Set<string>([id, ...imports]);
  imports.forEach((imported, position) => {
    const pending = [imported];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const reached of graph.importsOf(next)) {
        if (seen.has(reached)) continue;
        seen.add(reached);
        pending.push(reached);
        const specifier = specifierOf(reached);
        if (!ranks.has(specifier)) ranks.set(specifier, position);
      }
    }
  });
  return ranks;
}
