/**
 * The `live` plugin (`@jsails/live`): the Socket.IO transport for the live
 * reactivity layer, mounted onto the application's HTTP server via the
 * `onServe` hook (docs/design/live.md §13.1, §13.2).
 *
 * `livePlugin(options)` builds a {@link JsailsPlugin} named `live` whose
 * `setup` publishes the caller-supplied publication registry under
 * `publicationRegistryToken`, and whose `onServe` hook, when the application
 * serves:
 * - opens the change log (the in-memory ring, or the shared Valkey stream);
 * - builds and starts the transport-agnostic {@link LiveService};
 * - wires the capture subscriber of the application's legacy entities, the only
 *   ones a publication reads today, to the service's `ingest`; and
 * - attaches the Socket.IO transport to the same `node:http.Server` the
 *   application already owns — the plugin never opens a listener of its own and
 *   never constructs a second data source — and returns it to the server as a
 *   drain participant (`live`), so the server's drain disconnects every
 *   subscriber (`LiveSocketHandle.drain`, which never waits on the HTTP
 *   server, so a slow HTTP request is not blamed on live).
 *
 * **Two deployment shapes, one contract.** Without a Valkey URL the change log
 * is the in-memory ring and the service delivers its own appends directly:
 * correct for a single instance. With a Valkey URL the log is a shared stream,
 * every local append publishes a notification on the bus, and delivery goes
 * through the stream tailer instead (`deliverLocally: false`), because routing
 * locally *and* tailing gives two delivery paths with independent timing — a
 * local append could be routed before an earlier remote append was read, and
 * the client would see sequence 7 before 6.
 *
 * Construction is lazy: nothing connects at import, plugin construction, or
 * `setup`; the log opens and the transport attaches only when the application
 * actually serves. The registry is a passed-in object, never plugin-owned, so
 * applications register publications before or after plugin construction.
 *
 * Security posture (the origin allowlist, the per-connection identity, the
 * subscription cap, the subscribe rate limit, and the params/change byte caps)
 * lives in the Socket.IO transport (`./socket-transport.ts`) and mirrors the
 * broadcast adapter's posture rather than inventing a new one
 * (docs/design/live.md §7). Without a `resolveUser`, a connection's user is
 * the actor the app's authenticator (`authenticatorToken`) authenticates from
 * the handshake's credentials, exactly as for an HTTP request; a rejected
 * credential or a failing authenticator refuses the connection, and at a
 * revalidation disconnects it. A failing authenticator is also reported
 * through `onError`, as a {@link LiveTransportErrors} `authentication_fault`:
 * an outage of the session store must not look like sign-outs. A custom
 * `resolveUser` additionally receives the application's service registry; what
 * it throws refuses the connection and is its own to report.
 *
 * Delivery failures (a membership probe that throws) are reported through
 * `onError`, sanitized to a value-free {@link LiveDeliveryError}, and default
 * to `process.emitWarning` — a subscriber going stale is never silent.
 */

import { errnoCode } from 'jsails/errors';
import { definePlugin, type JsailsPlugin, type ServiceRegistry } from 'jsails/extensions';
import {
  reportBackendError,
  useValkeyConnections,
  type ValkeyConnections,
} from 'jsails/plugin-sdk';
import { legacyEntitiesToken } from 'jsails/database';
import {
  publicationRegistryToken,
  type ChangeLog,
  type LiveUser,
  type PublicationRegistry,
} from 'jsails/live';
import { createInMemoryChangeLog } from './in-memory-change-log.js';
import { LiveTransportErrors } from './live-errors.js';
import {
  createLiveService,
  LiveDeliveryError,
  type HeadReadingChangeLog,
  type LiveService,
} from './live-service.js';
import {
  attachLiveSocket,
  type LiveHandshake,
  type LiveSocketHandle,
  type LiveSocketOptions,
  type LiveUserResolver,
} from './socket-transport.js';
import {
  createStreamTailer,
  createValkeyChangeBus,
  type StreamTailer,
  type ValkeyChangeBus,
} from './valkey-change-bus.js';
import { createValkeyChangeLog, type ValkeyLiveClient } from './valkey-change-log.js';
import { detach, escalate } from 'jsails/support';
import {
  AccessErrors,
  authenticateRequest,
  authenticatorToken,
  type Authenticator,
} from 'jsails/security';

/**
 * Options accepted by {@link livePlugin}: the publication registry plus the
 * transport options forwarded to {@link attachLiveSocket}.
 */
export interface LivePluginOptions extends Omit<LiveSocketOptions, 'resolveUser'> {
  /** The publication registry the service resolves subscription names from. */
  readonly registry: PublicationRegistry;
  /**
   * Resolve a connection's user from its handshake, in place of the app's
   * authenticator. The second argument is the application's service registry.
   * Without it, the user is the signed-in user the app's authenticator
   * authenticates from the handshake (anonymous without an authenticator or a
   * credential).
   */
  readonly resolveUser?: (
    handshake: LiveHandshake,
    services: ServiceRegistry,
  ) => LiveUser | null | undefined | Promise<LiveUser | null | undefined>;
  /** Default snapshot row cap per publication. Defaults to 1000; at most 10 000. */
  readonly maxRows?: number;
  /** Capture-flush coalescing window in milliseconds. Defaults to 16. */
  readonly flushIntervalMs?: number;
  /** Drivers allowed to probe membership at once. Defaults to 8. */
  readonly maxConcurrentProbes?: number;
  /**
   * Key prefix for the stream, counter, and notification channel. Defaults to
   * `<app key prefix>:live`. Multi-instance delivery runs over the app's Valkey
   * connections (`valkeyToken`, or `VALKEY_URL`); without them the plugin runs
   * single-instance with an in-memory log.
   */
  readonly prefix?: string;
  /** Approximate stream length retained by `XADD MAXLEN ~`. Defaults to 1000. */
  readonly maxChanges?: number;
  /**
   * Receives delivery failures, failures of the app's authenticator, and
   * backend errors from the Valkey bus and tailer, each sanitized to a
   * value-free error. Defaults to
   * `process.emitWarning`; a throwing handler never crashes the process. A
   * dropped connection is the Valkey provider's to report
   * (`valkeyPlugin({ onError })`).
   */
  readonly onError?: (error: Error) => void;
}

/** Build the `live` plugin. */
export function livePlugin(options: LivePluginOptions): JsailsPlugin {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('livePlugin requires an options object');
  }
  const registry = options.registry;
  if (registry === null || typeof registry !== 'object') {
    throw new TypeError('livePlugin requires a registry');
  }

  return definePlugin({
    name: 'live',
    describe: () => ({ needsLive: true }),
    setup({ services, onServe, rootDir, mode }) {
      // The registry is caller-supplied, so the live plugin is its consumer, not
      // its owner. Publishing it under a token lets publication-registering
      // plugins (the blog's `blog.posts`) add to the same registry the service
      // resolves names from, without the app having to thread it through.
      services.provide(publicationRegistryToken, registry);

      const valkey = useValkeyConnections({ services, rootDir, mode });

      let running: RunningLive | undefined;

      onServe(async (server, context) => {
        // The entities publications read are app-owned (`database({ legacyEntities })`
        // provides the set); the live plugin reads their data source, never
        // constructs it. An attached set is initialized, so publications can
        // query through the entities' statics, and nothing connects here.
        const dataSource = context.services.get(legacyEntitiesToken).getDataSource();

        // Connect before attaching the transport so a misconfigured Valkey
        // fails the serve rather than silently degrading to single-instance.
        const backend: Backend =
          valkey === undefined
            ? { shared: false, changeLog: createInMemoryChangeLog() }
            : await openSharedBackend(valkey.connections, options);

        const service = createLiveService({
          registry,
          changeLog: backend.changeLog,
          deliverLocally: !backend.shared,
          maxRows: options.maxRows,
          flushIntervalMs: options.flushIntervalMs,
          maxConcurrentProbes: options.maxConcurrentProbes,
          onError: (error) => {
            reportBackendError(error, options.onError, 'live delivery', deliveryError);
          },
        });

        let tailer: StreamTailer | undefined;
        if (backend.shared) {
          const reader = createStreamTailer({
            client: backend.client,
            streamKey: backend.streamKey,
            startAfter: backend.changeLog.head,
            onChanges: (changes) => service.applyRemote(changes),
            onError: options.onError,
          });
          backend.bus.onNotify(() => {
            detach(reader.pump(), escalate);
          });
          tailer = reader;
        }

        await service.start();
        dataSource.liveCapture.setListener(service.ingest);
        const resolveUser = options.resolveUser;
        const authenticator = context.services.tryGet(authenticatorToken);
        const handle = attachLiveSocket(server, service, {
          ...options,
          resolveUser:
            resolveUser !== undefined
              ? (handshake) => resolveUser(handshake, context.services)
              : authenticator === undefined
                ? undefined
                : authenticatedUser(authenticator, (error) =>
                    reportBackendError(error, options.onError, 'live authentication', () =>
                      authenticationFault(error),
                    ),
                  ),
        });
        running = {
          handle,
          service,
          tailer,
          bus: backend.shared ? backend.bus : undefined,
          changeLog: backend.changeLog,
        };
        // The participant ends with its own subscribers, never with the HTTP
        // server, whose connections the server's drain waits on itself; the
        // cleanup still closes the transport.
        return { name: 'live', drain: () => handle.drain() };
      });

      return async () => {
        try {
          await stopRunning(running);
        } finally {
          running = undefined;
          await valkey?.release();
        }
      };
    },
  });
}

/**
 * Stop what `onServe` opened. Order matters: stop accepting subscribers, then
 * stop reading the stream, then release the shared connections, then stop the
 * service.
 */
async function stopRunning(live: RunningLive | undefined): Promise<void> {
  if (live === undefined) {
    return;
  }
  await live.handle.close();
  live.tailer?.close();
  await live.bus?.close();
  await live.changeLog.close();
  await live.service.stop();
}

/** Everything `onServe` opened, so the cleanup can release it in order. */
interface RunningLive {
  readonly handle: LiveSocketHandle;
  readonly service: LiveService;
  readonly tailer: StreamTailer | undefined;
  readonly bus: ValkeyChangeBus | undefined;
  readonly changeLog: ChangeLog;
}

/** Pins the sanitized delivery error; the helper already suffixes any errno code. */
function deliveryError(message: string): Error {
  return new LiveDeliveryError('io_failed', message);
}

/** The single-instance backend: the per-process ring, delivered locally. */
interface LocalBackend {
  readonly shared: false;
  readonly changeLog: ChangeLog;
}

/** The shared-Valkey backend: the stream log, its connection, and the bus. */
interface SharedBackend {
  readonly shared: true;
  readonly changeLog: HeadReadingChangeLog;
  readonly client: ValkeyLiveClient;
  readonly streamKey: string;
  readonly bus: ValkeyChangeBus;
}

type Backend = LocalBackend | SharedBackend;

/**
 * Open the shared change log and the notification bus, and make every local
 * append announce itself on the bus. The announcement is fire-and-forget: the
 * bus reports its own failures, and the tailer's periodic poll is the
 * correctness backstop.
 */
async function openSharedBackend(
  connections: ValkeyConnections,
  options: LivePluginOptions,
): Promise<SharedBackend> {
  const log = await createValkeyChangeLog({
    connections,
    prefix: options.prefix,
    maxChanges: options.maxChanges,
  });
  let bus: ValkeyChangeBus;
  try {
    bus = await createValkeyChangeBus({
      connections,
      prefix: options.prefix,
      onError: options.onError,
    });
  } catch (error) {
    await log.close();
    throw error;
  }
  const changeLog: HeadReadingChangeLog = {
    async append(change) {
      const sequence = await log.append(change);
      detach(bus.publish(), escalate);
      return sequence;
    },
    since: (sequence) => log.since(sequence),
    readHead: () => log.readHead(),
    get head() {
      return log.head;
    },
    close: () => log.close(),
  };
  return { shared: true, changeLog, client: log.client, streamKey: log.streamKey, bus };
}

/** The credentials a handshake may carry: the session cookie or a header token. */
const HANDSHAKE_CREDENTIALS = ['cookie', 'token'] as const;

/** An error code fit for a context slot: an errno or a registry code, never free text. */
const ERROR_CODE = /^[A-Za-z0-9_][A-Za-z0-9_.]{0,63}$/;

/** The value-free report of `error`, an authenticator's failure. */
function authenticationFault(error: unknown): Error {
  const code = errnoCode(error);
  const reason = code !== undefined && ERROR_CODE.test(code) ? code : 'unknown';
  return new LiveTransportErrors.Error('authentication_fault', { reason });
}

/**
 * The user `authenticator` authenticates from a handshake: a signed-in user's
 * id and roles (a role change then disconnects the socket at revalidation,
 * since the claims differ), `null` for anonymous. A rejected credential or an
 * authenticator fault throws, which refuses the connection: a presented
 * credential is never quietly anonymous. A fault is reported first, since the
 * transport's refusal says nothing about why.
 */
function authenticatedUser(
  authenticator: Authenticator,
  reportFault: (error: unknown) => void,
): LiveUserResolver {
  return async ({ request }) => {
    const outcome = await authenticateRequest(authenticator, request, HANDSHAKE_CREDENTIALS);
    if (outcome.kind === 'fault') {
      reportFault(outcome.error);
      throw new AccessErrors.Error('fault');
    }
    if (outcome.kind === 'rejected') throw new AccessErrors.Error('credential_rejected');
    const actor = outcome.actor;
    return actor.kind === 'user' ? { id: actor.id, roles: actor.roles } : null;
  };
}
