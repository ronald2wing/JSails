/**
 * The conformance suite of the rate-limit store contract (`jsails/testing`):
 * every {@link RateLimitStore}, first-party or custom, is held to the same
 * cases.
 *
 * Like the cache suites, {@link rateLimitStoreConformance} returns named
 * cases and the test file registers them, so node:test attributes each to
 * that file and an expected-failure ledger can name it:
 *
 * ```ts
 * for (const entry of rateLimitStoreConformance(harness)) test(entry.name, entry.run);
 * ```
 *
 * The contract takes the time with each call, so no case waits: each passes
 * the instants it means. A harness builds a fresh store per case whose keys
 * no other case sees.
 */

import assert from 'node:assert/strict';

import {
  RateLimitErrors,
  type RateLimitEntry,
  type RateLimitStore,
} from '../security/rate-limit.js';
import type { StoreConformanceCase } from './store-conformance.js';

/**
 * One rate-limit store under test.
 *
 * @public
 */
export interface RateLimitStoreHarness {
  readonly store: RateLimitStore;
  /** Release what the harness holds. */
  close(): Promise<void>;
}

/**
 * Builds a fresh {@link RateLimitStoreHarness} for one case.
 *
 * @public
 */
export type RateLimitStoreHarnessFactory = () => Promise<RateLimitStoreHarness>;

/**
 * Options of {@link rateLimitStoreConformance}.
 *
 * @public
 */
export interface RateLimitConformanceOptions {
  /** Calls the concurrent-consume case races at once. Defaults to 64. */
  readonly concurrency?: number;
}

/** An instant far enough from zero that nothing in a case predates it. */
const T0 = 1_700_000_000_000;

const entry = (key: string, limit: number, windowMs: number, extra = {}): RateLimitEntry => ({
  key,
  limit,
  windowMs,
  cost: 1,
  ...extra,
});

async function withHarness(
  factory: RateLimitStoreHarnessFactory,
  body: (store: RateLimitStore) => Promise<void>,
): Promise<void> {
  const harness = await factory();
  try {
    await body(harness.store);
  } finally {
    await harness.close();
  }
}

/** Consume `entries` `times` times at `now`, returning how many calls were admitted. */
async function admissions(
  store: RateLimitStore,
  entries: readonly RateLimitEntry[],
  times: number,
  now: number,
): Promise<number> {
  let admitted = 0;
  for (let index = 0; index < times; index += 1) {
    if ((await store.consume(entries, now)).allowed) admitted += 1;
  }
  return admitted;
}

/**
 * The cases every {@link RateLimitStore} must pass.
 *
 * @public
 */
export function rateLimitStoreConformance(
  factory: RateLimitStoreHarnessFactory,
  options: RateLimitConformanceOptions = {},
): readonly StoreConformanceCase[] {
  const concurrency = options.concurrency ?? 64;
  const cases: StoreConformanceCase[] = [
    {
      name: 'a fresh key admits exactly its limit at once, then denies with a retry time',
      run: () =>
        withHarness(factory, async (store) => {
          const rule = [entry('burst', 5, 10_000)];
          assert.equal(await admissions(store, rule, 5, T0), 5);
          const denied = await store.consume(rule, T0);
          assert.equal(denied.allowed, false);
          assert.equal(denied.entries[0]?.allowed, false);
          assert.equal(denied.entries[0]?.remaining, 0);
          // One emission interval (windowMs / limit) frees one unit.
          assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 2_000);
        }),
    },
    {
      name: 'an admitted decision reports the units left and when the key is full again',
      run: () =>
        withHarness(factory, async (store) => {
          const decision = await store.consume([entry('report', 4, 8_000)], T0);
          assert.equal(decision.allowed, true);
          assert.equal(decision.retryAfterMs, 0);
          assert.deepEqual(
            { ...decision.entries[0] },
            { allowed: true, remaining: 3, resetAfterMs: 2_000 },
          );
        }),
    },
    {
      name: 'the budget refills one unit per emission interval and never past the limit',
      run: () =>
        withHarness(factory, async (store) => {
          // Windows of tens of seconds: a store that expires keys on its own
          // clock (Valkey) keeps them for the whole case on a loaded machine.
          const rule = [entry('refill', 4, 40_000)];
          assert.equal(await admissions(store, rule, 4, T0), 4);
          assert.equal(await admissions(store, rule, 2, T0 + 10_000), 1);
          // A whole idle window refills to the limit, no more.
          assert.equal(await admissions(store, rule, 6, T0 + 600_000), 4);
        }),
    },
    {
      name: 'a call denied on one entry charges none of them',
      run: () =>
        withHarness(factory, async (store) => {
          const tight = entry('atomic.tight', 1, 60_000);
          const loose = entry('atomic.loose', 3, 60_000);
          assert.equal((await store.consume([tight, loose], T0)).allowed, true);
          for (let index = 0; index < 5; index += 1) {
            const denied = await store.consume([loose, tight], T0);
            assert.equal(denied.allowed, false);
            assert.equal(denied.entries[0]?.allowed, true);
            assert.equal(denied.entries[1]?.allowed, false);
          }
          // The loose key paid only for the admitted call.
          assert.equal(await admissions(store, [loose], 5, T0), 2);
        }),
    },
    {
      name: 'a check entry admits only when its cost fits and is never written',
      run: () =>
        withHarness(factory, async (store) => {
          const charged = entry('check.charged', 10, 60_000);
          const checked = entry('check.checked', 2, 60_000, { check: true });
          assert.equal(await admissions(store, [charged, checked], 6, T0), 6);
          // The checked key is untouched: it still holds its whole budget.
          assert.equal(await admissions(store, [entry('check.checked', 2, 60_000)], 3, T0), 2);
          // Exhausted, it denies the call and the charged key is not charged.
          const before = await store.consume([{ ...charged, check: true }], T0);
          assert.equal((await store.consume([charged, checked], T0)).allowed, false);
          const after = await store.consume([{ ...charged, check: true }], T0);
          assert.equal(after.entries[0]?.remaining, before.entries[0]?.remaining);
        }),
    },
    {
      name: 'penalize charges without the admission test, at most one window of debt',
      run: () =>
        withHarness(factory, async (store) => {
          const rule = entry('penalty', 5, 10_000);
          await store.penalize([rule, rule, rule], T0);
          assert.equal(await admissions(store, [rule], 5, T0), 2);
          for (let index = 0; index < 50; index += 1) await store.penalize([rule], T0);
          const denied = await store.consume([rule], T0);
          assert.equal(denied.allowed, false);
          // Capped at one window: one interval past it the key admits again.
          assert.ok(denied.retryAfterMs <= 2_000);
          assert.equal((await store.consume([rule], T0 + 2_000)).allowed, true);
        }),
    },
    {
      name: 'reset forgets keys and leaves the others',
      run: () =>
        withHarness(factory, async (store) => {
          const gone = entry('reset.gone', 2, 60_000);
          const kept = entry('reset.kept', 2, 60_000);
          await admissions(store, [gone, kept], 2, T0);
          await store.reset([gone.key, 'reset.never-written']);
          assert.equal(await admissions(store, [gone], 3, T0), 2);
          assert.equal(await admissions(store, [kept], 1, T0), 0);
        }),
    },
    {
      name: 'a cost above one spends that many units',
      run: () =>
        withHarness(factory, async (store) => {
          const heavy = { ...entry('cost', 10, 10_000), cost: 4 };
          assert.equal(await admissions(store, [heavy], 4, T0), 2);
          assert.equal((await store.consume([{ ...heavy, cost: 2 }], T0)).allowed, true);
        }),
    },
    {
      name: 'a malformed entry is refused value-free',
      run: () =>
        withHarness(factory, async (store) => {
          for (const bad of [
            { key: '', limit: 1, windowMs: 1, cost: 1 },
            { key: 'k', limit: 0, windowMs: 1, cost: 1 },
            { key: 'k', limit: 1, windowMs: 1.5, cost: 1 },
            { key: 'k', limit: 1, windowMs: 1, cost: -1 },
          ]) {
            await assert.rejects(store.consume([bad], T0), (error: unknown) =>
              RateLimitErrors.is(error, 'invalid_entry'),
            );
          }
        }),
    },
    {
      name: 'concurrent calls never admit more than the limit in a window',
      run: () =>
        withHarness(factory, async (store) => {
          const limit = Math.max(1, Math.floor(concurrency / 4));
          const shared = entry('race.shared', limit, 60_000);
          const second = entry('race.second', limit * 2, 60_000);
          const decisions = await Promise.all(
            Array.from({ length: concurrency }, () => store.consume([shared, second], T0)),
          );
          assert.equal(decisions.filter((decision) => decision.allowed).length, limit);
          // The second key was charged exactly once per admitted call.
          assert.equal(await admissions(store, [second], limit * 2, T0), limit);
          // A later window admits the next burst, again bounded.
          const later = await Promise.all(
            Array.from({ length: concurrency }, () => store.consume([shared], T0 + 120_000)),
          );
          assert.equal(later.filter((decision) => decision.allowed).length, limit);
        }),
    },
  ];
  return Object.freeze(cases.map((entry) => Object.freeze(entry)));
}
