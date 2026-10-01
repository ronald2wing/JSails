/**
 * The `live` plugin (`@jsails/live`): the Socket.IO transport for the live
 * reactivity layer, mounted onto the application's HTTP server via the
 * `onServe` hook, and the change feed behind it.
 *
 * `livePlugin(options)` builds a {@link JsailsPlugin} named `live` whose
 * `setup` publishes the caller-supplied publication registry under
 * `publicationRegistryToken`. Two parts run from there:
 *
 * - **The pipeline** takes this process's committed changes to the change
 *   feed: the capture of both data stacks (`databaseToken` and
 *   `legacyEntitiesToken`, whichever the app provides), scoped to the models
 *   of registered publications, and the appender in front of the feed. With
 *   Valkey connections the feed is shared, so a `live.feed` unit opens the
 *   pipeline in every `web` and `worker` process and a worker's writes reach
 *   the web processes' subscribers. It starts `first`, before every unit that
 *   could write (a job worker), whatever order the plugins are listed in.
 *   Without Valkey, the feed is this process's own and opens with the server:
 *   nobody else could hear it, and a subscriber's snapshot reads what was
 *   written before.
 * - **The server**, opened by `onServe`: the {@link LiveService} that follows
 *   the feed and the Socket.IO transport, attached to the same
 *   `node:http.Server` the application already owns. The plugin never opens a
 *   listener of its own and never constructs a data source. The transport is
 *   returned to the server as a drain participant (`live`), so the server's
 *   drain disconnects every subscriber (`LiveSocketHandle.drain`, which never
 *   waits on the HTTP server, so a slow HTTP request is not blamed on live).
 *
 * There is one path to a subscriber, through the feed, also for the changes
 * of the process that serves it.
 *
 * Construction is lazy: nothing connects at import, plugin construction, or
 * `setup`. The registry is a passed-in object, never plugin-owned, so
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
 * Failures of capture, publishing and delivery are reported through `onError`
 * as value-free {@link LiveFeedErrors} and default to `process.emitWarning`: a
 * subscriber going stale is never silent.
 */

import { databaseToken } from '@jsails/database';
import { legacyEntitiesToken } from 'jsails/database';
import { definePlugin, type JsailsPlugin, type ServiceRegistry } from 'jsails/extensions';
import {
  publicationRegistryToken,
  type LiveChangeFeed,
  type LiveUser,
  type PublicationRegistry,
} from 'jsails/live';
import {
  reportBackendError,
  useValkeyConnections,
  type ValkeyConnections,
} from 'jsails/plugin-sdk';
import {
  AccessErrors,
  authenticateRequest,
  authenticatorToken,
  type Authenticator,
} from 'jsails/security';
import { detach, escalate } from 'jsails/support';

import { createChangeAppender } from './appender.js';
import { captureChanges } from './change-source.js';
import { LiveFeedErrors, LiveTransportErrors, reasonOf } from './live-errors.js';
import { createLiveService, type LiveService } from './live-service.js';
import { createMemoryChangeFeed } from './memory-change-feed.js';
import {
  attachLiveSocket,
  type LiveHandshake,
  type LiveSocketHandle,
  type LiveSocketOptions,
  type LiveUserResolver,
} from './socket-transport.js';
import { createValkeyChangeFeed } from './valkey-change-feed.js';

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
  /** Subscription drivers allowed to query at once. Defaults to 8. */
  readonly maxConcurrentProbes?: number;
  /**
   * Key prefix of the stream. Defaults to `<app key prefix>:live`.
   * Multi-instance delivery runs over the app's Valkey connections
   * (`valkeyToken`, or `VALKEY_URL`); without them the plugin runs
   * single-instance with a feed of its own.
   */
  readonly prefix?: string;
  /** Batches of changes the stream keeps, approximately. Defaults to 1000; at least 100. */
  readonly maxBatches?: number;
  /**
   * Receives failures of capture, publishing and delivery (`live_feed.*`) and
   * of the app's authenticator (`live_transport.*`), each value-free. Defaults
   * to `process.emitWarning`; a throwing handler never crashes the process. A
   * dropped connection is the Valkey provider's to report
   * (`valkeyPlugin({ onError })`).
   */
  readonly onError?: (error: Error) => void;
}

/** What takes this process's committed changes to the feed. */
interface Pipeline {
  readonly feed: LiveChangeFeed;
  /** Where lost changes are announced, once a service runs. */
  service: LiveService | undefined;
  close(): Promise<void>;
}

/** Everything `onServe` opened, so the cleanup can release it in order. */
interface RunningLive {
  readonly handle: LiveSocketHandle;
  readonly service: LiveService;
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
  const report = (error: Error): void => {
    reportBackendError(error, options.onError, 'live', () => error);
  };

  return definePlugin({
    name: 'live',
    describe: () => ({ needsLive: true }),
    setup({ services, onServe, lifecycle, rootDir, mode }) {
      // The registry is caller-supplied, so the live plugin is its consumer, not
      // its owner. Publishing it under a token lets publication-registering
      // plugins (the blog's `blog.posts`) add to the same registry the service
      // resolves names from, without the app having to thread it through.
      services.provide(publicationRegistryToken, registry);

      const valkey = useValkeyConnections({ services, rootDir, mode });

      let running: RunningLive | undefined;
      let pipeline: Promise<Pipeline> | undefined;
      const openPipeline = (): Promise<Pipeline> => {
        pipeline ??= startPipeline(services, valkey?.connections, options, report).catch(
          (error: unknown) => {
            // The next opener tries again.
            pipeline = undefined;
            throw error;
          },
        );
        return pipeline;
      };
      const stop = async (): Promise<void> => {
        const server = running;
        const feeding = pipeline;
        running = undefined;
        pipeline = undefined;
        // Stop accepting subscribers, then stop following the feed, then give
        // this process's last changes to the instances still running.
        await server?.handle.close();
        await server?.service.stop();
        if (feeding === undefined) return;
        let opened: Pipeline;
        try {
          opened = await feeding;
        } catch {
          // It never opened, and whoever opened it has the error.
          return;
        }
        await opened.close();
      };

      if (valkey !== undefined) {
        lifecycle.register(
          ['web', 'worker'],
          {
            name: 'live.feed',
            async start() {
              await openPipeline();
            },
            // The server and the cleanup close what is open, in their order: the
            // requests and jobs that still run until then may write.
            drain: () => undefined,
            abort: () => undefined,
          },
          // Capture listens before any other unit's work can write: a write
          // committed before then would reach no subscriber anywhere.
          { first: true },
        );
      }

      onServe(async (server, context) => {
        // Connect before attaching the transport so a misconfigured Valkey
        // fails the serve rather than silently degrading to single-instance.
        const opened = await openPipeline();
        const service = createLiveService({
          registry,
          feed: opened.feed,
          maxRows: options.maxRows,
          maxConcurrentProbes: options.maxConcurrentProbes,
          onError: (error) => report(serviceFailure(error)),
        });
        await service.start();
        opened.service = service;
        const resolveUser = options.resolveUser;
        const authenticator = context.services.tryGet(authenticatorToken);
        const handle = attachLiveSocket(server, service, {
          ...options,
          resolveUser:
            resolveUser !== undefined
              ? (handshake) => resolveUser(handshake, context.services)
              : authenticator === undefined
                ? undefined
                : authenticatedUser(authenticator, (error) => {
                    report(
                      new LiveTransportErrors.Error('authentication_fault', {
                        reason: reasonOf(error),
                      }),
                    );
                  }),
        });
        running = { handle, service };
        // The participant ends with its own subscribers, never with the HTTP
        // server, whose connections the server's drain waits on itself; the
        // cleanup still closes the transport.
        return { name: 'live', drain: () => handle.drain() };
      });

      return async () => {
        try {
          await stop();
        } finally {
          await valkey?.release();
        }
      };
    },
  });
}

/** Open the feed and start capturing this process's changes into it. */
async function startPipeline(
  services: ServiceRegistry,
  connections: ValkeyConnections | undefined,
  options: LivePluginOptions,
  report: (error: Error) => void,
): Promise<Pipeline> {
  // App-owned data sources: the plugin reads them and constructs none, and
  // neither connects here.
  const database = await services.tryGet(databaseToken)?.get();
  const entities = services.tryGet(legacyEntitiesToken)?.getDataSource();
  const feed =
    connections === undefined
      ? createMemoryChangeFeed()
      : await createValkeyChangeFeed({
          connections,
          prefix: options.prefix,
          maxBatches: options.maxBatches,
          onError: report,
        });
  const appender = createChangeAppender({
    feed,
    onDesync: (collections) => pipeline.service?.desync(collections),
    onError: report,
  });
  const stopCapture = captureChanges({
    registry: options.registry,
    database,
    entities,
    onChanges: (changes) => {
      // The appender never rejects, and the write must not wait for it.
      detach(appender.ingest(changes), escalate);
    },
    onError: (error) => {
      report(new LiveFeedErrors.Error('capture_failed', { reason: reasonOf(error) }));
    },
  });
  const pipeline: Pipeline = {
    feed,
    service: undefined,
    async close() {
      stopCapture();
      await appender.close();
      await feed.close();
    },
  };
  return pipeline;
}

/**
 * A failure the service reports, as it leaves the process: its code and its
 * cause's error code, without the cause.
 */
function serviceFailure(error: unknown): Error {
  const reason = reasonOf(error instanceof Error ? error.cause : error);
  return LiveFeedErrors.is(error, 'send_failed')
    ? new LiveFeedErrors.Error('send_failed', { reason })
    : new LiveFeedErrors.Error('delivery_failed', { reason });
}

/** The credentials a handshake may carry: the session cookie or a header token. */
const HANDSHAKE_CREDENTIALS = ['cookie', 'token'] as const;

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
