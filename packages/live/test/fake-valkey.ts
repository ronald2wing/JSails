/**
 * An in-memory stand-in for the slice of Valkey the live layer uses: one
 * stream's `XADD … MAXLEN ~`, `XREAD` (blocking and not), `XINFO STREAM` and
 * `EXISTS`. It is deliberately not a general Redis: only the commands the
 * change feed issues exist, so a test cannot silently pass against a stub that
 * does nothing. Its ids come from one clock that never goes back, as `XADD *`
 * ids do, so a recreated stream's entries sort after the old ones.
 *
 * The feed takes its clients from the app's connection provider, so
 * {@link FakeValkey.connections} builds a real provider whose clients all talk
 * to this one fake server, as every instance of a deployment talks to one
 * Valkey.
 */

import { EventEmitter } from 'node:events';

import { definePlugin, type JsailsPlugin } from 'jsails/extensions';
import { createValkeyConnections, valkeyToken, type ValkeyConnections } from 'jsails/plugin-sdk';

type Entry = readonly [id: string, fields: readonly string[]];

interface Stream {
  entries: Entry[];
  added: number;
  lastId: string;
}

/** The app key prefix every fake provider uses, so the live keys are `jsails:live:*`. */
export const FAKE_APP_PREFIX = 'jsails';

/**
 * A plugin standing in for `valkeyPlugin`: it registers one app instance's
 * provider over the fake under `valkeyToken` and closes it on teardown.
 */
export function fakeValkeyPlugin(fake: FakeValkey): JsailsPlugin {
  return definePlugin({
    name: 'valkey',
    setup({ services }) {
      const connections = fake.connections();
      services.provide(valkeyToken, connections);
      return () => connections.close();
    },
  });
}

/** A shared fake server: one instance backs several clients, as Valkey does. */
export interface FakeValkey {
  /** Fails the next command of this name with the error. */
  failNext(command: string, error: Error): void;
  /** When set, every new connection fails its connect with this error. */
  refuseConnect: Error | undefined;
  /** Every `XREAD`, as its `COUNT`, `BLOCK` (absent for a plain one) and position. */
  readonly reads: readonly {
    readonly count: number;
    readonly block?: number;
    readonly id: string;
  }[];
  /** The ids a stream holds. */
  ids(key: string): readonly string[];
  /** Append an entry as another process would. */
  add(key: string, payload: string): string;
  /** Delete a stream, as a flush would; the next one's ids go on from the clock. */
  flush(key: string): void;
  /** Hold the delivery of blocking reads until the returned function is called. */
  pauseReads(): () => void;
  /** How many blocking reads wait right now. */
  readonly blocked: number;
  /** Announce a reconnect on every open blocking connection. */
  reconnect(): void;
  /** A new provider (one app instance's connections) over the fake. */
  connections(): ValkeyConnections;
}

const order = (id: string): number => Number(id.split('-')[0]);

export function createFakeValkey(): FakeValkey {
  const streams = new Map<string, Stream>();
  const failures = new Map<string, Error>();
  const reads: { count: number; block?: number; id: string }[] = [];
  const clients = new Set<FakeRedis>();
  /** Re-examines every blocked read. */
  const waiting = new Set<() => void>();
  let refuseConnect: Error | undefined;
  let held = false;
  /** The clock `XADD *` takes its ids from. */
  let clock = 0;

  function takeFailure(command: string): void {
    const failure = failures.get(command);
    if (failure === undefined) return;
    failures.delete(command);
    throw failure;
  }

  function wake(): void {
    if (!held) for (const look of [...waiting]) look();
  }

  function add(key: string, fields: readonly string[], maxLength?: number): string {
    const stream = streams.get(key) ?? { entries: [], added: 0, lastId: '0-0' };
    streams.set(key, stream);
    clock += 1;
    const id = `${clock}-0`;
    stream.added += 1;
    stream.lastId = id;
    stream.entries.push([id, fields]);
    // `MAXLEN ~` trims approximately; the fake trims exactly, which is the
    // stricter behaviour and therefore a valid stand-in.
    if (maxLength !== undefined && stream.entries.length > maxLength) {
      stream.entries = stream.entries.slice(-maxLength);
    }
    wake();
    return id;
  }

  function page(key: string, after: string, count: number): unknown {
    const found = (streams.get(key)?.entries ?? [])
      .filter(([id]) => order(id) > order(after))
      .slice(0, count);
    return found.length === 0 ? null : [[key, found.map(([id, fields]) => [id, [...fields]])]];
  }

  /** The ioredis surface the provider and the feed call. */
  class FakeRedis extends EventEmitter {
    private ended = false;
    /** Rejects the blocked read of this connection. */
    private interrupt: (() => void) | undefined;

    constructor(_url: string, _options: object) {
      super();
    }

    async connect(): Promise<void> {
      if (refuseConnect !== undefined) throw refuseConnect;
      clients.add(this);
      this.emit('ready');
    }

    disconnect(): void {
      if (this.ended) return;
      this.ended = true;
      clients.delete(this);
      this.interrupt?.();
      this.emit('end');
    }

    get isBlocked(): boolean {
      return this.interrupt !== undefined;
    }

    async exists(key: string): Promise<number> {
      takeFailure('exists');
      return streams.has(key) ? 1 : 0;
    }

    async xinfo(_subcommand: 'STREAM', key: string): Promise<unknown> {
      takeFailure('xinfo');
      const stream = streams.get(key);
      if (stream === undefined) throw new Error('ERR no such key');
      const [first] = stream.entries;
      return [
        'length',
        stream.entries.length,
        'last-generated-id',
        stream.lastId,
        'entries-added',
        stream.added,
        'first-entry',
        first === undefined ? null : [first[0], [...first[1]]],
      ];
    }

    async xadd(
      key: string,
      _maxLen: 'MAXLEN',
      _approximately: '~',
      maxLength: number,
      _id: '*',
      field: string,
      value: string,
    ): Promise<string> {
      takeFailure('xadd');
      return add(key, [field, value], maxLength);
    }

    async xread(...args: readonly (string | number)[]): Promise<unknown> {
      takeFailure('xread');
      const option = (name: string): string | number | undefined => {
        const index = args.indexOf(name);
        return index === -1 ? undefined : args[index + 1];
      };
      const count = Number(option('COUNT'));
      const block = option('BLOCK');
      const [key, id] = args.slice(args.indexOf('STREAMS') + 1).map(String) as [string, string];
      reads.push({ count, id, ...(block === undefined ? {} : { block: Number(block) }) });
      if (block === undefined) return page(key, id, count);
      if (!held) {
        const found = page(key, id, count);
        if (found !== null) return found;
      }
      return new Promise((resolve, reject) => {
        const finish = (): void => {
          clearTimeout(timer);
          waiting.delete(look);
          this.interrupt = undefined;
        };
        const look = (): void => {
          const found = page(key, id, count);
          if (found === null) return;
          finish();
          resolve(found);
        };
        const timer = setTimeout(() => {
          finish();
          resolve(null);
        }, Number(block));
        this.interrupt = () => {
          finish();
          reject(new Error('Connection is closed.'));
        };
        waiting.add(look);
      });
    }
  }

  return {
    failNext(command, error) {
      failures.set(command, error);
    },
    get refuseConnect() {
      return refuseConnect;
    },
    set refuseConnect(error: Error | undefined) {
      refuseConnect = error;
    },
    reads,
    ids: (key) => (streams.get(key)?.entries ?? []).map(([id]) => id),
    add: (key, payload) => add(key, ['batch', payload]),
    flush(key) {
      streams.delete(key);
    },
    pauseReads() {
      held = true;
      return () => {
        held = false;
        wake();
      };
    },
    get blocked() {
      return waiting.size;
    },
    reconnect() {
      for (const client of [...clients]) if (client.isBlocked) client.emit('ready');
    },
    connections: () =>
      createValkeyConnections('redis://user:secret@valkey.internal:6379/0', {
        appPrefix: FAKE_APP_PREFIX,
        name: 'live-test',
        dependencies: { RedisClient: FakeRedis },
      }),
  };
}
