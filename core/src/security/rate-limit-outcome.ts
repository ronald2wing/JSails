/**
 * How a route reports the outcome of an attempt its `failure` rules wait on.
 *
 * The access chain only checks a rule charged on `failure`; when it admits the
 * request it records the rule's key here, against the request, and the route
 * settles it once: `failed()` charges the keys, and locks the ones of a
 * `lockout` rule it exhausted; `succeeded()` forgets the ones that reset on
 * success. A lock is an entry of its own, a limit of one per window, so one
 * consume both takes it and says who did: of the failures that exhaust a key
 * at once, exactly one reports the rule. The record is keyed by the `Request` object, so
 * it ends with the request and no other request can settle it.
 *
 * Kept apart from the stages, which read bodies and the execution context, so
 * `jsails/security` stays a leaf.
 */

import type { RateLimitDecision, RateLimitEntry, RateLimitRule } from './rate-limit.js';

/**
 * How a route reports the attempt its `failure` rules wait on.
 *
 * @public
 */
export interface RateLimitOutcome {
  /**
   * The attempt failed: charge the waiting rules; answers the names of those
   * now exhausted. A `lockout` rule is named once per lock, by the failure
   * that set it.
   */
  failed(): Promise<readonly string[]>;
  /** The attempt succeeded: forget the keys of the rules that reset on success. */
  succeeded(): Promise<void>;
}

/** The app limiter calls an outcome makes, each at the limiter's own clock. */
export interface RateLimitCounter {
  consume(entries: readonly RateLimitEntry[]): Promise<RateLimitDecision>;
  penalize(entries: readonly RateLimitEntry[]): Promise<void>;
  reset(keys: readonly string[]): Promise<void>;
}

/** One `failure` rule a request was admitted under, its key, and its lock if it has one. */
export interface PendingFailure {
  readonly rule: RateLimitRule;
  readonly entry: RateLimitEntry;
  readonly lock?: RateLimitEntry;
}

/** The keys a request's `failure` rules wait on. */
interface OutcomeState {
  readonly counter: RateLimitCounter;
  readonly pending: PendingFailure[];
  settled: boolean;
}

const outcomes = new WeakMap<Request, OutcomeState>();

/** Record that `request` was admitted under `failures`, to be settled by its route. */
export function recordPendingFailures(
  request: Request,
  counter: RateLimitCounter,
  failures: readonly PendingFailure[],
): void {
  let state = outcomes.get(request);
  if (state === undefined) {
    state = { counter, pending: [], settled: false };
    outcomes.set(request, state);
  }
  state.pending.push(...failures);
}

/** Lock a key for one window; whether this call set the lock. */
async function takeLock(counter: RateLimitCounter, lock: RateLimitEntry): Promise<boolean> {
  return (await counter.consume([{ ...lock, check: false }])).allowed;
}

const SETTLED: RateLimitOutcome = Object.freeze({
  failed: () => Promise.resolve(Object.freeze([])),
  succeeded: () => Promise.resolve(),
});

/**
 * The outcome reporter of the request `context` handles. A surface without a
 * `failure` rule, or a second report, does nothing.
 *
 * @public
 */
export function rateLimitOutcome(context: { readonly request: Request }): RateLimitOutcome {
  const state = outcomes.get(context.request);
  if (state === undefined) return SETTLED;
  const settle = (): boolean => {
    if (state.settled) return false;
    state.settled = true;
    return true;
  };
  return Object.freeze({
    async failed(): Promise<readonly string[]> {
      if (!settle() || state.pending.length === 0) return Object.freeze([]);
      const entries = state.pending.map(({ entry }) => entry);
      await state.counter.penalize(entries);
      const after = await state.counter.consume(
        entries.map((entry) => ({ ...entry, check: true })),
      );
      const exhausted = state.pending.filter(
        (_pending, index) => after.entries[index]?.allowed === false,
      );
      const names: string[] = [];
      for (const { rule, lock } of exhausted) {
        if (lock === undefined || (await takeLock(state.counter, lock))) names.push(rule.name);
      }
      return Object.freeze(names);
    },
    async succeeded(): Promise<void> {
      if (!settle()) return;
      const keys = state.pending.filter(({ rule }) => rule.resetOnSuccess === true);
      if (keys.length > 0) await state.counter.reset(keys.map(({ entry }) => entry.key));
    },
  });
}
