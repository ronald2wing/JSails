/**
 * The appender: the bounded queue between the writes of this process and the
 * change feed.
 *
 * Changes are coalesced by collection and key while they wait, and an
 * `invalidate` absorbs the keys of its collection. One loop takes everything
 * that waits as a round and publishes it in batches, one at a time, retrying
 * each with a capped backoff. A batch that stays unpublished, or a queue that
 * grows past its bound, is dropped: the subscribers of this process are told
 * at once which collections to read again (`onDesync`), and those collections
 * stay queued as `invalidate`s, which go out once the feed answers so that
 * every other process reads them again too. A failure therefore costs a
 * reload and never a lost change, and no failed batch holds up a later one
 * for longer than its retries.
 *
 * The loop and its timers run in the context the appender was created in, so
 * they inherit nothing of the request whose write started them.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { invalidation, type LiveChangeFeed, type LiveChange } from 'jsails/live';
import { detach, escalate } from 'jsails/support';

import { LiveFeedErrors } from './live-errors.js';
import { backoffMs, createPause } from './pause.js';

/**
 * Options for {@link createChangeAppender}.
 *
 * @public
 */
export interface ChangeAppenderOptions {
  /** Where batches go. */
  readonly feed: Pick<LiveChangeFeed, 'publish'>;
  /** Told which collections lost changes; their subscribers must read them again. */
  readonly onDesync: (collections: ReadonlySet<string>) => void;
  /** Receives a report of every drop. */
  readonly onError: (error: Error) => void;
  /** Changes that may wait before the queue is dropped. Defaults to 10 000. */
  readonly maxPending?: number;
  /** Attempts per batch before it is dropped. Defaults to 5. */
  readonly attempts?: number;
  /** The first pause between attempts; it doubles with each. Defaults to 100 ms. */
  readonly retryMs?: number;
  /** The longest pause between attempts. Defaults to 5 s. */
  readonly maxRetryMs?: number;
}

/**
 * The appender of one process.
 *
 * @public
 */
export interface ChangeAppender {
  /**
   * Queue `changes`. Resolves once they were published or dropped; it never
   * rejects, so a write that does not wait for it loses nothing.
   */
  ingest(changes: readonly LiveChange[]): Promise<void>;
  /**
   * Give what waits one last attempt and stop. Changes ingested later are
   * dropped. Idempotent.
   */
  close(): Promise<void>;
}

/** Changes per published batch. */
const BATCH_SIZE = 500;
const DEFAULT_MAX_PENDING = 10_000;
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_RETRY_MS = 100;
const DEFAULT_MAX_RETRY_MS = 5000;

/** What waits for one collection: all of it, or the changes of single keys. */
type Waiting = 'all' | Map<string, LiveChange>;

/** Changes that wait together, and whoever waits for them. */
interface Round {
  readonly collections: Map<string, Waiting>;
  /** The collections that gained changes since their subscribers last read them. */
  readonly fresh: Set<string>;
  readonly settled: (() => void)[];
  size: number;
}

function emptyRound(): Round {
  return { collections: new Map(), fresh: new Set(), settled: [], size: 0 };
}

function invalidate(round: Round, collection: string): void {
  const waiting = round.collections.get(collection);
  if (waiting === 'all') return;
  round.size += 1 - (waiting?.size ?? 0);
  round.collections.set(collection, 'all');
}

function add(round: Round, change: LiveChange): void {
  round.fresh.add(change.collection);
  if (change.op === 'invalidate' || change.key === undefined) {
    invalidate(round, change.collection);
    return;
  }
  let waiting = round.collections.get(change.collection);
  if (waiting === 'all') return;
  if (waiting === undefined) {
    waiting = new Map();
    round.collections.set(change.collection, waiting);
  }
  const id = JSON.stringify(change.key);
  if (!waiting.has(id)) round.size += 1;
  waiting.set(id, change);
}

function changesOf(round: Round): LiveChange[] {
  return [...round.collections].flatMap(([collection, waiting]) =>
    waiting === 'all' ? [invalidation(collection)] : [...waiting.values()],
  );
}

/**
 * The appender of one process over `options.feed`.
 *
 * @public
 */
export function createChangeAppender(options: ChangeAppenderOptions): ChangeAppender {
  const { feed, onDesync, onError } = options;
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
  for (const [name, value] of Object.entries({ maxPending, attempts, retryMs, maxRetryMs })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`${name} must be a positive integer`);
    }
  }

  const detached = AsyncLocalStorage.snapshot();
  const pause = createPause();
  let queue = emptyRound();
  let loop: Promise<void> | undefined;
  /** Failed attempts since the last batch that was published. */
  let failures = 0;

  /** Publish `batch`; `false` when every attempt failed. */
  async function publish(batch: readonly LiveChange[]): Promise<boolean> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await feed.publish(batch);
        failures = 0;
        return true;
      } catch {
        // The feed reports its own failures; what is dropped because of one is
        // reported with the drop.
        failures += 1;
      }
      if (pause.ended || attempt >= attempts) return false;
      await pause.wait(backoffMs(failures, retryMs, maxRetryMs));
    }
  }

  /**
   * Tell this process's subscribers to read `round` again, and keep its
   * collections queued for everyone else's. Only what was not announced
   * before is announced: an outage would otherwise report, and reload, the
   * same collections at every attempt.
   */
  function drop(round: Round, reason: 'publish_failed' | 'overflow' | 'closed'): void {
    for (const collection of round.collections.keys()) {
      if (!pause.ended) invalidate(queue, collection);
    }
    for (const settle of round.settled) settle();
    if (round.fresh.size === 0) return;
    onDesync(round.fresh);
    onError(new LiveFeedErrors.Error('dropped', { reason }));
  }

  async function publishRound(round: Round): Promise<void> {
    const changes = changesOf(round);
    for (let offset = 0; offset < changes.length; offset += BATCH_SIZE) {
      if (await publish(changes.slice(offset, offset + BATCH_SIZE))) continue;
      // The rest of the round would only fail after it; the subscribers read
      // all of it again, the batches already published included.
      drop(round, pause.ended ? 'closed' : 'publish_failed');
      if (!pause.ended) await pause.wait(backoffMs(failures, retryMs, maxRetryMs));
      return;
    }
    for (const settle of round.settled) settle();
  }

  async function run(): Promise<void> {
    // Changes of writes that commit in the same turn share a round.
    await Promise.resolve();
    while (queue.size > 0) {
      const round = queue;
      queue = emptyRound();
      await publishRound(round);
    }
    loop = undefined;
  }

  function start(): void {
    if (loop !== undefined) return;
    detached(() => {
      loop = run();
      detach(loop, escalate);
    });
  }

  return {
    ingest(changes) {
      if (changes.length === 0 || pause.ended) return Promise.resolve();
      const settled = new Promise<void>((resolve) => {
        queue.settled.push(resolve);
      });
      for (const change of changes) add(queue, change);
      if (queue.size > maxPending) {
        const dropped = queue;
        queue = emptyRound();
        drop(dropped, 'overflow');
      }
      start();
      return settled;
    },
    async close() {
      pause.end();
      await loop;
    },
  };
}
