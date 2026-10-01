/**
 * `useLive` — the browser hook for the live layer (`@jsails/live/client`).
 *
 * One hook call owns one subscription: it connects, subscribes, applies every
 * message to a {@link LiveClientStore}, and exposes the rows and connection
 * status as `@preact/signals` so a Preact island re-renders on change.
 *
 * **A reconnect starts over.** Every subscribe is answered with a snapshot that
 * replaces the rows, so a client that was away holds no row the server no longer
 * returns and nothing has to be replayed. A connection that died without a close
 * is ended by Engine.IO's own ping timeout, which reconnects and so resubscribes.
 *
 * The hook is deliberately not a query language: it takes a publication name and
 * params, never a collection name or a predicate. The server decides membership.
 *
 * **The hook is inert without a browser.** A static export imports the island
 * module to render its markup, so the hook body runs on the server. Opening a
 * socket there would connect to nothing, fail, and schedule a reconnect timer
 * that keeps the build process alive forever. Outside a browser the hook returns
 * empty rows and a `connecting` status and never constructs a socket; the first
 * client render matches the server markup, and hydration opens the real one.
 */

import { signal, type ReadonlySignal } from '@preact/signals';
import { io, type ManagerOptions, type Socket, type SocketOptions } from 'socket.io-client';

import type { LiveRow, LiveServerMessage } from 'jsails/live';

import { LIVE_EVENTS, LIVE_PATH } from '../wire.js';
import { createLiveClientStore, type LiveClientStore } from './client-store.js';

/** Connection state surfaced to the island. */
export type LiveStatus = 'connecting' | 'live' | 'error';

/** The reactive result of {@link useLive}. */
export interface UseLiveResult {
  /** The rows currently held, in insertion order. Sort by a position column. */
  readonly rows: ReadonlySignal<readonly LiveRow[]>;
  /** Connection state. */
  readonly status: ReadonlySignal<LiveStatus>;
  /** The last error code, or `null`. Value-free: the server never sends a message. */
  readonly error: ReadonlySignal<string | null>;
  /** Close the subscription and the socket. Idempotent. */
  dispose(): void;
}

/** Options for {@link useLive}. */
export interface UseLiveOptions {
  /** The publication to subscribe to. */
  readonly publication: string;
  /** Params validated by the publication's schema. Defaults to `{}`. */
  readonly params?: Record<string, unknown>;
  /** The collection the publication projects. Required: a snapshot carries no collection. */
  readonly collection: string;
  /** Socket.IO server URL. Defaults to the page origin. */
  readonly url?: string;
  /** Engine.IO path. Defaults to `/_jsails/live`. */
  readonly path?: string;
  /**
   * Extra handshake headers. Node-only: a browser ignores this and sends its own
   * `Origin`, which the server's allowlist checks. Tests and non-browser callers
   * use it to supply the `Origin` the adapter requires.
   */
  readonly extraHeaders?: Record<string, string>;
  /**
   * Socket factory. Defaults to `socket.io-client`'s `io`. Tests inject a
   * controllable socket; a custom transport can supply its own.
   *
   * Supplying this also opts out of the browser guard: an injected factory is
   * an explicit request to connect, so a Node test can drive the hook without a
   * `window`. The default factory is guarded because it is the one that would
   * otherwise run during a static export.
   */
  readonly createSocket?: (
    url: string | undefined,
    options: Partial<ManagerOptions & SocketOptions>,
  ) => Socket;
}

/**
 * Subscribe to a publication and expose its rows reactively.
 *
 * Call it once per island. The returned `dispose` must be called on unmount;
 * a Preact `useEffect` cleanup is the usual place.
 */
export function useLive(options: UseLiveOptions): UseLiveResult {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('useLive requires an options object');
  }
  const { publication, collection } = options;
  if (typeof publication !== 'string' || publication.length === 0) {
    throw new TypeError('useLive requires a non-empty publication name');
  }
  if (typeof collection !== 'string' || collection.length === 0) {
    throw new TypeError('useLive requires a non-empty collection name');
  }

  // A static export imports this module to render the island's markup, so the
  // hook body runs on the server. `socket.io-client` would connect to nothing,
  // fail, and reschedule a reconnect timer forever — the build never exits.
  // An injected factory is an explicit request to connect, so it bypasses this.
  if (options.createSocket === undefined && typeof window === 'undefined') {
    return inertResult();
  }

  const params = options.params ?? {};
  const path = options.path ?? LIVE_PATH;

  const store: LiveClientStore = createLiveClientStore(collection);
  const rows = signal<readonly LiveRow[]>([]);
  const status = signal<LiveStatus>('connecting');
  const error = signal<string | null>(null);

  let subscriptionId: string | undefined;
  let disposed = false;

  const socketOptions: Partial<ManagerOptions & SocketOptions> = {
    path,
    transports: ['websocket'],
    autoConnect: true,
    ...(options.extraHeaders === undefined ? {} : { extraHeaders: options.extraHeaders }),
  };
  const createSocket = options.createSocket ?? io;
  const socket: Socket = createSocket(options.url, socketOptions);

  function publishRows(): void {
    rows.value = [...store.rows().values()];
  }

  const unsubscribeStore = store.subscribe(publishRows);

  function subscribe(): void {
    socket.emit(LIVE_EVENTS.subscribe, { publication, params }, (ack: unknown) => {
      if (disposed) {
        return;
      }
      const response = isRecord(ack) ? ack : {};
      // The snapshot that precedes an accepted subscribe has made it live.
      if (response['ok'] === true) {
        return;
      }
      const reason = response['error'];
      error.value = typeof reason === 'string' ? reason : 'subscribe_failed';
      status.value = 'error';
    });
  }

  function handleMessage(message: LiveServerMessage): void {
    if (disposed) {
      return;
    }
    if (message.type === 'error') {
      error.value = message.code;
      status.value = 'error';
      return;
    }
    subscriptionId = message.subscriptionId;
    store.apply(message);
    status.value = 'live';
    error.value = null;
  }

  socket.on('connect', () => {
    if (disposed) {
      return;
    }
    status.value = 'connecting';
    subscribe();
  });

  socket.on('disconnect', () => {
    if (disposed) {
      return;
    }
    status.value = 'connecting';
  });

  socket.on('connect_error', () => {
    if (disposed) {
      return;
    }
    status.value = 'error';
    error.value = 'connect_failed';
  });

  socket.on(LIVE_EVENTS.message, (message: unknown) => {
    if (isServerMessage(message)) {
      handleMessage(message);
    }
  });

  return {
    rows,
    status,
    error,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      unsubscribeStore();
      if (subscriptionId !== undefined) {
        socket.emit(LIVE_EVENTS.unsubscribe, { subscriptionId });
        subscriptionId = undefined;
      }
      socket.removeAllListeners();
      socket.disconnect();
      store.reset();
      // The store listener is already detached, so the reset above cannot
      // publish; clear the signal directly or the island keeps stale rows.
      rows.value = [];
    },
  };
}

/**
 * The result returned outside a browser: no socket, no subscription, no rows.
 *
 * `connecting` is the honest status — nothing has connected yet, and the client
 * render that follows hydration starts from the same state, so the markup
 * matches. `dispose` is a no-op because there is nothing to release.
 */
function inertResult(): UseLiveResult {
  return {
    rows: signal<readonly LiveRow[]>([]),
    status: signal<LiveStatus>('connecting'),
    error: signal<string | null>(null),
    dispose(): void {
      // Nothing was opened, so nothing needs closing.
    },
  };
}

/**
 * Structural guard for a server message.
 *
 * The socket is a trust boundary: a malformed payload must be dropped, not
 * applied. Only the fields the store reads are checked.
 */
function isServerMessage(value: unknown): value is LiveServerMessage {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value['subscriptionId'] !== 'string') {
    return false;
  }
  if (value['type'] === 'snapshot') {
    return Array.isArray(value['rows']);
  }
  if (value['type'] === 'change') {
    return (
      typeof value['collection'] === 'string' &&
      typeof value['id'] === 'string' &&
      (value['row'] === null || isRecord(value['row']))
    );
  }
  if (value['type'] === 'error') {
    return typeof value['code'] === 'string';
  }
  return false;
}

/** A plain-object guard; the client bundle must not import the server-only plugin SDK. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
