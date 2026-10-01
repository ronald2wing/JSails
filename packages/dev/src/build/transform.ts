/**
 * What the pipeline transforms and the injection step of it. What an app
 * module is (below the root, a script, not a dependency, not generated) is
 * decided here once, so the two environments and the installed packages'
 * contributions agree on which modules are the app's.
 */

import { isAbsolute } from 'node:path';

import { loadBuildToolkit, type SymbolSide, type SymbolTable } from 'jsails/build';

/** The extensions of the authoring surface. */
const MODULE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** A path segment below the root that holds no app module. */
const FOREIGN_SEGMENTS: ReadonlySet<string> = new Set(['node_modules', '.jsails']);

/**
 * The project-relative posix path of the app module `id` names, or `undefined`.
 *
 * @internal
 */
export function appModulePath(
  id: string,
  insideRoot: (id: string) => string | undefined,
): string | undefined {
  // A virtual id is not a file, and a query makes the id another thing than the
  // module: a stylesheet, a URL, raw text.
  if (!isAbsolute(id) || id.includes('?') || !MODULE_EXTENSION.test(id)) return undefined;
  const path = insideRoot(id);
  if (path === undefined || path.split('/').some((part) => FOREIGN_SEGMENTS.has(part))) {
    return undefined;
  }
  return path;
}

/** A pattern matching any name of the table on `side` as a whole word, or `null` for none. */
function candidatePattern(table: SymbolTable, side: SymbolSide): RegExp | null {
  const names = table.on(side).map((entry) => entry.name.replaceAll('$', '\\$'));
  return names.length === 0 ? null : new RegExp(`(?<![\\w$])(?:${names.join('|')})(?![\\w$])`);
}

/**
 * The injector over `table`: imports what a module leaves free and its side
 * offers. A module whose text names no symbol is never parsed.
 *
 * @internal
 */
export async function createInjector(
  table: SymbolTable,
): Promise<(code: string, path: string, side: SymbolSide) => { code: string; map: object } | null> {
  const { injectImportsWithMap, relativeSpecifier } = await loadBuildToolkit();
  const patterns = {
    server: candidatePattern(table, 'server'),
    client: candidatePattern(table, 'client'),
  };
  return (code, path, side) => {
    if (patterns[side]?.test(code) !== true) return null;
    const result = injectImportsWithMap(code, {
      file: path,
      table,
      side,
      // The bundler reads sources, so a provider is named by its own file.
      specifierOf: (source) => relativeSpecifier(path, source),
    });
    return result === null ? null : { code: result.code, map: result.map };
  };
}
