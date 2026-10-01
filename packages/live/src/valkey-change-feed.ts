/**
 * The change feed of a deployment: a Valkey stream every instance appends its
 * batches to and tails.
 *
 * A publish is one `XADD <key> MAXLEN ~ <n> * batch <json>` on the app's
 * shared command connection. One tailer per instance reads the stream in
 * bounded pages with a blocking `XREAD` on a connection of its own, and hands
 * every batch, its own instance's included, to the subscribers: one path, so
 * batches arrive in stream order everywhere.
 *
 * The tailer's position is its own: the id of the last entry it consumed. It
 * is never persisted and never given to a client; a tailer that cannot be
 * sure it read everything says so (`onGap`) and goes on from the end of the
 * stream:
 *
 * - **Trimmed past, or recreated.** Trimming takes the oldest entries first,
 *   so while the stream still holds an entry at or before the position, none
 *   after it is gone. Once it holds none, the entry after the position may
 *   have been trimmed, or the stream recreated beneath the tailer (a flush, an
 *   eviction, a restart without persistence), whose `XADD *` ids go on from
 *   the clock and so read as the next entries. Neither can be told from the
 *   other, so both are a gap, and every page is checked against the stream's
 *   first entry (`XINFO STREAM`): the first page of a recreated stream need
 *   not be full. Only a tailer that began before the stream held anything
 *   knows that nothing it should read is gone while nothing was trimmed.
 * - **Moved away.** A read that ends with nothing is checked against the
 *   stream's last id. A different id with nothing to read after this tailer's
 *   position means the stream was recreated (a flush, a failover to a replica
 *   that lags).
 * - **Failed read.** The tailer backs off and starts again from the end.
 * - **Reconnected.** The position still holds, but a failover may have lost
 *   entries with it, so a reconnect is a gap at once.
 *
 * A gap that was none costs its subscribers one reload. The end is read before
 * `onGap` is called, so whatever the reload does not see is delivered.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { isLiveChange, type LiveChangeFeed, type LiveChange } from 'jsails/live';
import { resolveValkeyPrefix, type ValkeyClient, type ValkeyConnections } from 'jsails/plugin-sdk';
import { detach, escalate } from 'jsails/support';

import { LiveFeedErrors, reasonOf } from './live-errors.js';
import { backoffMs, createPause } from './pause.js';

/**
 * Options for {@link createValkeyChangeFeed}.
 *
 * @public
 */
export interface ValkeyChangeFeedOptions {
  /** The app's Valkey connections; the feed never closes them. */
  readonly connections: ValkeyConnections;
  /** Key prefix of the stream. Defaults to `<app key prefix>:live`. */
  readonly prefix?: string;
  /** Batches the stream keeps, approximately. Defaults to 1000; at least 100. */
  readonly maxBatches?: number;
  /** Receives a report of every failed read. */
  readonly onError: (error: Error) => void;
  /** How long one read waits for entries. Defaults to 5 s. */
  readonly blockMs?: number;
}

const DEFAULT_MAX_BATCHES = 1000;
const DEFAULT_BLOCK_MS = 5000;
/** Entries per read, and the fewest the stream may keep: fewer would trim past a reader within one page. */
const PAGE_SIZE = 100;
const RETRY_MS = 250;
const MAX_RETRY_MS = 5000;
const START = '0-0';

/** What the server says about the stream. */
interface StreamState {
  readonly lastId: string;
  /** The id of the oldest entry it holds; `undefined` when it holds none. */
  readonly firstId: string | undefined;
  /** How many entries it no longer holds of those ever added to it. */
  readonly trimmed: number;
}

interface Subscriber {
  readonly onBatch: (batch: readonly LiveChange[]) => void;
  readonly onGap: () => void;
}

function unavailable(error: unknown): Error {
  return new LiveFeedErrors.Error('unavailable', { reason: reasonOf(error) });
}

/** The named value of a flat `[name, value, ...]` reply. */
function fieldOf(reply: unknown, name: string): unknown {
  if (!Array.isArray(reply)) return undefined;
  const index = reply.findIndex((value, at) => at % 2 === 0 && value === name);
  return index === -1 ? undefined : (reply as readonly unknown[])[index + 1];
}

const STREAM_ID = /^\d+-\d+$/;

function isStreamId(value: unknown): value is string {
  return typeof value === 'string' && STREAM_ID.test(value);
}

/** The stream's state; a stream that does not exist yet is an empty one. */
async function streamState(client: ValkeyClient, key: string): Promise<StreamState> {
  // Asked for first: XINFO answers a missing stream with an error whose text
  // is the only thing that tells it from any other.
  if ((await client.exists(key)) === 0) return { lastId: START, firstId: undefined, trimmed: 0 };
  const reply: unknown = await client.xinfo('STREAM', key);
  const lastId = fieldOf(reply, 'last-generated-id');
  const added = Number(fieldOf(reply, 'entries-added'));
  const length = Number(fieldOf(reply, 'length'));
  const first = fieldOf(reply, 'first-entry');
  const firstId: unknown = Array.isArray(first) ? (first as readonly unknown[])[0] : undefined;
  if (
    !isStreamId(lastId) ||
    !Number.isSafeInteger(added) ||
    !Number.isSafeInteger(length) ||
    (length > 0 && !isStreamId(firstId))
  ) {
    throw new LiveFeedErrors.Error('unavailable', { reason: 'unexpected_reply' });
  }
  return {
    lastId,
    firstId: length > 0 ? (firstId as string) : undefined,
    trimmed: added - length,
  };
}

/** Whether stream id `a` is `b` or comes before it. */
function atOrBefore(a: string, b: string): boolean {
  const [aTime = 0n, aSequence = 0n] = a.split('-').map(BigInt);
  const [bTime = 0n, bSequence = 0n] = b.split('-').map(BigInt);
  return aTime === bTime ? aSequence <= bSequence : aTime < bTime;
}

/**
 * Whether the stream still holds every entry after `position`: it holds one
 * at or before it, or `position` is the start and nothing was ever trimmed.
 * A stream that holds nothing any more lost nothing that was read with it.
 */
function holdsAfter(state: StreamState, position: string): boolean {
  const { firstId, trimmed } = state;
  if (firstId === undefined || atOrBefore(firstId, position)) return true;
  return position === START && trimmed === 0;
}

/** The entries of an `XREAD` reply of one stream: each entry's id and fields. */
function entriesOf(reply: unknown): readonly (readonly [string, unknown])[] {
  const stream: unknown = Array.isArray(reply) ? (reply as readonly unknown[])[0] : undefined;
  const entries: unknown = Array.isArray(stream) ? (stream as readonly unknown[])[1] : undefined;
  if (!Array.isArray(entries)) return [];
  return (entries as readonly unknown[]).flatMap((entry): (readonly [string, unknown])[] => {
    if (!Array.isArray(entry)) return [];
    const [id, fields] = entry as readonly unknown[];
    return typeof id === 'string' ? [[id, fields]] : [];
  });
}

/** The changes an entry carries, or `undefined` for an entry this code did not write. */
function batchOf(fields: unknown): readonly LiveChange[] | undefined {
  const payload = fieldOf(fields, 'batch');
  if (typeof payload !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  return Array.isArray(parsed) && parsed.every(isLiveChange) ? parsed : undefined;
}

/**
 * Open the shared change feed. Reads the stream's end before it resolves, so
 * a server that cannot be reached fails here, within the connection's
 * deadlines, and a subscriber misses nothing published from now on. Tailing
 * starts with the first subscriber; a process that only publishes holds no
 * connection of its own.
 *
 * @throws `live_feed.unavailable` when the server cannot be reached.
 *
 * @public
 */
export async function createValkeyChangeFeed(
  options: ValkeyChangeFeedOptions,
): Promise<LiveChangeFeed> {
  const { connections, onError } = options;
  const key = `${resolveValkeyPrefix(options.prefix, `${connections.prefix}:live`)}:changes`;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  if (!Number.isSafeInteger(maxBatches) || maxBatches < PAGE_SIZE) {
    throw new TypeError(`maxBatches must be an integer of at least ${PAGE_SIZE}`);
  }
  const blockMs = options.blockMs ?? DEFAULT_BLOCK_MS;
  if (!Number.isSafeInteger(blockMs) || blockMs < 1) {
    throw new TypeError('blockMs must be a positive integer');
  }

  const detached = AsyncLocalStorage.snapshot();
  const pause = createPause();
  const subscribers = new Set<Subscriber>();
  let reader: ValkeyClient | undefined;
  let tail: Promise<void> | undefined;

  async function end(): Promise<string> {
    return (await streamState(await connections.shared('command'), key)).lastId;
  }

  let position: string;
  try {
    position = await end();
  } catch (error) {
    throw unavailable(error);
  }

  function gap(): void {
    for (const subscriber of [...subscribers]) subscriber.onGap();
  }

  /** The tailer's connection, opened on first use; its later reconnects are gaps. */
  async function connectReader(): Promise<ValkeyClient> {
    if (reader !== undefined) return reader;
    const client = await connections.dedicated('blocking', 'live-feed');
    if (pause.ended) {
      client.disconnect();
      throw new LiveFeedErrors.Error('closed');
    }
    reader = client;
    client.on('ready', () => {
      if (reader === client) detached(gap);
    });
    client.on('end', () => {
      if (reader === client) reader = undefined;
    });
    return client;
  }

  function dropReader(): void {
    const client = reader;
    reader = undefined;
    client?.disconnect();
  }

  /**
   * Read one page and deliver it; `false` when entries may have been missed.
   *
   * A blocking read that ends with nothing is checked over the command
   * connection, which answers within a deadline: entries found there mean
   * they arrived a moment ago or the blocking connection is dead, so they are
   * delivered and that connection is replaced.
   */
  async function readPage(): Promise<boolean> {
    const client = await connectReader();
    let entries = entriesOf(
      await client.xread('COUNT', PAGE_SIZE, 'BLOCK', blockMs, 'STREAMS', key, position),
    );
    if (pause.ended) return true;
    const command = await connections.shared('command');
    if (entries.length === 0) {
      const { lastId } = await streamState(command, key);
      if (lastId === position) return true;
      dropReader();
      entries = entriesOf(await command.xread('COUNT', PAGE_SIZE, 'STREAMS', key, position));
    }
    const last = entries.at(-1);
    if (last === undefined) return false;
    if (!holdsAfter(await streamState(command, key), position)) return false;
    position = last[0];
    let readable = true;
    for (const [, fields] of entries) {
      const batch = batchOf(fields);
      if (batch === undefined) readable = false;
      else for (const subscriber of [...subscribers]) subscriber.onBatch(batch);
    }
    // An entry another version of this code wrote may say anything.
    return readable;
  }

  async function run(): Promise<void> {
    let failures = 0;
    let missed = false;
    while (!pause.ended) {
      try {
        if (missed) {
          position = await end();
          missed = false;
          gap();
        } else {
          missed = !(await readPage());
        }
        failures = 0;
      } catch (error) {
        if (pause.ended) return;
        failures += 1;
        missed = true;
        dropReader();
        // Once per outage; what fails after it fails for the same reason.
        if (failures === 1) onError(unavailable(error));
        await pause.wait(backoffMs(failures, RETRY_MS, MAX_RETRY_MS));
      }
    }
  }

  return {
    async publish(batch) {
      if (pause.ended) throw new LiveFeedErrors.Error('closed');
      try {
        const client = await connections.shared('command');
        await client.xadd(key, 'MAXLEN', '~', maxBatches, '*', 'batch', JSON.stringify(batch));
      } catch (error) {
        throw unavailable(error);
      }
    },
    subscribe(onBatch, onGap) {
      const subscriber: Subscriber = { onBatch, onGap };
      subscribers.add(subscriber);
      if (!pause.ended && tail === undefined) {
        detached(() => {
          tail = run();
          detach(tail, escalate);
        });
      }
      return () => {
        subscribers.delete(subscriber);
      };
    },
    async close() {
      pause.end();
      subscribers.clear();
      dropReader();
      await tail;
    },
  };
}
