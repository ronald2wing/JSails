/**
 * Cache implementation surface (`@jsails/cache`): the in-memory and Valkey
 * cache and lease stores, the Valkey rate-limit store, the Valkey tag bus,
 * and the `cache` plugin.
 *
 * The contracts (`CacheStore`, `LeaseStore`, `withLease`, `defineCache` and
 * its tag tokens, the tokens, and the `cache.*` error registry) live in
 * `jsails/cache` so consumers can depend on them without the implementations;
 * the most used are re-exported here so `@jsails/cache` is a single import
 * for every cache concern.
 */

export {
  CacheErrors,
  cacheTagsToken,
  cacheToken,
  defineCache,
  leaseToken,
  withLease,
  type Cache,
  type CacheDefinition,
  type CacheService,
  type CacheStore,
  type CacheValue,
  type Lease,
  type LeaseStore,
} from 'jsails/cache';

export {
  MemoryCacheStore,
  type MemoryCacheStoreOptions,
  type MemoryCacheUsage,
} from './memory-cache-store.js';

export { ValkeyCacheStore, type ValkeyCacheStoreOptions } from './valkey-cache-store.js';

export { MemoryLeaseStore, type MemoryLeaseStoreOptions } from './memory-lease-store.js';

export { ValkeyLeaseStore, type ValkeyLeaseStoreOptions } from './valkey-lease-store.js';

export { ValkeyTagBus, type ValkeyTagBusOptions } from './valkey-tag-bus.js';

export {
  ValkeyRateLimitStore,
  type ValkeyRateLimitStoreOptions,
} from './valkey-rate-limit-store.js';

export {
  cachePlugin,
  type CacheLeaseOptions,
  type CachePluginOptions,
  type CacheRateLimitOptions,
  type CacheTagOptions,
} from './plugin.js';

// The declarative loader calls `mod.default(options)`, so every first-party
// subpath barrel must default-export its factory alongside the named export.
export { cachePlugin as default } from './plugin.js';
