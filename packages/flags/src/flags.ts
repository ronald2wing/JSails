/**
 * Feature flags: the core boolean-gate model shared by the stores and the
 * plugin.
 *
 * A flag is identified by a non-empty `key` plus an optional `scope` (a
 * string/id). The global scope (no `scope` argument) and each scoped namespace
 * are independent: the same key can be active for one scope and inactive
 * elsewhere. A flag is always boolean — a gate is either active or inactive —
 * and reads default to inactive when nothing was ever stored.
 *
 * The {@link FeatureStore} contract is the single seam every backing store
 * implements: `get` returns `null` when a flag is unset (so "explicitly off"
 * and "never set" stay distinguishable at the store level, even though both
 * resolve to inactive through {@link FeatureFlags.isActive}). This module is
 * deliberately ORM-free — it imports no data layer, HTTP, or queue runtime — so a
 * custom store can persist flags anywhere.
 *
 * The service reads a scope's whole flag set at once (`store.all`) through a
 * defined cache ({@link FLAGS_CACHE}) and evaluates every check in memory, so a
 * warm check costs no query. Every flag write through the service invalidates
 * the `flags` tag once the store write is committed, in every process. Inside
 * a transaction that the store's calls join ({@link FeatureStore.enclosingTransaction})
 * checks read the store instead of the cache, since what they see may never be
 * committed, and the invalidation of a write waits for the transaction's end.
 */

import type { Cache, CacheDefinition } from 'jsails/cache';
import { JsailsError } from 'jsails/errors';

/** Maximum length of a flag key, shared by the memory store and the DB column. */
export const FLAG_KEY_MAX_LENGTH = 190;

/** Maximum length of a flag scope, shared by the memory store and the DB column. */
export const FLAG_SCOPE_MAX_LENGTH = 190;

/** Machine-readable reason for a {@link FeatureFlagError}. */
export type FeatureFlagErrorCode =
  'invalid_key' | 'invalid_scope' | 'invalid_value' | 'invalid_percent' | 'invalid_step';

/**
 * Raised for every feature-flag failure that reaches a caller. Messages are
 * value-free: a key, scope, or backend detail is never echoed, so a caller may
 * surface them verbatim.
 */
export class FeatureFlagError extends JsailsError {
  constructor(
    readonly code: FeatureFlagErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/**
 * An open transaction a store's calls join.
 *
 * @public
 */
export interface FeatureStoreTransaction {
  /** Run `callback` once the transaction's work is committed or rolled back. */
  afterEnd(callback: (end: 'committed' | 'rolled_back') => unknown): void;
}

/**
 * A feature-flag store: the persistence seam the service and the plugin share.
 * Implementations own their backing medium (memory, database, ...) and validate
 * every key, scope, and value value-free.
 */
export interface FeatureStore {
  /** Read a flag, or `null` when it is unset in that scope. */
  get(key: string, scope?: string): Promise<boolean | null>;
  /** Write a flag's boolean value in a scope (the global scope when omitted). */
  set(key: string, value: boolean, scope?: string): Promise<void>;
  /** Remove a flag from a scope; a no-op when it was never set. */
  delete(key: string, scope?: string): Promise<void>;
  /** All flags and their boolean values within a scope (global when omitted). */
  all(scope?: string): Promise<Record<string, boolean>>;
  /**
   * The open transaction the caller runs in, when the store's calls join it;
   * `undefined` outside one. A store that commits every write on its own has
   * no such method.
   */
  enclosingTransaction?(): FeatureStoreTransaction | undefined;
}

/**
 * The service the `flags` plugin provides: resolve a flag's boolean state and
 * flip it without a deploy. Defaults to inactive when a flag is unset.
 */
export interface FeatureFlags {
  /** Whether the flag is active in a scope; inactive when unset. */
  isActive(key: string, scope?: string): Promise<boolean>;
  /** Mark the flag active in a scope (the global scope when omitted). */
  activate(key: string, scope?: string): Promise<void>;
  /** Mark the flag inactive in a scope (the global scope when omitted). */
  deactivate(key: string, scope?: string): Promise<void>;
  /** All flags and their boolean values within a scope (global when omitted). */
  all(scope?: string): Promise<Record<string, boolean>>;
}

/**
 * A resolved flag: branch between the active and the inactive value. The
 * `??` composition picks whichever branch the flag selects.
 */
export interface FeatureResolution {
  /** Resolve to `value` when the flag is active, else `undefined`. */
  active<T>(value: T): Promise<T | undefined>;
  /** Resolve to `value` when the flag is inactive, else `undefined`. */
  inactive<T>(value: T): Promise<T | undefined>;
}

const LONE_SURROGATE = /\p{Surrogate}/u;

/** Text every database stores unchanged: well-formed, with no U+0000. */
function isStorableText(value: string): boolean {
  return !LONE_SURROGATE.test(value) && !value.includes('\u0000');
}

/** Assert a flag key is a non-empty string within the length bound. Value-free. */
export function assertFlagKey(key: unknown): asserts key is string {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > FLAG_KEY_MAX_LENGTH ||
    !isStorableText(key)
  ) {
    throw new FeatureFlagError(
      'invalid_key',
      `a feature flag key must be a non-empty, well-formed string of at most ${FLAG_KEY_MAX_LENGTH} characters`,
    );
  }
}

/** Assert a flag scope is `undefined` or a non-empty string within the bound. Value-free. */
export function assertFlagScope(scope: unknown): asserts scope is string | undefined {
  if (scope === undefined) {
    return;
  }
  if (
    typeof scope !== 'string' ||
    scope.length === 0 ||
    scope.length > FLAG_SCOPE_MAX_LENGTH ||
    !isStorableText(scope)
  ) {
    throw new FeatureFlagError(
      'invalid_scope',
      `a feature flag scope must be a non-empty, well-formed string of at most ${FLAG_SCOPE_MAX_LENGTH} characters`,
    );
  }
}

/** Assert a flag value is a boolean. Value-free. */
export function assertFlagValue(value: unknown): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw new FeatureFlagError('invalid_value', 'a feature flag value must be a boolean');
  }
}

/** The in-process scope key used by the in-memory store (empty string = global). */
function scopeKey(scope: string | undefined): string {
  return scope ?? '';
}

/**
 * Create an in-memory {@link FeatureStore}: the zero-config default for tests,
 * demos, and single-process deployments. It holds no external resources and
 * scopes are isolated namespaces — a flag set in one scope never leaks into
 * another or the global scope.
 */
export function createMemoryFlagStore(): FeatureStore {
  const scopes = new Map<string, Map<string, boolean>>();

  return {
    async get(key, scope) {
      assertFlagKey(key);
      assertFlagScope(scope);
      const value = scopes.get(scopeKey(scope))?.get(key);
      return value === undefined ? null : value;
    },
    async set(key, value, scope) {
      assertFlagKey(key);
      assertFlagScope(scope);
      assertFlagValue(value);
      const keyed = scopeKey(scope);
      let bucket = scopes.get(keyed);
      if (bucket === undefined) {
        bucket = new Map();
        scopes.set(keyed, bucket);
      }
      bucket.set(key, value);
    },
    async delete(key, scope) {
      assertFlagKey(key);
      assertFlagScope(scope);
      const keyed = scopeKey(scope);
      const bucket = scopes.get(keyed);
      if (bucket === undefined) {
        return;
      }
      bucket.delete(key);
      if (bucket.size === 0) {
        scopes.delete(keyed);
      }
    },
    async all(scope) {
      assertFlagScope(scope);
      const bucket = scopes.get(scopeKey(scope));
      return bucket === undefined ? {} : Object.fromEntries(bucket);
    },
  };
}

/** One scope's flags, as the read cache holds them. */
export type FlagSet = ReadonlyMap<string, boolean>;

/** The cache tag every flag write invalidates. */
export const FLAGS_TAG = 'flags';

/**
 * The definition of the flags read cache: in-process (a flag check sits on
 * hot paths), one entry per scope, bounded by entry count since scopes may be
 * per user. One coarse tag covers every scope: writes are rare. The 60 s TTL
 * only bounds how long a write that bypassed the service takes to show.
 */
export const FLAGS_CACHE: CacheDefinition<FlagSet> = Object.freeze({
  name: 'jsails.flags',
  ttlMs: 60_000,
  tier: 'process',
  maxEntries: 1000,
  tags: (): readonly string[] => [FLAGS_TAG],
});

/** The cache key of a scope; the global scope is `g`, so no scope can collide with it. */
function cacheKey(scope: string | undefined): string {
  return scope === undefined ? 'g' : `s:${scope}`;
}

/**
 * Create the {@link FeatureFlags} service over a {@link FeatureStore} and the
 * read cache the plugin binds. The store owns validation and persistence,
 * while the service adds the active/inactive vocabulary. It is not part of
 * the `@jsails/flags` public surface.
 */
export function createFeatureFlags(store: FeatureStore, cache: Cache<FlagSet>): FeatureFlags {
  async function storedSet(scope: string | undefined): Promise<FlagSet> {
    return new Map(Object.entries(await store.all(scope)));
  }

  async function flagSet(scope: string | undefined): Promise<FlagSet> {
    assertFlagScope(scope);
    // A shared load runs outside the caller's transaction: it would miss the
    // transaction's own writes, and on a one-connection database wait for the
    // very transaction that waits for it.
    if (store.enclosingTransaction?.() !== undefined) return storedSet(scope);
    return cache.get(cacheKey(scope), () => storedSet(scope));
  }

  async function write(key: string, value: boolean, scope: string | undefined): Promise<void> {
    assertFlagKey(key);
    assertFlagScope(scope);
    const transaction = store.enclosingTransaction?.();
    if (transaction !== undefined) {
      // Until the commit every other reader still loads the old value, so an
      // invalidation now would let one cache it past the commit.
      transaction.afterEnd(async (end) => {
        const invalidated = cache.invalidate(FLAGS_TAG);
        // A COMMIT that failed may still have committed (a lost reply), so the
        // reads are dropped either way; the rollback's own error is the one to see.
        await (end === 'committed' ? invalidated : invalidated.catch(() => undefined));
      });
      await store.set(key, value, scope);
      return;
    }
    try {
      await store.set(key, value, scope);
    } catch (error) {
      // A write that failed may still have committed (a lost reply), so the
      // reads are dropped either way; the write's own error is the one to see.
      await cache.invalidate(FLAGS_TAG).catch(() => undefined);
      throw error;
    }
    await cache.invalidate(FLAGS_TAG);
  }

  return {
    async isActive(key, scope) {
      assertFlagKey(key);
      return (await flagSet(scope)).get(key) === true;
    },
    activate(key, scope) {
      return write(key, true, scope);
    },
    deactivate(key, scope) {
      return write(key, false, scope);
    },
    async all(scope) {
      return Object.fromEntries(await flagSet(scope));
    },
  };
}

/**
 * Resolve a flag into an `{ active, inactive }` branch over a
 * {@link FeatureFlags} service. Compose with `??` to select one branch:
 *
 * ```ts
 * const userId = context.actor.kind === 'user' ? context.actor.id : null;
 * const feature = resolveFeature(flags, 'new-checkout', userId);
 * return (await feature.active(newUi())) ?? (await feature.inactive(oldUi()));
 * ```
 *
 * The key and scope are validated eagerly (synchronously); the store is read
 * lazily on the first `active`/`inactive` call.
 */
export function resolveFeature(
  flags: FeatureFlags,
  key: string,
  scope?: string,
): FeatureResolution {
  assertFlagKey(key);
  assertFlagScope(scope);
  return {
    async active<T>(value: T): Promise<T | undefined> {
      return (await flags.isActive(key, scope)) ? value : undefined;
    },
    async inactive<T>(value: T): Promise<T | undefined> {
      return (await flags.isActive(key, scope)) ? undefined : value;
    },
  };
}
