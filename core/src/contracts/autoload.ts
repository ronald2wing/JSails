/**
 * Bare names: the shape of one entry of the autoload catalog.
 *
 * A subpath that offers bare names lists them in its own `autoload.ts`, and a
 * plugin package in the `autoload` field of its manifest. The build injects a
 * real `import` for each name a project module leaves free, so an entry is an
 * export to import, never a global: nothing here runs in a served process.
 */

/**
 * Where a name may be written bare: `server` in server output only, `both` in
 * server output and in the client bundle.
 *
 * @public
 */
export type AutoloadSides = 'server' | 'both';

/**
 * One bare name: the export `name` of the module `from`.
 *
 * @public
 */
export interface AutoloadName {
  /** The identifier, which is also the export's name. */
  readonly name: string;
  /** The specifier it is imported from. */
  readonly from: string;
  /** Where it may be written bare. */
  readonly sides: AutoloadSides;
  /** Whether the export is a type as well as a value (a class). */
  readonly type?: boolean;
}

/** Names of one module for one side; those in `types` are classes. */
export function autoloadNames(
  from: string,
  sides: AutoloadSides,
  names: readonly string[],
  types: readonly string[] = [],
): readonly AutoloadName[] {
  return Object.freeze([
    ...names.map((name) => Object.freeze({ name, from, sides })),
    ...types.map((name) => Object.freeze({ name, from, sides, type: true })),
  ]);
}
