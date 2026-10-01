/**
 * The route register: the app's route patterns as types.
 *
 * `jsails build:meta` writes `.jsails/register.d.ts`, which augments
 * {@link Register} with `routes`, every page and API pattern the build found
 * mapped to its kind. `defineApi` and `definePage` then accept only a
 * registered pattern of their kind, so a path that names no file of the app
 * is a compile error instead of a boot failure. Without the generated file
 * (a library, a test) the register is empty and every path type-checks.
 */

/**
 * Augmented by the generated `.jsails/register.d.ts`:
 * `interface Register { routes: { '/blog/:slug': 'page'; ... } }`.
 *
 * @public
 */
export interface Register {}

type RegisteredRoutes = Register extends {
  readonly routes: infer Routes extends Readonly<Record<string, 'page' | 'api'>>;
}
  ? Routes
  : never;

/** The keys of `Routes` whose kind is `K`. */
type PatternsOfKind<Routes, K> = {
  [Pattern in keyof Routes]: Routes[Pattern] extends K ? Pattern : never;
}[keyof Routes] &
  string;

/**
 * The route patterns of kind `K` the register lists, or `string` while it is
 * empty.
 *
 * @public
 */
export type RegisteredRoute<K extends 'page' | 'api'> = [RegisteredRoutes] extends [never]
  ? string
  : PatternsOfKind<RegisteredRoutes, K>;
