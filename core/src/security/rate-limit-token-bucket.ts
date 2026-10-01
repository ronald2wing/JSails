/**
 * The per-connection frame throttle: a token bucket a long-lived connection
 * (a socket, a stream) holds for itself.
 *
 * A request is a route surface's and is limited by the surface's rules in a
 * shared store; a frame on an open connection is the connection's own and
 * never leaves the process, so it needs no store: {@link TokenBucket} holds
 * `capacity` tokens, refills `refillPerSecond` of them each second up to the
 * capacity, and `take(cost)` spends them or refuses without spending. A full
 * bucket admits a burst of `capacity`; past it the sustained rate is the
 * refill rate. A strike counter (disconnect after so many refused frames in
 * a window) is a bucket too: `capacity` strikes, refilled at
 * `capacity / window`.
 */

/**
 * Options for {@link TokenBucket}.
 *
 * @public
 */
export interface TokenBucketOptions {
  /** Tokens the bucket holds when full: the largest burst. A positive number. */
  readonly capacity: number;
  /** Tokens added per second. A positive number. */
  readonly refillPerSecond: number;
  /** The clock in epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * A token bucket, full when created.
 *
 * @public
 */
export class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerMs: number;
  readonly #now: () => number;
  #tokens: number;
  #refilledAt: number;

  constructor(options: TokenBucketOptions) {
    const { capacity, refillPerSecond } = options;
    if (typeof capacity !== 'number' || !Number.isFinite(capacity) || capacity <= 0) {
      throw new TypeError('capacity must be a positive number');
    }
    if (
      typeof refillPerSecond !== 'number' ||
      !Number.isFinite(refillPerSecond) ||
      refillPerSecond <= 0
    ) {
      throw new TypeError('refillPerSecond must be a positive number');
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new TypeError('now must be a function');
    }
    this.#capacity = capacity;
    this.#refillPerMs = refillPerSecond / 1000;
    this.#now = options.now ?? Date.now;
    this.#tokens = capacity;
    this.#refilledAt = this.#now();
  }

  /** Tokens available now. */
  get tokens(): number {
    this.#refill();
    return this.#tokens;
  }

  /** Spend `cost` tokens (default 1) and answer `true`, or answer `false` and spend none. */
  take(cost = 1): boolean {
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
      throw new TypeError('cost must be a positive number');
    }
    this.#refill();
    if (this.#tokens < cost) return false;
    this.#tokens -= cost;
    return true;
  }

  #refill(): void {
    const now = this.#now();
    const elapsed = now - this.#refilledAt;
    if (elapsed > 0) {
      this.#tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#refillPerMs);
    }
    this.#refilledAt = Math.max(this.#refilledAt, now);
  }
}
