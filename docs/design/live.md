# Live Reactivity Layer — Design

The maintained design record for the live layer: what it guarantees, why it is
shaped the way it is, and which alternatives were rejected. The user-facing
guide is `website/content/docs/live.md`.

Source comments cite this document as `docs/design/live.md §N`. Section numbers
are stable identifiers: renumber only together with every citation.

Where the code lives:

- `jsails/live` (`core/src/live/`) — the contract: the change record and feed,
  the server message protocol, post-commit change capture of TypeORM entities,
  the publication contract and shape guard, and the publication registry. Core
  needs it because `JsailsDataSource` installs the capture and plugins (the
  blog) register publications. App models are captured by the data layer itself
  (`ds.changes`, `@jsails/database`).
- `@jsails/live` (`packages/live/src/`) — the engine and transport: the change
  source, the appender, the in-process and Valkey change feeds, the live service
  with its publication views, the Socket.IO adapter, the plugin, and the browser
  client (`@jsails/live/client`).

## 1. Summary

A server-authoritative, publication-scoped reactivity layer. A publication is a
named, Zod-validated, authorization-gated query. The server records which rows
of which table a committed write changed, and nothing of their contents; each
subscriber group reads the rows concerned through its own publication and
receives **complete projected rows** over a transport (Socket.IO). Clients keep
a normalized `Map<id, row>` per collection and re-render from signals. There is
no client query engine, no Minimongo, no optimistic UI, and no field-level
delta.

Three decisions carry the rest:

- **The change feed is key-only.** A record is `{ collection, op, key }`. It
  costs a write no statement, holds nothing that a publication might not be
  allowed to show, and is right whenever it arrives, since the row is read when
  it is delivered.
- **A lost change is a reload, never a gap in the data.** Every place that can
  lose something (an unkeyable write, a full queue, a feed outage, a trimmed
  stream, a reconnect) says so, and the subscribers concerned read their set
  again. There is therefore no cursor, no sequence and no replay.
- **A publication's membership must be a pure function of its own row.** No
  `limit`, no `offset`, no relation predicates, no clock-derived predicates
  (§15). Without it a row can enter or leave a result set without being written,
  which no feed of writes can report.

## 2. Goals / Non-goals

### Goals

1. `definePublication({ name, collection, params, authorize, query })` yields a
   live subscription with no client-side query language.
2. Writes are server-authoritative. The client never sends mutations through the
   live channel.
3. Changes are captured **after commit**, never before. A rolled-back write
   produces no change.
4. Payloads are complete projected rows. Applying the same change twice is a
   no-op.
5. A (re)connecting client receives a snapshot that replaces what it holds.
6. Multi-instance fan-out through one shared Valkey stream. Whatever an instance
   may have missed reloads its subscribers; nothing waits for a timer.
7. Authorization is default-deny, re-evaluated on every connect and reconnect,
   and **never shared across users**.

### Non-goals

- Optimistic UI / client overlays.
- Client query engine, matcher, sorter, Minimongo.
- Field-level deltas (§14).
- Oplog/binlog/logical-replication tailing.
- Exactly-once delivery. Changes are idempotent; duplicates are harmless.
- Offline persistence, presence, live aggregates.
- Conflict-free concurrent reordering (fractional indexing). Ordering uses a
  server-assigned position column.
- `limit`/`offset` publications, relation-filtered publications (`whereHas`/
  `has`), and clock-derived predicates. Rejected at runtime; see §15.

## 3. Architecture

```text
core/src/live/ (jsails/live)
  change-record.ts         LiveChange, invalidation, keyScalars, isLiveChange
  change-feed.ts           LiveChangeFeed
  change-capture.ts        post-commit capture of TypeORM entities
  server-message.ts        LiveServerMessage (snapshot | change | error)
  publication.ts           definePublication, contexts, assertPublicationShape
  publication-registry.ts  createPublicationRegistry, publicationRegistryToken

packages/live/src/ (@jsails/live)
  change-source.ts         captureChanges: both data stacks -> LiveChange
  appender.ts              createChangeAppender: the queue in front of the feed
  memory-change-feed.ts    createMemoryChangeFeed (one instance)
  valkey-change-feed.ts    createValkeyChangeFeed (a deployment)
  publication-view.ts      a publication's query as either stack reads it
  model-view.ts            … a ModelQuery of @jsails/database
  entity-view.ts           … a ModelQuery of jsails/database (TypeORM)
  live-service.ts          createLiveService (snapshots, fan-out drivers)
  canonical-params.ts      fan-out key components
  socket-transport.ts      attachLiveSocket (origin, limits, framing)
  plugin.ts                livePlugin
  client/client-store.ts   createLiveClientStore (normalized Map)
  client/use-live.ts       useLive(publication, params) hook
```

Data flow:

```text
a write commits
  -> ds.changes (models) or the TypeORM subscriber (entities): key-only records
     of the published models, coalesced per commit
  -> appender: coalesce what waits, publish one batch at a time
  -> LiveChangeFeed: this process, or a Valkey stream every instance tails
  -> LiveService.route: to the snapshot buffers and fan-out drivers of the table
  -> driver: one probe by primary key for all keys that wait, or one reload
  -> { type: 'change', collection, id, row | null } or { type: 'snapshot', rows }
  -> client store apply -> signals -> Preact re-render
```

Snapshot flow:

```text
subscribe(publication, params)
  -> Zod parse params
  -> authorize(ctx) must return exactly true
  -> query(ctx) -> openPublicationView (model, shape, tenant, fields)
  -> open a snapshot buffer for the table
  -> load maxRows + 1 rows -> project -> emit the snapshot
  -> in the same turn: join the fan-out driver of publication + params +
     identity, queue what the buffer holds for this subscriber, close the buffer
```

## 4. Contracts

Frozen descriptors, no `any`, value-free errors.

### 4.1 Change record (`change-record.ts`)

`LiveChange` is `{ collection, op, key? }`: the table, `upsert`, `delete` or
`invalidate`, and the primary key's values in column order as JSON scalars.
`key` is present exactly for `upsert` and `delete`. `invalidate` says that any
row of the table may have changed, and stands in for every write whose keys are
not known. `keyScalars` is the one JSON form of a key (a bigint becomes its
digits, a date its ISO string, bytes base64); a key without one is recorded as
an `invalidate`. `isLiveChange` is the structural guard a feed applies to what
another process published.

There is no row, sequence, time or origin. `op` is advisory: a delivery reads
the row, so a stale `delete` of a row that exists again delivers the row.

### 4.2 Publication (`publication.ts`)

A `PublicationDefinition` carries `name`, `collection` (client-visible and
stable across deploys, deliberately not derived from the model name), `params`
(a Zod schema), `model` (the model or entity class the query reads, whose writes
are captured), `authorize` (must return exactly `true`), `query` (returns a
`ModelQuery` of either data stack), exactly one of `fields` (an allowlist of scalar columns that
must include `id`) or `project` (a custom row function), and an optional
per-publication `maxRows`. There is deliberately no default projection: copying
every column would send any column added later, a password hash included, to
every subscriber. `authorize` sees `{ params, user, request }`; `query`
additionally sees an `AbortSignal` the service owns.

`definePublication` freezes the definition and rejects, with a value-free
`PublicationDefinitionError`, a definition without a `model` (`missing_model`), whose `authorize` or
`query` is not a function, whose `name` is empty, or which does not give exactly one of `fields`
or `project` (`missing_projection`), or whose `fields` are not distinct names
including `id` (`invalid_fields`) — TypeScript checks evaporate at the JS
boundary.

There is no `ordered` flag. Ordering is a position column on the row (§6.3), so
an ordered publication is a publication whose `query` has an `orderBy` and
whose rows carry a sortable field. This deletes the entire LCS move-detection
subsystem.

### 4.2a The shape constraint

A publication's membership must be a pure function of its own projected row.
The service enforces this at subscribe time, after `query(ctx)` returns and
before any rows are read.

A query of `@jsails/database` states its shape (`ModelQuery.shape`, a
`QueryShape` read off its own structure), and one that is limited, skips rows,
locks, returns plain rows, loads relations or filters by another table is
refused.

For a TypeORM query `assertPublicationShape` inspects
`query.builder.expressionMap` and throws `PublicationShapeError` with a code:

- `expressionMap.limit !== undefined` → `unsupported_limit`.
- `expressionMap.offset !== undefined` → `unsupported_offset`.
- An `EXISTS` fragment in `expressionMap.wheres` (what `whereHas`/`has`
  compile to) → `unsupported_relation_predicate`.
- `ModelQuery.applied` is set (any `apply()` call) →
  `unsupported_raw_apply`.

The service maps a rejection to `error: 'unsupported_publication_shape'`.

**Honest limitation, for TypeORM queries.** `limit`/`offset` are detected reliably —
`ModelQuery.limit()` calls `builder.limit()`, which sets `expressionMap.limit`.
The raw QueryBuilder's legacy `take`/`skip` fields are a different API surface
that `ModelQuery` never writes; a guard reading them would silently miss every
`limit`/`offset`. Relation predicates and raw `apply` are detected
heuristically.

A clock-derived predicate is **not** detectable on either stack: it is a scalar
comparison with a value that happens to be the time. That case is caught by review and by the docs, not by the guard.

The guard runs once per subscription, not per change.

### 4.3 Publication registry (`publication-registry.ts`)

`createPublicationRegistry()` returns `{ register, get, list }`. `register`
performs one documented cast at the storage boundary: a definition is
contravariant in `TParams`, so a concrete definition is not assignable to the
erased `ErasedPublication`; the cast is confined there and callers reach
definitions only through `get()`/`list()`. Duplicate names throw a value-free
`PublicationRegistryError` with `code: 'duplicate_publication'`.

`publicationRegistryToken` lets publication-registering plugins (the blog's
`blog.posts`) reach the registry the live plugin was given, without the app
threading it through (§13.5).

### 4.4 Projection (`publication-view.ts`)

A subscriber receives a copy of exactly the publication's `fields`, checked once
at subscribe time to be columns of the model, or what its `project` returns. The
client keys snapshot rows by the row's `id` and changes by the serialized
primary key, so `fields` requires a primary key of the single column `id`, and
every row `project` returns is checked against its own key
(`invalid_publication_projection`). A `fields` copy carries a `bigint` as its
decimal string and bytes as base64, the forms a key takes, since JSON has none
for either.

### 4.5 Change feed (`change-feed.ts`) and appender (`appender.ts`)

```ts
interface LiveChangeFeed {
  publish(batch: readonly LiveChange[]): Promise<void>;
  subscribe(onBatch: (batch) => void, onGap: () => void): () => void;
  close(): Promise<void>;
}
```

A batch reaches every subscriber of every instance, the publishing one included,
in one order; `onGap` says that batches may have been missed. There is no cursor
in the contract, so no reader can hold one.

- `createMemoryChangeFeed` hands a batch to this process's subscribers
  synchronously. It has no gaps.
- `createValkeyChangeFeed` is a shared stream (§9).

`createChangeAppender` is the bounded queue between a process's writes and the
feed. Changes coalesce by key while they wait, and an `invalidate` absorbs the
keys of its collection. One loop publishes one batch at a time, each with a
capped exponential backoff. A batch whose attempts run out, or a queue past
`maxPending`, is dropped: `onDesync(collections)` tells this process's
subscribers at once, and the collections stay queued as `invalidate`s, which go
out when the feed answers, so every other instance reloads too. An outage is
announced once per new change, not once per attempt. `ingest()` settles when
its batch was published or dropped and never rejects. Closing gives what waits
one last attempt.

### 4.6 Snapshot buffer (in `live-service.ts`)

Each subscription in its snapshot flow has one buffer for its table: the keys
that changed, at most `maxRows` of them, and whether the whole set is stale (an
`invalidate`, a gap, or more keys than that). Routing a change writes it into
every open buffer of the table; the write path waits for nothing. Semantics in
§6.4.

### 4.7 Fan-out drivers and the key

Subscriptions that present the same key share one fan-out driver. The key is the
publication's name, its canonical params, and the fingerprint of every claim of
the resolved identity. It **includes the identity**: keying on params only
leaks rows across users when `query` filters by the user, and two sessions of
one user whose roles differ must not share an answer.

A driver keeps what waits for it: keys, each with the members to tell, and the
members whose set is stale. One loop works it off, one query at a time: a reload
when anything is stale, else one probe of all waiting keys (batched by bound
values). What arrives during a query is handled by the next, so any burst costs
at most one trailing run. More waiting keys than `maxRows` become a reload. A
failed query is reported and becomes a reload after a backoff. At most
`maxConcurrentProbes` drivers query at once.

`known` is the set of ids the driver's members hold. A changed row that no
longer matches is retracted from every member when it is known, and not
mentioned at all otherwise.

`canonicalParams` (`packages/live/src/canonical-params.ts`) deep-sorts object
keys, tokenizes `NaN`/`±Infinity`, and length-prefixes the JSON (the key joins
components with `:`, which the JSON may contain). Equal param sets must
serialize identically or they fail to share a driver.

### 4.8 Live service (`live-service.ts`)

`createLiveService({ registry, feed, maxRows?, maxConcurrentProbes?, onError? })`
returns `{ start, stop, subscribe, authorize, desync }`. It subscribes to the
feed at `start`; `desync(collections)` and the feed's `onGap` mark the drivers
concerned stale. A subscription's handle is `{ id, resnapshot, close }`.

The server message protocol is `LiveServerMessage` in `jsails/live`
(`server-message.ts`), shared with the client:

- `snapshot` — `{ subscriptionId, rows }`, replacing everything held.
- `change` — `{ subscriptionId, collection, id, row | null }`.
- `error` — `{ subscriptionId, code }`; the subscription has ended.

Error codes: `unknown_publication`, `invalid_params`, `unauthorized`,
`unsupported_publication_query`, `unsupported_publication_shape`,
`unsupported_tenant_scope`, `publication_model_mismatch`,
`invalid_publication_fields`, `invalid_publication_projection`, `too_many_rows`,
`send_failed` (the transport could not send a message to this subscription; the
others go on).

**Membership is decided per row, from the row itself.** Because the shape guard
has excluded everything else, the only way a row enters or leaves the set is a
write to its own columns. The driver probes the changed row's primary key with
the publication's own query; no match means the row left.

Everything the service starts runs in the async context it was created in, never
in the one of the write or request that led to it.

### 4.9 Client store (`packages/live/src/client/client-store.ts`)

`createLiveClientStore(collection)` holds a normalized `Map<id, row>` for one
collection and exposes `apply(message)`, `rows()`, `subscribe`, and `reset`.
There is one store per collection because a `snapshot` carries no
`collection` — the client knows it from the subscription it opened. A `change`
for another collection is ignored.

### 4.10 `useLive` (`packages/live/src/client/use-live.ts`)

`useLive({ publication, collection, params, ... })` returns signals
`{ rows, status, error }` plus `dispose()`, with `status` one of `connecting` /
`live` / `error`, so Preact islands re-render.

## 5. Change capture

**App models.** `ds.changes.subscribe(listener, { models, onError })` reports
each commit's records, coalesced, with no statement of its own. The change
source scopes it to the models of registered publications and turns a record's
key into scalars by the model's primary key.

**TypeORM entities** (`change-capture.ts`), which the packages not ported to the
data layer still use. Notes are numbered because source comments cite them.

1. **The hook fires inside the transaction**, so it records and does not
   publish. The records of a write are held by its transaction: the data layer's
   when one is open (`holdChanges`), else a stack of frames per `QueryRunner`,
   since TypeORM announces a savepoint's commit like an outermost one. A
   savepoint's commit merges its frame into its parent, its rollback drops it,
   and only the outermost commit reports. A write in no transaction is reported
   at once.
2. **The key comes from the loaded row, and nothing is read for it.** TypeORM
   hands a subscriber the loaded row of a `save` or `remove` (`databaseEntity`)
   or the identifier of an insert. A query-builder write carries neither, only
   the SET map or the values, which may hold another row's key or none: it is an
   `invalidate`.
3. **The full primary key** is read off `metadata.primaryColumns`, in order. A
   key that is an object (a date, bytes) is an `invalidate`, since what its JSON
   form decodes to is the driver's business.
4. **Scope.** Only the entities the listener asks for are reported, read at each
   commit; nothing is recorded while nobody listens.
5. **Never throw into the write path.** A throwing listener is reported to its
   `onError`; the write has committed.
6. **The blind spots.** Raw SQL, `clear()`, a write with listeners off and the
   rows a foreign key deletes reach nobody.
   `core/test/live/query-builder-writes.test.ts` keeps query-builder writes out
   of core source, where each would be a reload of every subscriber.

## 6. Change Semantics

### 6.1 Full-row payloads

A change carries the complete projected row. The client replaces its stored row
wholesale. Consequences:

- A removed field is simply absent from the new row. No `removedFields` array.
- Applying the same change twice is a no-op.
- No client-side merge, no per-field precedence, no mergebox.
- Bandwidth is higher than a field delta. This is the accepted trade: every
  production system that ships this made the same trade.

### 6.2 Coalescing

Three places coalesce, all by key with the last operation, and with an
`invalidate` absorbing its collection: a commit, the appender's queue, and a
driver's waiting keys. No window is timed: what waits is what arrived while the
step before it was busy.

### 6.3 Ordering

Ordering is a **position column on the row**, not a protocol concern.

- A publication that needs order declares `orderBy` in its `query` and its rows
  carry a sortable field (`publishedAt`, `sortOrder`, `position`).
- The client sorts by that field. A reorder is an update to one row's position
  field, which flows through the normal change path.
- Positions are server-assigned. Fractional indexing (Figma, Liveblocks) is
  future work, needed only for conflict-free concurrent reordering.

This deletes LCS move detection entirely. LCS is a text-editing algorithm; it
does not belong in a server-authoritative row store, and it is fragile with
near-duplicate items.

Per-driver delivery is serialized: a slow probe cannot let a later change
overtake it.

### 6.4 Snapshot buffer

A snapshot and the changes racing it must not lose a write:

1. Open the subscription's buffer for the table.
2. Run the query and emit the snapshot.
3. In the same turn, join the fan-out driver, queue the buffered keys (or a
   reload, when the buffer is stale) for this subscriber alone, and close the
   buffer.

A change the query missed committed after it, so it was routed after the buffer
opened, and it is probed. A change the query already saw may be probed too; that
is harmless, because the probe reads the current row and the client applies full
rows idempotently (§6.1). Writers are never blocked, so a slow snapshot delays
only its own subscriber.

A reload for every member drops the keys that waited before it, since the query
runs after their commit. A reload for one member does not.

## 7. Authorization Model

1. **Default deny.** `authorize` is required by the type and a runtime guard.
2. **Exact `true`.** Any other return value, or a throw, denies. Matches the
   broadcast adapter's `authorizeChannel`.
3. **Params first.** Zod parse runs before `authorize`.
4. **Re-evaluate on reconnect.** A reconnect is a new authorization decision.
5. **Row-level filtering via scopes.** `query` may call `.scope('published')`
   on its `ModelQuery`. Scopes are server-side; clients cannot name them.
6. **No client collection names.** Only registered publication names resolve.
7. **Per-socket limits.** At most 100 open subscriptions per socket plus a
   subscribe rate limit (§10).
8. **Origin check.** An exact-match allowlist, mirroring the broadcast
   adapter's connection check.
9. **Never share a driver across identities.** The fan-out key includes every
   claim of the user (§4.7).
10. **Never put contents in the feed.** A record names a table and a key, so the
    stream is no second copy of the rows a publication withholds.

Threat model: a malicious client can subscribe to any registered publication
with any params. It cannot run arbitrary queries, cannot name a collection,
cannot bypass `authorize`, cannot see rows outside the publication's scope, and
cannot share another user's driver.

## 8. Reconnect Protocol

A client subscribes on every connect and receives a snapshot that replaces its
rows. It keeps nothing about its position, because there is none: a client that
was away for a second and one that was away for a day are answered alike.

- **Unknown id in a change** is an insert; apply it. `row: null` for an unknown
  id is a no-op.
- **A dead connection** is ended by Engine.IO's ping timeout, which reconnects
  and so resubscribes.
- **Idempotency.** Applying the same change twice is a no-op.

## 9. Multi-Instance

`createValkeyChangeFeed` (`valkey-change-feed.ts`) runs over the app's Valkey
connections. `livePlugin` selects it whenever the app has them and fails the
serve on a bad connection rather than silently degrading to one instance.

- **Publish:** one `XADD <prefix>:changes MAXLEN ~ <maxBatches> * batch <json>`
  per batch, on the shared command connection.
- **Tail:** one loop per instance with subscribers, a blocking `XREAD` of at
  most 100 entries on a dedicated connection. Not a consumer group, which
  competes; fan-out needs one reader per instance. A worker only publishes and
  opens no reader.
- **One path.** An instance delivers its own changes when it reads them back, so
  every instance sees one order.
- **Position:** the id of the last entry read, in memory only. It starts at the
  stream's end as it was when the feed opened. No count travels with it: a
  count of the entries before it means nothing once the stream is recreated
  under the tailer.

`onGap` is raised, and the tailer goes on from the end, when entries may have
been missed:

| Case | How it is noticed |
| ---- | ----------------- |
| trimmed past the tailer, or recreated under traffic (flush, eviction, a restart without persistence) | after every read that returned entries, the stream's first entry (`XINFO STREAM`) is after the position: trimming takes the oldest first, so while an entry at or before the position remains none after it is gone, and a recreated stream's `XADD *` ids sort after the old ones. A tailer that began before the stream held anything is told only by `entries-added - length` above zero. A tailer exactly at the trim edge cannot be told from a recreation and reloads too. |
| recreated, read while idle (flush, failover to a replica that lags) | a read that ends with nothing while the last id differs, and nothing after the position |
| failed read | the loop backs off and starts from the end; reported once per outage |
| reconnected | the connection's `ready`, since a failover may have lost entries |
| an unreadable entry | another version of this code may say anything in it |

The end is read before `onGap` is called, so what the reload does not see is
delivered. A blocking read that ends with nothing is checked over the command
connection, which has deadlines; entries found there mean that the blocking
connection is dead, and it is replaced.

The shared feed opens in every `web` and `worker` process (the `live.feed`
unit, registered `first`, so it starts before every unit that could write,
such as a job worker, whatever order the plugins are listed in). Without
Valkey the feed is the server process's own.

## 10. Scale Limits

| Limit                         | Default | Enforcement                             |
| ----------------------------- | ------- | --------------------------------------- |
| Subscriptions per socket      | 100     | Socket adapter                          |
| Subscribe attempts per socket | 10/s    | Socket adapter token bucket             |
| Rows per publication snapshot | 1,000   | Live service, `error: 'too_many_rows'`  |
| Hard row cap                  | 10,000  | Live service refuses to start above it  |
| Valkey stream length          | 1,000   | `XADD MAXLEN ~` (`maxBatches` option)   |
| Changes waiting to publish    | 10,000  | Appender; overflow is a desync          |
| Changes per batch             | 500     | Appender                                |
| Attempts per batch            | 5       | Appender; then a desync                 |
| Queries at once               | 8       | Live service (`maxConcurrentProbes`)    |
| Change payload                | 64 KB   | Socket adapter; oversized forces a snapshot |
| Params payload                | 8 KB    | Socket adapter; oversized rejected      |

Fan-out cost is one probe per matching driver for all keys that wait, not per
subscription: N clients with the same publication, params, and user share one
probe. Capture costs a write no statement.

## 11. Risks and Traps

1. **Writes the data layer does not see** (§5 note 6) reach nobody.
2. **A bulk write reloads every subscriber of its table.** One query per driver
   and one trailing run, however many arrive.
3. **The fan-out key must include identity.** Otherwise rows leak across users.
4. **No `version` column exists.** Idempotent full-row changes make it
   unnecessary.
5. **Scope leakage.** A publication that forgets its condition exposes all rows.
6. **Relation serialization.** `fields` excludes relations. A custom `project`
   that includes them can leak or blow up payload size; the adapter caps change
   bytes, and a change over the cap becomes a snapshot.
7. **Memory leaks.** Subscriptions close on disconnect, unsubscribe, and auth
   failure.
8. **Membership churn.** A row can enter or leave a set without being written.
   Mitigation: the shape constraint (§15).

## 12. Future Work

1. **Tenant-scoped publications, `authorizeDependsOn`, per-row authorization.**
2. **Optimistic UI.** Client overlays with server reconciliation. Needs a
   mutation channel and a rollback protocol.
3. **Fractional indexing.** Conflict-free concurrent reordering (Figma,
   Liveblocks). Only if concurrent reorder is a real requirement.
4. **Presence and live aggregates.**
5. **`limit`/`offset` publications.** Requires re-running the query and diffing
   the result set on every relevant change, because the evicted row was never
   written. Convex rewrote `limit` into pinned range queries; Zero re-engineered
   `limit()` in 1.8. Both are large.
6. **Relation-filtered publications.** Requires a table→publication dependency
   graph, which `QueryShape` is the beginning of.

## 13. Transport, Client, and Tooling

### 13.1 Socket.IO transport (`socket-transport.ts`)

`attachLiveSocket(server, service, options)` mounts a dedicated Socket.IO
server on the application's existing `node:http.Server` at `/_jsails/live` — no
second listener, no shared connection or room with the broadcast namespace. Its
security posture mirrors the broadcast adapter rather than inventing a new one:

- an exact-match `Origin` allowlist (required, non-empty); a missing or
  non-matching origin is rejected;
- at most 100 open subscriptions per socket and a 10/s subscribe token bucket;
- params capped at 8 KB (rejected) and change payloads at 64 KB (an oversized
  change replaces the subscription's state with a snapshot);
- the adapter owns `socket → subscriptions` and closes them all on disconnect.

Client events are only `subscribe`/`unsubscribe`; there is no client-to-server
mutation event and no client-named collection. The adapter maps the service's
subscription ids to client-visible ids it owns.

### 13.2 The plugin (`plugin.ts`)

`livePlugin` opens the pipeline (feed, appender, change source) once per process
and the service and transport with the server. Closing goes the other way: the
transport, the service, then the appender's last batch, then the feed. Every
failure reaches `onError` as a value-free `live_feed.*` or `live_transport.*`
error.

### 13.3 Client store and `useLive`

- No matcher, no sorter, no predicate evaluation in the client. Ordering is the
  consumer's job, using a position field on the row.
- A `change` for an unknown id is an insert (the client may have missed the
  snapshot row); `row: null` for an unknown id is a no-op.
- **A snapshot makes the hook `live`**, not the acknowledgement of a subscribe;
  the rows stay as they were until it arrives.
- `UseLiveOptions.extraHeaders` supplies the `Origin` a non-browser caller
  needs; `UseLiveOptions.createSocket` lets a test drive a reconnect.
- The browser surface is its own subpath (`@jsails/live/client`): the package
  root mounts the Socket.IO server and connects to Valkey, so a client island
  must not import it.

### 13.4 CLI and packaging

- There is no publication-listing command: publications are registered at
  runtime by application code, so no CLI can list them without running the
  app (`jsails live:list` was removed for that reason).
- `jsails/live` is a `core/package.json` export.

### 13.5 First consumer: the blog

The blog plugin registers `blog.posts` (published posts, ordered by
`publishedAt`) through `publicationRegistryToken`, read with `tryGet` so an app
without the live layer still works. `authorize: () => true` is acceptable only
because the content is public. The starter's live page is a client island, not
a server component: `useLive` opens its socket when the hook runs, which must
not happen during SSR. The blog app config wires `@jsails/live` before
`@jsails/blog` with `{ registry: createPublicationRegistry() }`.

## 14. Alternatives rejected

1. **Field-level deltas.** Every production system that ships this (Firestore,
   Linear, Debezium, Convex) sends whole records. The one that tried field-level
   deltas dropped them and observed no behavior change (radekmie, "On Oplog
   Replacement in Meteor"), and Meteor's mergebox is cited by its own community
   as a reason its maintainers moved on.
2. **A log of rows.** Reading each written row after its commit and appending it
   costs every write a statement, copies every column of the table into a second
   store, and delivers a row as it was. It also cannot hold a write by criteria.
3. **Client resume.** A cursor needs a deployment-wide sequence (a script, or a
   counter that two commands can disagree on), a window of retained changes, and
   an answer for a cursor that is behind, ahead or from another epoch. All of it
   saves one bounded query on a reconnect, which authorizes and queries anyway.
4. **Pub/sub beside the stream** to wake the tailer. A blocking read needs no
   second channel that can fail on its own.
5. **A timed flush window.** It delays every change to batch some. Coalescing
   what waits while a step is busy batches exactly under load.
6. **Retrying without a bound.** A queue that holds everything until Valkey
   answers grows with the outage; an `invalidate` per table says the same.

## 15. Membership Churn

"Re-read by PK and let the client apply changes idempotently" is correct for
rows that are themselves written. It is **silently wrong** for a row that
enters or leaves a publication's result set without being written.

### 15.1 The failure

A publication is a server-side query. The change feed reports
`(collection, op, key)`. Consider:

- `query(Post).where(qEq('status', 'published')).orderBy('publishedAt', 'DESC')`
  with `limit(20)`. A new post is inserted at rank 5. Rank 20 must be removed
  from the client's set. Rank 20 was never written. The change source cannot
  see it.
- `whereHas('author', qEq('active', true))`. Deactivating an author removes all
  their posts from the set. No post row was written.
- `where(qLt('publishedAt', new Date()))`. The clock passes a post's publication
  time. The post enters the set. No write occurred.

In each case the client's set diverges from the server's, permanently, until a
full snapshot. The divergence is invisible: no error, no log, just stale data.

### 15.2 What real systems do

Every system that ships this picked one of three strategies, and the choice
tracks how rich its change source is:

| System      | Strategy                                     | Why it can                                                               |
| ----------- | -------------------------------------------- | ------------------------------------------------------------------------ |
| Convex      | Re-run the query, diff the result            | Queries are executable functions; it records the read set instrumentally |
| Firestore   | Re-run the query, diff the result            | The query is persisted server-side; both sides diff two full evaluations |
| Zero        | Materialized set, incremental advance        | Consumes Postgres logical replication, so it knows which rows moved      |
| Meteor      | Live cursor with `added`/`changed`/`removed` | Tails the MongoDB oplog, a richer feed than a row hook                   |
| ElectricSQL | `where`-only shapes, delete on unmatch       | Deliberately has no `limit`/`order`                                      |
| Linear      | Subscription-filtered log, client-side sort  | No live `limit`; a list view is "all subscribed rows, sorted locally"    |

The pattern: **the richer the change source, the more the system can infer.**
JSails' change feed names rows. It knows a row changed; it does not know which
other rows are affected. That is the weakest feed in the table, and it rules out
the first three strategies.

The `limit` case is the tell. Convex had to rewrite `limit` into pinned range
queries because limit-based pagination produces duplicate and missing rows under
reactivity. Zero had to re-engineer `limit()` in 1.8 because 1.7 re-ran the
whole query to find the first 50. ElectricSQL simply does not support it. Nobody
solved live `limit` cheaply.

### 15.3 The decision: constrain the shape

A publication's membership must be a **pure function of its own projected
row**. Concretely, `query` may use:

- `where` with scalar `Q` predicates on the publication entity's own columns.
- `scope(...)`, which adds such predicates.
- `orderBy(...)` — ordering is a client-side sort over a position field (§6.3).

It may **not** use:

- `limit(...)` / `offset(...)` — eviction needs a re-run.
- `whereHas(...)` / `has(...)`, a subquery — membership depends on another table.
- `includes(...)`, a lock, plain rows — not rows of the model alone.
- `apply(...)` (TypeORM) — arbitrary SQL defeats every guarantee.
- Clock-derived predicates — membership flips with no write.

With those excluded, the only way a row changes membership is a write to its own
columns, which the feed reports and the probe reads. The churn cases
become **unrepresentable**, not merely unhandled.

This is the same trade ElectricSQL and Linear made, and it is the only one that
is correct given a row-level change source.

### 15.4 Enforcement, honestly

Three tiers, cheapest first:

1. **Runtime guard.** Structural for a data-layer query (`QueryShape`),
   heuristic for a TypeORM one (§4.2a).
2. **Docs.** The docs page shows only the scalar-`where` form and states the
   ban explicitly.
3. **Not achievable.** A clock-derived predicate is a comparison with a value;
   nothing marks the value as the time. Review catches it.

### 15.5 What this costs

- A blog index cannot be a live `limit(20)` list. It can be a live list of all
  published posts, sorted client-side, with the client paginating. For a blog
  that is fine; for a feed with 100k rows it is not.
- A publication cannot filter by a relation. It can filter by a denormalized
  column on the row itself (e.g. `authorActive` maintained by the app), which
  makes the dependency explicit and the change visible.
- The `maxRows` cap (1,000 default) bounds the "all rows" case.

The denormalization escape hatch is worth stating in the docs: if you need a
relation filter, put the value on the row. That is a real design pressure, and
it is the same pressure every system in §15.2 applies.
