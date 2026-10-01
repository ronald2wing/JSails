/**
 * The live service: the composition point of the live layer.
 *
 * {@link createLiveService} drives each subscription's snapshot (registry and
 * publication query), follows the change feed, and multiplexes fan-out:
 * subscriptions that present the same publication, params and resolved
 * identity share one driver, so a change costs one membership probe per key
 * rather than one per subscription. The identity is part of the key, which is
 * what keeps two users of a `user.id`-filtered publication from sharing rows.
 *
 * Membership is decided per row, from the row itself: the query shapes whose
 * rows depend on anything else are refused (`publication-view.ts`), so the
 * only way a row enters or leaves a set is a write to its own columns. A
 * driver probes every key it has queued in batched by-key queries, and a
 * service-wide limiter bounds how many drivers query at once, so one write
 * fanned out to thousands of keys cannot exhaust the connection pool.
 *
 * **The feed names keys, the database has the rows.** A driver reads the
 * present state of every key it is told of, deletions too, so batches that
 * arrive twice, late or out of commit order settle on the same rows. When the
 * feed cannot name the rows (an `invalidate`, a gap, dropped changes), the
 * driver is stale: it runs the whole query again and sends every member a
 * replacing snapshot. Each driver has one loop, so a reload is never run twice
 * at once, and whatever arrives while it runs is handled by the next turn. A
 * reload or probe that fails leaves the driver stale and is tried again with a
 * capped backoff: nothing else would ever repair it.
 *
 * **A sink that throws ends its own subscription, and only that.** The member
 * cannot be told what it missed, so it receives `send_failed` and leaves its
 * driver, which goes on delivering to the others; a failed send is never a
 * failed read, so it is not tried again.
 *
 * **Snapshot ordering without a cursor.** A subscription opens a buffer for
 * its table *before* it runs its query. Every change the feed delivers while
 * the query is in flight lands in that buffer, and is queued for the new
 * member when it joins its driver, ahead of anything the driver delivers
 * later. A change the query already saw is probed again harmlessly; a change
 * it missed cannot be lost, because it committed after the query began and so
 * reached either the buffer or the driver.
 *
 * Background work runs in the context the service was built in, so it
 * inherits nothing of the request or write that triggered it, such as the
 * writing request's tenant, which would scope every probe to that tenant.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  PublicationDefinitionError,
  type LiveChangeFeed,
  type ErasedPublication,
  type JsonScalar,
  type LiveChange,
  type LiveRequestInfo,
  type LiveRow,
  type LiveServerMessage,
  type LiveUser,
  type PublicationAuthContext,
  type PublicationRegistry,
} from 'jsails/live';
import { detach, escalate } from 'jsails/support';

import { canonicalParams, userFingerprint } from './canonical-params.js';
import { LiveFeedErrors, reasonOf } from './live-errors.js';
import { backoffMs, createPause } from './pause.js';
import { openPublicationView, wireId, type PublicationView } from './publication-view.js';

export interface LiveSubscribeRequest {
  readonly publication: string;
  readonly params: unknown;
  /**
   * The identity making this request. It reaches both `authorize`/`query` and
   * the fan-out key. The transport resolves it; absent means an anonymous
   * request.
   */
  readonly user?: LiveUser | null;
  readonly request?: LiveRequestInfo;
}

export interface LiveSubscriptionHandle {
  readonly id: string;
  /**
   * Send this subscription a fresh snapshot. Runs in the driver's own loop, so
   * any number of calls before it runs make one query.
   */
  resnapshot(): void;
  close(): Promise<void>;
}

export interface LiveServiceOptions {
  readonly registry: PublicationRegistry;
  /** The change feed the service follows while it runs. */
  readonly feed: Pick<LiveChangeFeed, 'subscribe'>;
  readonly maxRows?: number;
  /**
   * How many drivers may query at the same time. Defaults to 8: a write fans
   * out to every driver of its table, and without a bound a popular table with
   * thousands of distinct keys would issue thousands of concurrent queries
   * against the pool.
   */
  readonly maxConcurrentProbes?: number;
  /** The first pause before a failed delivery is tried again; it doubles. Defaults to 250 ms. */
  readonly retryMs?: number;
  /** The longest such pause. Defaults to 30 s. */
  readonly maxRetryMs?: number;
  /**
   * Receives delivery failures, with the original as `cause`:
   * `live_feed.delivery_failed` (a query for subscribers failed) and
   * `live_feed.send_failed` (a sink threw). Defaults to a no-op; the `live`
   * plugin always supplies one. A handler that throws is reported as a process
   * warning and otherwise ignored, so it cannot stall delivery.
   */
  readonly onError?: (error: unknown) => void;
}

export interface LiveService {
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(
    request: LiveSubscribeRequest,
    sink: (message: LiveServerMessage) => void,
  ): Promise<LiveSubscriptionHandle>;
  /**
   * Whether `request` would pass its publication's `authorize` now: the
   * publication exists, the params parse, and `authorize` returns exactly
   * `true`. The transport re-checks every open subscription with it, so a
   * grant that was revoked after the subscribe does not keep streaming.
   */
  authorize(request: LiveSubscribeRequest): Promise<boolean>;
  /** Reload every subscription of `collections`, whose changes were lost before they were published. */
  desync(collections: ReadonlySet<string>): void;
}

const NOOP_REQUEST: LiveRequestInfo = Object.freeze({ ip: null, origin: null, headers: {} });

const DEFAULT_MAX_ROWS = 1000;
/** The hard row cap: refuse to start above this. */
const HARD_MAX_ROWS = 10_000;
const DEFAULT_MAX_CONCURRENT_PROBES = 8;
const DEFAULT_RETRY_MS = 250;
const DEFAULT_MAX_RETRY_MS = 30_000;
/** Key values per probe; keeps a statement well under driver parameter limits. */
const PROBE_VALUES = 500;

/** One open subscription. */
interface Subscription {
  readonly id: string;
  readonly view: PublicationView;
  readonly sink: (message: LiveServerMessage) => void;
  readonly abort: () => void;
}

/** Who a probe's result or a reload is for: every member, or the members listed. */
type Audience = 'all' | Set<Subscription>;

/** A key whose row is to be read, and who is to be told. */
interface PendingKey {
  readonly key: readonly JsonScalar[];
  audience: Audience;
}

/**
 * The shared fan-out driver of every subscription presenting one key.
 *
 * Equal keys mean equal publication, parsed params, and identity, so every
 * member would compute the same membership answer; the driver asks once and
 * tells each member under its own subscription id.
 */
interface Driver {
  readonly key: string;
  /** The first member's view; any member's is equivalent. */
  readonly view: PublicationView;
  /** The most rows a snapshot may hold. */
  readonly rowCap: number;
  readonly members: Set<Subscription>;
  /**
   * Ids some member may hold: seeded from each member's snapshot and
   * maintained by delivery. A key that is not part of the set is told of only
   * when its id is here; otherwise a subscriber would learn the id (and write
   * cadence) of every row it may not read.
   */
  known: Set<string>;
  /** Keys to probe, by wire id. */
  pending: Map<string, PendingKey>;
  /** Who needs a reload, if anyone. */
  stale: Audience | undefined;
  running: boolean;
}

/** What the feed delivered for one table while a subscription's query was in flight. */
interface SnapshotBuffer {
  readonly keys: Map<string, readonly JsonScalar[]>;
  /** The feed could not name every row, or named too many to keep. */
  stale: boolean;
  readonly limit: number;
}

/** A counting semaphore: at most `limit` tasks run at once, the rest wait in order. */
function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    while (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

/** Add `value` to a set in `map`, making the set on first use. */
function addTo<V>(map: Map<string, Set<V>>, key: string, value: V): void {
  const set = map.get(key);
  if (set === undefined) map.set(key, new Set([value]));
  else set.add(value);
}

/** Remove `value` from a set in `map`, and the set with its last value. */
function removeFrom<V>(map: Map<string, Set<V>>, key: string, value: V): void {
  const set = map.get(key);
  set?.delete(value);
  if (set?.size === 0) map.delete(key);
}

export function createLiveService(options: LiveServiceOptions): LiveService {
  if (options.maxRows !== undefined && options.maxRows > HARD_MAX_ROWS) {
    throw new TypeError(`maxRows must not exceed the hard cap of ${HARD_MAX_ROWS}`);
  }
  const { registry, feed, onError: errorHandler } = options;
  const limit = createLimiter(
    positiveInteger(
      'maxConcurrentProbes',
      options.maxConcurrentProbes ?? DEFAULT_MAX_CONCURRENT_PROBES,
    ),
  );
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const retryMs = positiveInteger('retryMs', options.retryMs ?? DEFAULT_RETRY_MS);
  const maxRetryMs = positiveInteger('maxRetryMs', options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS);
  const detached = AsyncLocalStorage.snapshot();

  let started = false;
  let idCounter = 0;
  let pause = createPause();
  let unfollow: (() => void) | undefined;
  const subscriptions = new Map<string, Subscription>();
  const drivers = new Map<string, Driver>();
  const driversByTable = new Map<string, Set<Driver>>();
  const buffersByTable = new Map<string, Set<SnapshotBuffer>>();

  function report(error: unknown): void {
    if (errorHandler === undefined) return;
    try {
      errorHandler(error);
    } catch {
      // The handler runs inside the drivers' loops; its failure must not stop
      // them. The warning carries no value from either error.
      process.emitWarning('a live onError handler threw', { code: 'JSAILS_LIVE_ON_ERROR' });
    }
  }

  function nextId(): string {
    idCounter += 1;
    return String(idCounter);
  }

  /** Make `driver` run its whole query again for `audience`. */
  function markStale(driver: Driver, audience: Audience): void {
    if (audience === 'all' || driver.stale === 'all') {
      driver.stale = 'all';
    } else {
      driver.stale = new Set([...(driver.stale ?? []), ...audience]);
    }
    kick(driver);
  }

  /** Make `driver` read one key's row for `audience`. */
  function queueKey(
    driver: Driver,
    id: string,
    key: readonly JsonScalar[],
    audience: Audience,
  ): void {
    // A reload for everyone that has not started yet will read this key's row.
    if (driver.stale === 'all') return;
    const queued = driver.pending.get(id);
    if (queued === undefined) {
      driver.pending.set(id, { key, audience });
    } else if (audience === 'all' || queued.audience === 'all') {
      queued.audience = 'all';
    } else {
      queued.audience = new Set([...queued.audience, ...audience]);
    }
    // Past the row cap, one query over the set reads fewer rows than the probes.
    if (driver.pending.size > driver.rowCap) markStale(driver, 'all');
    else kick(driver);
  }

  /** The driver's members that belong to `audience`. */
  function membersOf(driver: Driver, audience: Audience): readonly Subscription[] {
    return [...driver.members].filter((member) => audience === 'all' || audience.has(member));
  }

  /** Hand `message` to `member`'s sink; `false`, reported, when the sink throws. */
  function send(member: Subscription, message: LiveServerMessage): boolean {
    try {
      member.sink(message);
      return true;
    } catch (error) {
      report(
        new LiveFeedErrors.Error('send_failed', { reason: reasonOf(error) }, { cause: error }),
      );
      return false;
    }
  }

  /** End a subscription the driver cannot serve any more. */
  function endMember(driver: Driver, member: Subscription, code: string): void {
    leaveDriver(driver, member);
    subscriptions.delete(member.id);
    member.abort();
    // The subscription is over whether or not its sink takes this last message.
    send(member, { type: 'error', subscriptionId: member.id, code });
  }

  /** Send `message` to a member of `driver`, ending the member when its sink throws. */
  function deliver(driver: Driver, member: Subscription, message: LiveServerMessage): void {
    if (!send(member, message)) endMember(driver, member, 'send_failed');
  }

  /** Run the whole query and send its rows to whoever is stale. */
  async function reload(driver: Driver): Promise<void> {
    const audience = driver.stale ?? 'all';
    driver.stale = undefined;
    // Everything queued so far committed before this query runs, so a reload
    // for everyone settles it; what is queued from here on is not its concern.
    if (audience === 'all') driver.pending = new Map();
    const { view, rowCap } = driver;
    let projected: LiveRow[];
    try {
      const rows = await view.load(rowCap + 1);
      if (rows.length > rowCap) {
        // For every member: the set is too large whoever asked.
        for (const member of membersOf(driver, 'all')) endMember(driver, member, 'too_many_rows');
        return;
      }
      try {
        projected = rows.map((row) => view.project(row));
      } catch (error) {
        if (!(error instanceof PublicationDefinitionError)) throw error;
        for (const member of membersOf(driver, 'all')) {
          endMember(driver, member, 'invalid_publication_projection');
        }
        return;
      }
      const ids = rows.map((row) => view.idOf(row));
      driver.known = new Set(audience === 'all' ? ids : [...driver.known, ...ids]);
    } catch (error) {
      markStale(driver, audience);
      throw error;
    }
    for (const member of membersOf(driver, audience)) {
      deliver(driver, member, { type: 'snapshot', subscriptionId: member.id, rows: projected });
    }
  }

  /** Read the rows of every queued key and tell the members what became of them. */
  async function probe(driver: Driver): Promise<void> {
    const { view } = driver;
    const queued = driver.pending;
    driver.pending = new Map();
    const rows = new Map<string, LiveRow>();
    try {
      const keys = [...queued.values()].map((pending) => pending.key);
      const batch = Math.max(1, Math.floor(PROBE_VALUES / view.primaryKey.length));
      for (let offset = 0; offset < keys.length; offset += batch) {
        for (const row of await view.probe(keys.slice(offset, offset + batch))) {
          rows.set(view.idOf(row), view.project(row));
        }
      }
    } catch (error) {
      markStale(driver, 'all');
      throw error;
    }
    for (const [id, { audience }] of queued) {
      const row = rows.get(id) ?? null;
      let told = audience;
      if (row !== null) {
        driver.known.add(id);
      } else {
        // Not part of any member's set: nothing to retract, nothing to leak.
        if (!driver.known.delete(id)) continue;
        // The id is forgotten here, so every member that may hold it is told.
        told = 'all';
      }
      for (const member of membersOf(driver, told)) {
        deliver(driver, member, {
          type: 'change',
          subscriptionId: member.id,
          collection: member.view.collection,
          id,
          row,
        });
      }
    }
  }

  /** Work off what a driver has queued, one step at a time, until nothing is. */
  async function runDriver(driver: Driver): Promise<void> {
    const waits = pause;
    let failures = 0;
    // A feed batch is handed over key by key; one step takes all of it.
    await Promise.resolve();
    while (
      !waits.ended &&
      driver.members.size > 0 &&
      (driver.stale !== undefined || driver.pending.size > 0)
    ) {
      try {
        await limit(async () => {
          // Its members may have left while it waited for its turn.
          if (waits.ended || driver.members.size === 0) return;
          await (driver.stale === undefined ? probe(driver) : reload(driver));
        });
        failures = 0;
      } catch (error) {
        failures += 1;
        report(
          new LiveFeedErrors.Error(
            'delivery_failed',
            { reason: reasonOf(error) },
            { cause: error },
          ),
        );
        await waits.wait(backoffMs(failures, retryMs, maxRetryMs));
      }
    }
    driver.running = false;
  }

  function kick(driver: Driver): void {
    if (driver.running) return;
    driver.running = true;
    detached(() => detach(runDriver(driver), escalate));
  }

  /** Hand a feed batch to the buffers and drivers of its tables. */
  function route(batch: readonly LiveChange[]): void {
    for (const { collection, key } of batch) {
      const buffers = buffersByTable.get(collection);
      const matched = driversByTable.get(collection);
      if (buffers === undefined && matched === undefined) continue;
      if (key === undefined) {
        invalidateTable(collection);
        continue;
      }
      const id = wireId(key);
      for (const buffer of buffers ?? []) {
        if (buffer.keys.size < buffer.limit) buffer.keys.set(id, key);
        else buffer.stale ||= !buffer.keys.has(id);
      }
      for (const driver of matched ?? []) queueKey(driver, id, key, 'all');
    }
  }

  function invalidateTable(table: string): void {
    for (const buffer of buffersByTable.get(table) ?? []) buffer.stale = true;
    for (const driver of driversByTable.get(table) ?? []) markStale(driver, 'all');
  }

  function invalidateEverything(): void {
    for (const table of new Set([...buffersByTable.keys(), ...driversByTable.keys()])) {
      invalidateTable(table);
    }
  }

  /** Leave `driver`, which ends with its last member. */
  function leaveDriver(driver: Driver, subscription: Subscription): void {
    driver.members.delete(subscription);
    if (driver.members.size > 0 || drivers.get(driver.key) !== driver) return;
    drivers.delete(driver.key);
    removeFrom(driversByTable, driver.view.table, driver);
  }

  /**
   * Join the driver for `key`, creating it on first use, and queue what the
   * feed delivered while the new member's query ran.
   */
  function joinDriver(
    key: string,
    subscription: Subscription,
    rowCap: number,
    held: readonly string[],
    buffer: SnapshotBuffer,
  ): Driver {
    let driver = drivers.get(key);
    if (driver === undefined) {
      driver = {
        key,
        view: subscription.view,
        rowCap,
        members: new Set(),
        known: new Set(),
        pending: new Map(),
        stale: undefined,
        running: false,
      };
      drivers.set(key, driver);
      addTo(driversByTable, driver.view.table, driver);
    }
    driver.members.add(subscription);
    for (const id of held) driver.known.add(id);
    const audience = new Set([subscription]);
    for (const [id, missed] of buffer.keys) queueKey(driver, id, missed, audience);
    if (buffer.stale) markStale(driver, audience);
    return driver;
  }

  /** Run a publication's `authorize` for a request; only an exact `true` admits it. */
  async function authorizeRequest(
    definition: ErasedPublication,
    params: unknown,
    request: LiveSubscribeRequest,
  ): Promise<boolean> {
    const context: PublicationAuthContext<unknown> = {
      params,
      user: request.user ?? null,
      request: request.request ?? NOOP_REQUEST,
    };
    try {
      return (await definition.authorize(context)) === true;
    } catch {
      return false;
    }
  }

  return {
    async start(): Promise<void> {
      if (started) return;
      started = true;
      pause = createPause();
      unfollow = feed.subscribe(route, invalidateEverything);
    },

    async stop(): Promise<void> {
      started = false;
      unfollow?.();
      unfollow = undefined;
      pause.end();
      for (const subscription of subscriptions.values()) {
        subscription.abort();
      }
      subscriptions.clear();
      for (const driver of drivers.values()) {
        driver.members.clear();
      }
      drivers.clear();
      driversByTable.clear();
      buffersByTable.clear();
    },

    async subscribe(request, sink): Promise<LiveSubscriptionHandle> {
      const id = nextId();

      const fail = (code: string): LiveSubscriptionHandle => {
        sink({ type: 'error', subscriptionId: id, code });
        return { id, resnapshot: () => {}, close: async () => {} };
      };

      const definition = registry.get(request.publication);
      if (definition === undefined) {
        return fail('unknown_publication');
      }

      let params: unknown;
      try {
        params = definition.params.parse(request.params);
      } catch {
        return fail('invalid_params');
      }

      const user = request.user ?? null;
      if (!(await authorizeRequest(definition, params, request))) {
        return fail('unauthorized');
      }

      const controller = new AbortController();
      const view = openPublicationView(
        definition,
        definition.query({
          params,
          user,
          request: request.request ?? NOOP_REQUEST,
          signal: controller.signal,
        }),
      );
      if (typeof view === 'string') {
        return fail(view);
      }
      const subscription: Subscription = { id, view, sink, abort: () => controller.abort() };

      // The fan-out key: equal keys share one driver (and one membership set).
      // Params the canonical form cannot represent are an invalid request, not
      // an internal error, and are refused before any query runs. The identity
      // segment covers every claim, not only the id: a query may depend on a
      // role or another claim, and two sessions of one user that disagree on
      // it must not share a membership answer.
      let key: string;
      try {
        key = `${definition.name}:${canonicalParams(params)}`;
      } catch {
        return fail('invalid_params');
      }
      const identity = userFingerprint(user);
      if (identity === undefined) {
        return fail('unauthorized');
      }
      key = `${key}:${identity}`;
      const rowCap = definition.maxRows ?? maxRows;

      // Opened before the query, so every change it misses reaches the buffer
      // or, after the join, the driver.
      const buffer: SnapshotBuffer = { keys: new Map(), stale: false, limit: rowCap };
      addTo(buffersByTable, view.table, buffer);
      let driver: Driver;
      try {
        // One row past the cap proves the set is too large without reading the rest.
        const rows = await view.load(rowCap + 1);
        if (rows.length > rowCap) {
          return fail('too_many_rows');
        }
        let projected: LiveRow[];
        try {
          projected = rows.map((row) => view.project(row));
        } catch (error) {
          if (error instanceof PublicationDefinitionError) {
            return fail('invalid_publication_projection');
          }
          throw error;
        }
        // From here to the join everything is synchronous, so no change can
        // arrive between the last buffered one and the driver taking over.
        if (!send(subscription, { type: 'snapshot', subscriptionId: id, rows: projected })) {
          return fail('send_failed');
        }
        const held = rows.map((row) => view.idOf(row));
        driver = joinDriver(key, subscription, rowCap, held, buffer);
      } finally {
        removeFrom(buffersByTable, view.table, buffer);
      }
      subscriptions.set(id, subscription);

      return {
        id,
        resnapshot(): void {
          if (driver.members.has(subscription)) markStale(driver, new Set([subscription]));
        },
        async close(): Promise<void> {
          if (!subscriptions.delete(id)) {
            return;
          }
          leaveDriver(driver, subscription);
          subscription.abort();
        },
      };
    },

    async authorize(request: LiveSubscribeRequest): Promise<boolean> {
      const definition = registry.get(request.publication);
      if (definition === undefined) {
        return false;
      }
      let params: unknown;
      try {
        params = definition.params.parse(request.params);
      } catch {
        return false;
      }
      return authorizeRequest(definition, params, request);
    },

    desync(collections: ReadonlySet<string>): void {
      for (const collection of collections) invalidateTable(collection);
    },
  };
}
