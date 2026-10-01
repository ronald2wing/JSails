/**
 * `defineApp`: the default export of an app's `jsails.config.ts`.
 *
 * A definition holds an optional environment declaration and a `config`
 * function. The declaration has the shape a plugin's `env` has: one schema
 * per variable, usually built with `envVar`. The loader parses the
 * environment it is handed against it, then calls `config` with the parsed
 * values. That is the only way the environment reaches the config. It cannot
 * reach `plugins.activation`, which must be a literal (see the loader's
 * static scan).
 *
 * The definition is branded, so the loader can tell a real definition from an
 * object that only looks like one. This module has no runtime imports, so
 * the config root loads nothing heavier than `jsails/kernel`.
 */

import type { JsailsAppConfig } from '../app/config/schema.js';
import type { PluginEnvOf, PluginEnvSchema } from '../plugins/contract/instance.js';

/** A function of any signature. */
type AnyFunction = (...args: never) => unknown;

/**
 * A value whose keys are not checked: a primitive, a function, an array, or a
 * promise. Array elements are plugin instances, guards and other values the
 * schema does not hold to a closed key set.
 */
type Opaque = AnyFunction | readonly unknown[] | PromiseLike<unknown>;

/** The keys of every member of `T`, where `keyof T` gives only the shared ones. */
type KeysOf<T> = T extends unknown ? keyof T : never;

/** The type of `K` in the members of `T` that have it. */
type ValueOf<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? T[K]
    : never
  : never;

/** The keys of `T` that are required and hold a function: its methods. */
type RequiredMethodKeys<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? never : T[K] extends AnyFunction ? K : never;
}[keyof T];

/**
 * The members of a config type that are blocks of settings. A member with a
 * required method (a renderer, a registry) is an object the app built, which
 * may carry more than the interface names, and a member with no keys at all
 * (`unknown`, `object`) holds whatever the app puts there, so neither has its
 * keys checked.
 */
type BlockOf<T> = T extends object
  ? T extends Opaque
    ? never
    : [keyof T] extends [never]
      ? never
      : [RequiredMethodKeys<T>] extends [never]
        ? T
        : never
  : never;

/**
 * The block members `V` matches: the ones `V` is assignable to, or every one
 * when it matches none, so a value that fits no member is still checked
 * against all their keys.
 */
type Matching<V, B> = [B extends unknown ? (V extends B ? B : never) : never] extends [infer M]
  ? [M] extends [never]
    ? B
    : M
  : never;

/**
 * The refusals for a value `V` stated where the config has type `T`: when
 * both are blocks of settings, every key of `V` that no matching member of
 * `T` has becomes `never`, recursively. Otherwise nothing is added.
 */
type RefuseUnknownIn<V, T> = V extends object
  ? V extends Opaque
    ? unknown
    : [BlockOf<NonNullable<T>>] extends [never]
      ? unknown
      : RefuseUnknownKeys<V, Matching<V, BlockOf<NonNullable<T>>>>
  : unknown;

/** `V`'s keys mapped against block `B`: unknown ones `never`, known ones checked one level down. */
type RefuseUnknownKeys<V, B> = {
  readonly [K in keyof V]: K extends KeysOf<B> ? RefuseUnknownIn<V[K], ValueOf<B, K>> : never;
};

/**
 * What a config function may return, for a returned type `C`. Each member of
 * `C` must be a plain object that is a `JsailsAppConfig`, and every key the
 * config does not have is typed `never`, at the top level and in each nested
 * block of settings, so an unknown or misspelt key is a compile error.
 *
 * TypeScript does not check a function's returned object literal for excess
 * properties, so the check is spelled out. It distributes over `C`: a
 * conditional or a second `return` makes `C` a union, and the keys of a union
 * are only the ones every member shares. `defineApp` infers `C` as a const
 * type, so a returned literal keeps its literal types and TypeScript does not
 * fold a variable branch that adds keys into it (a variable whose type
 * extends another variable branch's type is still folded). Array elements
 * and objects with methods are not looked into; the strict schema checks
 * every block again at load.
 *
 * @public
 */
export type ExactAppConfig<C> = C extends unknown
  ? C extends object
    ? C extends Opaque
      ? never
      : C & JsailsAppConfig & RefuseUnknownKeys<C, JsailsAppConfig>
    : never
  : never;

/**
 * What `defineApp` takes.
 *
 * @public
 */
export interface AppDefinitionInput<E extends PluginEnvSchema | undefined, C> {
  /** The variables the config reads, one schema each, parsed from the environment the loader is handed. */
  readonly env?: E;
  /** Build the app config from the parsed variables. Called once, at load. */
  readonly config: (env: PluginEnvOf<E>) => ExactAppConfig<C>;
}

/**
 * A branded app definition, made by {@link defineApp}.
 *
 * @public
 */
export interface AppDefinition {
  readonly env: PluginEnvSchema | undefined;
  readonly config: (env: Readonly<Record<string, unknown>>) => JsailsAppConfig;
}

const DEFINITIONS = new WeakSet<object>();

/**
 * Define an app: the variables it reads and its config function.
 *
 * @example
 * ```ts
 * import { defineApp, envVar } from 'jsails/kernel';
 *
 * export default defineApp({
 *   env: { PUBLIC_ORIGIN: envVar.url() },
 *   config: (env) => ({ server: { origin: env.PUBLIC_ORIGIN } }),
 * });
 * ```
 *
 * @public
 */
export function defineApp<
  const E extends PluginEnvSchema | undefined = undefined,
  const C = JsailsAppConfig,
>(definition: AppDefinitionInput<E, C>): AppDefinition {
  const app: AppDefinition = Object.freeze({
    env: definition.env,
    config: definition.config as unknown as AppDefinition['config'],
  });
  DEFINITIONS.add(app);
  return app;
}

/**
 * Whether `value` is a definition {@link defineApp} made.
 *
 * @public
 */
export function isAppDefinition(value: unknown): value is AppDefinition {
  return typeof value === 'object' && value !== null && DEFINITIONS.has(value);
}
