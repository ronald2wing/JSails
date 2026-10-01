/**
 * The Valkey-backed {@link RateLimitStore}, for limits shared by every
 * instance of an app.
 *
 * Each key `<prefix>:<rate-limit key>` holds its theoretical arrival time in
 * epoch milliseconds (written at full double precision), expiring when the
 * debt it records is paid, so an expired key and a fresh one admit alike.
 * `consume`, `penalize` and `reset` are each one Lua script: every entry of a
 * call is evaluated before any is written, so a call is atomic across
 * processes, and a denied or `check` entry is never written. The algorithm is
 * the cell rate step of `jsails/security`, evaluated at the instant the
 * caller passes, so every instance and the in-process fallback agree.
 *
 * Limits belong on a server that does not evict keys: an evicted key is a
 * budget given back. The first call reads `maxmemory-policy` (best effort) and
 * warns once when it is not `noeviction`; a deployment whose cache server
 * evicts gives the limits their own server (`cachePlugin({ rateLimit: { url }
 * })`).
 */

import { CacheErrors } from 'jsails/cache';
import type { ValkeyClient, ValkeyConnections, ValkeyScript } from 'jsails/plugin-sdk';
import {
  RateLimitErrors,
  type RateLimitDecision,
  type RateLimitEntry,
  type RateLimitStore,
} from 'jsails/security';

import { assertConnections, backendError, commandClient, resolvePrefix } from './valkey-backend.js';

/** The store's key segment inside the app key prefix. */
const RATE_LIMIT_KEY_SEGMENT = 'ratelimit';

/**
 * The step every script shares: `ARGV[1]` the instant, then per key four
 * values (limit, windowMs, cost, check). `stored` is the key's arrival time,
 * if it holds one past `now`.
 */
const STEP = `
local now = tonumber(ARGV[1])
local function from_of(key)
  local raw = redis.call('GET', key)
  if raw then
    local value = tonumber(raw)
    if value and value > now then return value end
  end
  return now
end
local function write(key, tat)
  local ttl = math.ceil(tat - now)
  if ttl < 1 then ttl = 1 end
  redis.call('SET', key, string.format('%.17g', tat), 'PX', ttl)
end
`;

/**
 * Returns `{ allowed, retryAfterMs, (allowed, remaining, resetAfterMs) per
 * key }`, every number an integer.
 */
const CONSUME_SCRIPT = `-- jsails:rate-limit-consume
${STEP}
local all = 1
local retry = 0
local tats = {}
local out = {}
for i = 1, #KEYS do
  local base = 1 + (i - 1) * 4
  local limit = tonumber(ARGV[base + 1])
  local window = tonumber(ARGV[base + 2])
  local cost = tonumber(ARGV[base + 3])
  local interval = window / limit
  local from = from_of(KEYS[i])
  local tat = from + interval * cost
  local owed = tat - now
  if owed <= window then
    tats[i] = tat
    out[#out + 1] = 1
    out[#out + 1] = math.floor((window - owed) / interval + 1e-9)
    out[#out + 1] = math.ceil(owed)
  else
    all = 0
    local wait = math.ceil(owed - window)
    if wait > retry then retry = wait end
    local left = math.floor((window - (from - now)) / interval + 1e-9)
    if left < 0 then left = 0 end
    out[#out + 1] = 0
    out[#out + 1] = left
    out[#out + 1] = math.ceil(from - now)
  end
end
if all == 1 then
  for i = 1, #KEYS do
    if ARGV[1 + (i - 1) * 4 + 4] ~= '1' then write(KEYS[i], tats[i]) end
  end
end
local reply = { all, retry }
for i = 1, #out do reply[#reply + 1] = out[i] end
return reply
`;

/** Charges every key without the admission test, at most one window ahead. */
const PENALIZE_SCRIPT = `-- jsails:rate-limit-penalize
${STEP}
for i = 1, #KEYS do
  local base = 1 + (i - 1) * 4
  local limit = tonumber(ARGV[base + 1])
  local window = tonumber(ARGV[base + 2])
  local cost = tonumber(ARGV[base + 3])
  local tat = from_of(KEYS[i]) + (window / limit) * cost
  if tat > now + window then tat = now + window end
  write(KEYS[i], tat)
end
return #KEYS
`;

/** Forgets every key. */
const RESET_SCRIPT = `-- jsails:rate-limit-reset
for i = 1, #KEYS do redis.call('DEL', KEYS[i]) end
return #KEYS
`;

/** What the eviction check warns, once per store. */
export const RATE_LIMIT_EVICTION_WARNING: string =
  "the rate-limit store's Valkey server may evict keys (maxmemory-policy is not noeviction), " +
  'so an exhausted limit can be reset; give the limits a server that does not evict';

/**
 * Options for {@link ValkeyRateLimitStore}.
 *
 * @public
 */
export interface ValkeyRateLimitStoreOptions {
  /** The Valkey connections the limits live on; the store never closes them. */
  readonly connections: ValkeyConnections;
  /** Key prefix. Defaults to `<app key prefix>:ratelimit`. */
  readonly prefix?: string;
  /** Receives the eviction warning. Defaults to `process.emitWarning`. */
  readonly onWarning?: (message: string) => void;
}

/** The script arguments of `entries` at `now`. */
function argumentsOf(entries: readonly RateLimitEntry[], now: number): (string | number)[] {
  const args: (string | number)[] = [String(now)];
  for (const entry of entries) {
    args.push(entry.limit, entry.windowMs, entry.cost, entry.check === true ? '1' : '0');
  }
  return args;
}

const MAX_LIMIT = 1_000_000_000;
const MAX_WINDOW_MS = 2_147_483_647;

function isPositiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

/** Refuse a malformed entry list, as the contract requires, value-free. */
function assertEntries(entries: readonly RateLimitEntry[], now: number): void {
  if (!Array.isArray(entries) || !Number.isFinite(now)) {
    throw new RateLimitErrors.Error('invalid_entry');
  }
  for (const entry of entries as readonly unknown[]) {
    const candidate = entry as Partial<RateLimitEntry> | null;
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      typeof candidate.key !== 'string' ||
      candidate.key.length === 0 ||
      !isPositiveInteger(candidate.limit, MAX_LIMIT) ||
      !isPositiveInteger(candidate.windowMs, MAX_WINDOW_MS) ||
      !isPositiveInteger(candidate.cost, MAX_LIMIT) ||
      (candidate.check !== undefined && typeof candidate.check !== 'boolean')
    ) {
      throw new RateLimitErrors.Error('invalid_entry');
    }
  }
}

/**
 * Valkey-backed rate-limit store. Construction opens no connection; `close`
 * stops the store (later calls reject `cache.closed`) and leaves the
 * connections open.
 *
 * @public
 */
export class ValkeyRateLimitStore implements RateLimitStore {
  readonly #connections: ValkeyConnections;
  readonly #prefix: string;
  readonly #consume: ValkeyScript;
  readonly #penalize: ValkeyScript;
  readonly #reset: ValkeyScript;
  readonly #onWarning: (message: string) => void;
  #checkedEviction = false;
  #closed = false;

  constructor(options: ValkeyRateLimitStoreOptions) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new CacheErrors.Error('invalid_option', { option: 'ValkeyRateLimitStore' });
    }
    if (options.onWarning !== undefined && typeof options.onWarning !== 'function') {
      throw new CacheErrors.Error('invalid_option', { option: 'onWarning' });
    }
    this.#connections = assertConnections(options.connections);
    this.#prefix = resolvePrefix(
      options.prefix,
      `${this.#connections.prefix}:${RATE_LIMIT_KEY_SEGMENT}`,
    );
    this.#onWarning = options.onWarning ?? ((message) => process.emitWarning(message));
    this.#consume = this.#connections.script({ lua: CONSUME_SCRIPT });
    this.#penalize = this.#connections.script({ lua: PENALIZE_SCRIPT });
    this.#reset = this.#connections.script({ lua: RESET_SCRIPT });
  }

  async consume(entries: readonly RateLimitEntry[], nowMs: number): Promise<RateLimitDecision> {
    assertEntries(entries, nowMs);
    this.#assertOpen();
    if (entries.length === 0) {
      return Object.freeze({ allowed: true, retryAfterMs: 0, entries: Object.freeze([]) });
    }
    await this.#checkEvictionOnce();
    const reply = await this.#run(
      this.#consume,
      entries.map((entry) => this.#keyFor(entry.key)),
      argumentsOf(entries, nowMs),
    );
    return decisionOf(reply, entries.length);
  }

  async penalize(entries: readonly RateLimitEntry[], nowMs: number): Promise<void> {
    assertEntries(entries, nowMs);
    this.#assertOpen();
    if (entries.length === 0) return;
    await this.#checkEvictionOnce();
    await this.#run(
      this.#penalize,
      entries.map((entry) => this.#keyFor(entry.key)),
      argumentsOf(entries, nowMs),
    );
  }

  async reset(keys: readonly string[]): Promise<void> {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || key === '')) {
      throw new RateLimitErrors.Error('invalid_entry');
    }
    this.#assertOpen();
    if (keys.length === 0) return;
    await this.#run(
      this.#reset,
      keys.map((key) => this.#keyFor(key)),
      [],
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new CacheErrors.Error('closed', { store: 'rate_limit' });
  }

  #keyFor(key: string): string {
    return `${this.#prefix}:${key}`;
  }

  async #run(
    script: ValkeyScript,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    try {
      return await script.run(keys, args);
    } catch (error) {
      throw backendError('rate_limit', error);
    }
  }

  async #checkEvictionOnce(): Promise<void> {
    if (this.#checkedEviction) return;
    const client = await commandClient(this.#connections, 'rate_limit');
    if (this.#checkedEviction) return;
    this.#checkedEviction = true;
    await this.#checkEviction(client);
  }

  async #checkEviction(client: ValkeyClient): Promise<void> {
    let reply: unknown;
    try {
      reply = await client.config('GET', 'maxmemory-policy');
    } catch {
      // Managed servers often refuse CONFIG; the check is advice, not a gate.
      return;
    }
    const policy = Array.isArray(reply) ? reply[1] : undefined;
    if (typeof policy === 'string' && policy !== 'noeviction') {
      try {
        this.#onWarning(RATE_LIMIT_EVICTION_WARNING);
      } catch {
        // A throwing observer must not fail the call it reports on.
      }
    }
  }
}

/** The decision a consume reply encodes; a reply of any other shape is a backend fault. */
function decisionOf(reply: unknown, count: number): RateLimitDecision {
  if (!Array.isArray(reply) || reply.length !== 2 + count * 3) {
    throw backendError('rate_limit', undefined);
  }
  const numbers = reply.map((value: unknown) => Number(value));
  if (numbers.some((value) => !Number.isSafeInteger(value))) {
    throw backendError('rate_limit', undefined);
  }
  const entries = Array.from({ length: count }, (_unused, index) => {
    const base = 2 + index * 3;
    return Object.freeze({
      allowed: numbers[base] === 1,
      remaining: numbers[base + 1] as number,
      resetAfterMs: numbers[base + 2] as number,
    });
  });
  return Object.freeze({
    allowed: numbers[0] === 1,
    retryAfterMs: numbers[1] as number,
    entries: Object.freeze(entries),
  });
}
