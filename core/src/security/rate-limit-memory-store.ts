/**
 * The bounded in-process {@link RateLimitStore}: what an app counts its limits
 * in when no shared store is provided, and what the limiter falls back to for
 * a call the shared store cannot answer.
 *
 * Each key holds its theoretical arrival time in a map of its own, never
 * shared with a cache, so cache pressure cannot reset a limit. A call is
 * synchronous inside, so concurrent calls of one process are atomic. At most
 * `maxKeys` keys are kept; past it the key owing the least time goes first
 * (an expired key owes none), found through a min-heap of arrival times with
 * stale nodes skipped, so flooding the store with fresh keys can only evict
 * keys that are themselves nearly empty: an exhausted key outlives them all.
 * A denied entry or a `check` entry never creates or touches a key, so
 * hammering an exhausted key neither resets nor pins it. Evicting a key that
 * still owes time means the store is full; `onFull` hears of it.
 */

import {
  assertEntries,
  cellStep,
  penaltyTat,
  type RateLimitDecision,
  type RateLimitEntry,
  type RateLimitStore,
} from './rate-limit.js';

/**
 * Options for {@link MemoryRateLimitStore}.
 *
 * @public
 */
export interface MemoryRateLimitStoreOptions {
  /** Most keys kept at once. Defaults to 100 000. */
  readonly maxKeys?: number;
  /** Told each time a key that still owes time is evicted to make room. */
  readonly onFull?: () => void;
}

/** Default cap on live keys. */
const DEFAULT_MAX_KEYS = 100_000;

/** A heap node: an arrival time a key held when it was written. */
interface HeapNode {
  readonly tat: number;
  readonly key: string;
}

/**
 * The in-process rate-limit store.
 *
 * @public
 */
export class MemoryRateLimitStore implements RateLimitStore {
  readonly #maxKeys: number;
  readonly #onFull: (() => void) | undefined;
  readonly #tats = new Map<string, number>();
  #heap: HeapNode[] = [];

  constructor(options: MemoryRateLimitStoreOptions = {}) {
    const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new TypeError('maxKeys must be a positive integer');
    }
    if (options.onFull !== undefined && typeof options.onFull !== 'function') {
      throw new TypeError('onFull must be a function');
    }
    this.#maxKeys = maxKeys;
    this.#onFull = options.onFull;
  }

  /** Keys held now, expired ones included until they are evicted. */
  get size(): number {
    return this.#tats.size;
  }

  async consume(entries: readonly RateLimitEntry[], nowMs: number): Promise<RateLimitDecision> {
    assertEntries(entries);
    const steps = entries.map((entry) => cellStep(this.#tats.get(entry.key), entry, nowMs));
    const allowed = steps.every((step) => step.allowed);
    if (allowed) {
      const written = new Set<string>();
      entries.forEach((entry, index) => {
        if (entry.check === true) return;
        this.#write(entry.key, (steps[index] as (typeof steps)[number]).tat);
        written.add(entry.key);
      });
      this.#enforceCap(nowMs, written);
    }
    return Object.freeze({
      allowed,
      retryAfterMs: allowed ? 0 : Math.max(...steps.map((step) => step.retryAfterMs)),
      entries: Object.freeze(steps.map((step) => Object.freeze({ ...step.state }))),
    });
  }

  async penalize(entries: readonly RateLimitEntry[], nowMs: number): Promise<void> {
    assertEntries(entries);
    const written = new Set<string>();
    for (const entry of entries) {
      this.#write(entry.key, penaltyTat(this.#tats.get(entry.key), entry, nowMs));
      written.add(entry.key);
    }
    this.#enforceCap(nowMs, written);
  }

  async reset(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.#tats.delete(key);
  }

  #write(key: string, tat: number): void {
    this.#tats.set(key, tat);
    this.#push({ tat, key });
  }

  /** Evict the keys owing least until the cap holds; a key written by this call stays. */
  #enforceCap(now: number, written: ReadonlySet<string>): void {
    let full = false;
    const kept: HeapNode[] = [];
    while (this.#tats.size > this.#maxKeys && this.#heap.length > 0) {
      const node = this.#pop();
      if (this.#tats.get(node.key) !== node.tat) continue;
      if (written.has(node.key)) {
        kept.push(node);
        continue;
      }
      this.#tats.delete(node.key);
      if (node.tat > now) full = true;
    }
    for (const node of kept) this.#push(node);
    // Stale nodes accumulate as keys are rewritten; rebuild once they dominate.
    if (this.#heap.length > 2 * this.#tats.size + 64) {
      this.#heap = [];
      for (const [key, tat] of this.#tats) this.#push({ tat, key });
    }
    if (full) this.#onFull?.();
  }

  #push(node: HeapNode): void {
    const heap = this.#heap;
    heap.push(node);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if ((heap[parent] as HeapNode).tat <= node.tat) break;
      heap[index] = heap[parent] as HeapNode;
      index = parent;
    }
    heap[index] = node;
  }

  #pop(): HeapNode {
    const heap = this.#heap;
    const top = heap[0] as HeapNode;
    const last = heap.pop() as HeapNode;
    if (heap.length > 0) {
      let index = 0;
      for (;;) {
        const left = 2 * index + 1;
        if (left >= heap.length) break;
        const right = left + 1;
        const child =
          right < heap.length && (heap[right] as HeapNode).tat < (heap[left] as HeapNode).tat
            ? right
            : left;
        if ((heap[child] as HeapNode).tat >= last.tat) break;
        heap[index] = heap[child] as HeapNode;
        index = child;
      }
      heap[index] = last;
    }
    return top;
  }
}
