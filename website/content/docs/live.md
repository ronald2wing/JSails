---
title: Live Data
order: 36
section: Reference
---

# Live Data

The live layer pushes full-row updates to connected clients over Socket.IO.
It is an Active Record data layer feature, not a general query API: a client
subscribes by **publication name**, never by collection or scope, and the server
decides what each subscriber may see.

The layer is split across two packages:

- `jsails/live` — the contract: publications, the registry, change capture of
  TypeORM entities, and the types of the change feed (`LiveChange`,
  `LiveChangeFeed`) and the wire (`LiveServerMessage`). Server-only; it imports
  TypeORM and must never enter a browser-safe island.
- `@jsails/live` — the engine and transport: the live service
  (`createLiveService`), the in-process and Valkey change feeds, the appender in
  front of them, and the first-party plugin that mounts the Socket.IO transport
  onto the application's HTTP server. `@jsails/live/client` is the browser
  surface (`useLive`). It needs `@jsails/database`.

## Defining a publication

A publication is a named, parameterized, authorization-gated query. Define one
with `definePublication`, then register it on a registry:

```ts
import { ApplicationRecord, query } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';
import { definePublication, createPublicationRegistry } from 'jsails/live';
import { z } from 'zod';

class Post extends ApplicationRecord {
  declare id: number;
  declare title: string;
  declare status: string;
  declare publishedAt: Date | null;
}
defineModel(Post, {
  table: 'posts',
  columns: {
    title: column.string(190),
    status: column.string(20),
    publishedAt: column.timestamp({ nullable: true }),
  },
});

const publication = definePublication({
  name: 'blog.posts',
  collection: 'posts',
  model: Post,
  fields: ['id', 'title', 'publishedAt'],
  params: z.object({}).strict(),
  authorize: () => true, // public content; see below
  query: () =>
    query(Post).where({ status: 'published' }).orderBy({ column: 'publishedAt', direction: 'desc' }),
});

const registry = createPublicationRegistry();
registry.register(publication);
```

`model` is the model the query reads, and the one whose writes reach the
publication's subscribers; a query of another model fails the subscription with
`publication_model_mismatch`. It is a model of `@jsails/database`, or a TypeORM
`BaseEntity` class with a query of `jsails/database`, such as a package entity an
app declares with
[`legacyEntities`](/docs/database#package-tables-not-on-the-data-layer-yet).

`collection` is the client-visible key the projected rows are delivered under.
It is stable across deploys; the client reads rows from it by id.

`definePublication` freezes the returned definition and fails closed at
construction time when `model`, `authorize` or `query` is missing, when `name` is empty,
or when the definition does not give exactly one of `fields` or `project`. A
hand-written or `as`-cast definition cannot silently deny or throw later.

## Params

`params` is a Zod schema. The server parses the client's params **before**
`authorize` runs, and rejects invalid params (`invalid_params`). Use
`.strict()` to refuse unknown keys, and keep the schema a pure function of the
params — the service documents that a clock-derived predicate is not detectable
by its shape guard and must be caught in review.

## `authorize`

`authorize` is required and default-deny: access is granted only when it returns
exactly `true`. Any other value, a throw, or a rejection denies. It receives the
parsed params, the resolved user, and the request:

```ts
authorize: ({ params, user, request }) =>
  user !== null && user.id === params.ownerId,
```

Authorization is re-evaluated on every connect and reconnect — a reconnect is a
new decision, never a cached grant. `user` is the signed-in user the app's
authenticator settles from the handshake, or `null` for an anonymous one and
in an app with no authenticator and no `resolveUser` (below). The service shares one fan-out driver
(and one membership check per change) among subscriptions with the same
`(publication, params, resolved identity)`, so two users can never share a
driver even when their params match.

## Resolving the user

The transport derives `user` from the Socket.IO handshake itself — the same
cookie or `Authorization` header an HTTP route reads — never from anything the
client puts in its subscribe payload or Socket.IO `auth` object. By default the
app's authenticator (`authenticatorToken`, the `auth` plugin's in the
starters) authenticates the handshake as it would an HTTP request accepting
the cookie and a token: a signed-in user becomes `{ id, roles }`, a request
carrying no credential is anonymous, and a credential the authenticator
refuses, or an authenticator that fails, rejects the connection. Pass
`resolveUser` to the plugin to decide otherwise; it runs once per connection
and receives the handshake (`headers`, `query`, and a fetch `request`) plus
the application's service registry:

```ts
import { livePlugin } from '@jsails/live';
import { authenticateRequest, authenticatorToken } from 'jsails/security';

livePlugin({
  registry,
  allowedOrigins: ['https://example.com'],
  resolveUser: async ({ request }, services) => {
    const outcome = await authenticateRequest(services.tryGet(authenticatorToken), request, [
      'cookie',
    ]);
    if (outcome.kind !== 'actor') throw new Error('refused');
    const actor = outcome.actor;
    return actor.kind === 'user' ? { id: actor.id, tenant: actor.credential.tenantId } : null;
  },
});
```

A resolver that throws rejects the connection; `null` or `undefined` means
anonymous, and a returned user must carry a non-empty string `id`. The resolved
user and the real request details (IP, origin, headers) reach every
`authorize` call. Every
`revalidateIntervalMs` (60 s by default; `0` disables it) the resolver runs
again against the connection's original handshake. A socket whose user no
longer resolves, or resolves to a user whose claims differ in any way (a
changed role or tenant, not only a changed `id`), is disconnected, so its
client reconnects and is authorized afresh. When the user is unchanged, every
open subscription runs its `authorize` again; one that is now refused is
closed with an `unauthorized` error while the socket and its other
subscriptions stay open. Subscribers share a fan-out only when their
publication, params, and complete user claims are equal.

The transport admits a connection only from an `allowedOrigins` origin, checked
before the WebSocket upgrade completes. An inbound frame larger than
`maxMessageBytes` closes the socket. It defaults to 16 KiB, or to
`maxParamsBytes` (8 KiB by default) plus 1 KiB when that is larger, and an
explicit value must exceed `maxParamsBytes` by at least 1 KiB, so params over
their cap are answered with `params_too_large` instead of a closed socket. A
publication name longer than 128 characters is refused with `invalid_request`.
Each socket may
send `inboundRate` events per second (20 by default); an event over the rate
is dropped (its acknowledgement, if any, gets `rate_limited`), and a socket
that keeps exceeding it is disconnected.

## Projection

Each publication sends a full row per change, never a field delta. What a row
contains is an allowlist, so a column added to the table later never reaches a
browser by accident. There is no default that copies every column.

- **`fields`** names the scalar columns each subscriber receives. It must
  include `id`, which the client keys rows by. A name that is not a scalar
  column of the publication's model, or a model whose primary key is not the
  single column `id`, fails the subscription with
  `invalid_publication_fields`. A `bigint` column arrives as its decimal
  string, a binary one as base64 and a timestamp as its ISO string.
- **`project`** is a function from the loaded entity to the row, for derived or
  renamed values. Its result must carry `id` and be what JSON can carry (no
  `bigint`, no cycle). Related data must be denormalized here, since relations
  are not columns.

A publication gives exactly one of the two.

Because the payload is the complete row, the client replaces its stored row
wholesale. Applying the same change twice is a no-op, and a removed field is
simply absent from the next row.

## Ordering via a position column

Ordering is **not** a protocol concern. A publication that needs order declares
`orderBy` in its `query` and its rows carry a sortable field (`publishedAt`,
`sortOrder`, `position`). The client sorts by that field:

```ts
query: () => query(Post).where({ status: 'published' }).orderBy({ column: 'position' }),
```

```ts
import { useLive } from '@jsails/live/client';

const posts = useLive({ publication: 'blog.posts', collection: 'posts' });
const sorted = posts.rows.value.slice().sort((a, b) => a.position - b.position);
```

A reorder is an update to one row's `position` field, which flows through the
ordinary change path. v1 uses a server-assigned integer position; fractional
indexing is a future phase, needed only for conflict-free concurrent reordering.

## What a write delivers

The models of registered publications, and no others, are captured. A commit is
captured once, as one key-only record per row: `{ collection, op: 'upsert' |
'delete', key }`, where `collection` is the table. Nothing is read to make it,
no row content is copied, and a transaction that rolls back produces none.

- **A write to a loaded row** (`create`, `save`, `destroy`) is delivered by key:
  the row is read once per fan-out driver, through the publication's query, and
  each subscriber receives the row or its removal. What a subscriber sees is
  always the row as it is now, never a copy made at the time of the write. A
  change to a row outside the publication is forwarded only to subscribers that
  held it (`row: null` retracts it); a row a subscriber never held is not
  mentioned at all, so a publication's predicate also bounds which ids a client
  can observe.
- **A write that names no rows** (`updateAll`, `deleteAll`, `insertAll`, a
  TypeORM `update`, `softDelete` or `delete` by criteria) is recorded as
  `{ collection, op: 'invalidate' }`, and every subscriber of the table gets a
  new snapshot, which replaces its rows. Several invalidations that arrive while
  one reload runs cost one more.
- **A write the data layer does not see** (raw SQL, a TypeORM write with
  listeners off, a row a foreign key deletes) reaches nobody.

## Reconnect behavior

Every subscribe is answered with a snapshot that replaces the client's rows, and
a reconnect subscribes again. There is no cursor and nothing to resume: a client
that was away holds exactly what the server returns now. `useLive` keeps showing
its rows with status `connecting` until that snapshot arrives. A connection that
died without a close is ended by Engine.IO's own ping timeout.

## Multi-instance

A single instance runs over a change feed within its process. A multi-instance
deployment runs over the app's Valkey connections: list `valkeyPlugin({ url })`
(`jsails/plugin-sdk`) ahead of `livePlugin`, or set `VALKEY_URL`. The feed is
then a Valkey stream (`<prefix>:changes`) that every instance appends its changes
to and tails, its own included, so a change takes one path and arrives in the
same order everywhere. Worker processes append too, so a job's write reaches the
web processes' subscribers. The feed opens before any other lifecycle unit
starts (a `first` unit), so it captures the first job's writes wherever the
plugins are listed.

The stream keeps about `maxBatches` (default 1000) batches, and a tailer's
position is never stored. An instance that may have missed something (its
connection was lost, its read failed, the stream was trimmed past it or
recreated) reloads every subscriber it serves. A lost server costs a reload and
never a missed change. To tell, a tailer checks the stream's first entry
(`XINFO STREAM`) after each read that returned entries.

Changes wait for the feed in a bounded queue in which a key waits once, so a
committed write never waits on Valkey. A batch is retried with a growing pause.
When its attempts run out, or the queue is full, its changes are dropped, the
process's own subscribers of those tables reload at once, and the tables are
invalidated for every other instance as soon as the feed answers.

A snapshot never blocks delivery to other subscribers: while its query runs,
changes to the publication's table are kept for the new subscriber and delivered
after the snapshot.

## Delivery limits

- `maxRows` (default 1000, at most 10 000) caps a snapshot; the cap is applied
  in the query (`LIMIT maxRows + 1`), so a publication over it fails with
  `too_many_rows` without loading every row.
- Membership checks are batched: each fan-out driver checks the changes that
  wait for it with one query by primary key, and runs the whole query instead
  when more keys wait than `maxRows`. A driver runs one query at a time, and at
  most `maxConcurrentProbes` (default 8) drivers query at once across the
  service.
- A change larger than `maxChangeBytes` is replaced by a snapshot of the
  subscription, however many arrive together.
- `onError` receives failures as value-free errors of two registries.
  `LiveFeedErrors`: `live_feed.unavailable` (the Valkey stream could not be read;
  reported once per outage), `live_feed.dropped` (changes were dropped and their
  subscribers reloaded), `live_feed.delivery_failed` (a query for subscribers
  failed; it is tried again with a growing pause), `live_feed.send_failed` (the
  transport could not send a message, such as a projected row JSON cannot
  carry; that subscription ends with `send_failed` and the others go on) and
  `live_feed.capture_failed`.
  `LiveTransportErrors`: `live_transport.authentication_fault`, the app's
  authenticator failing at a handshake or a revalidation. The socket is then
  refused or disconnected as for a bad credential, so this report is what tells
  an outage of the session store from a wave of sign-outs. It defaults to
  `process.emitWarning`.

## Tenancy

A publication cannot read a tenant-scoped model: subscribing to one whose model
(or, for TypeORM entities, any joined alias) is tenant-scoped fails with
`unsupported_tenant_scope`. Fan-out runs outside the writing request's tenant
context, so the tenant scope would not narrow what a subscriber receives. Publish
tenant data through a model that is not tenant-scoped, with the tenant in the
publication's params and checked in `authorize`.

## Wiring

`livePlugin({ registry, ... })` creates a `JsailsPlugin` whose `setup` only
provides the registry. It captures the writes of the app's data source
(`databaseToken`) and of its TypeORM entities (`legacyEntitiesToken`), whichever
the app has. `onServe` opens the change feed, starts the service on it, and
attaches the Socket.IO transport to the running HTTP server; with Valkey
connections the feed also opens in every worker process. The registry is a
caller-supplied object — the plugin never owns it — so an application registers
publications before or after plugin construction:

```ts
import { livePlugin } from '@jsails/live';

// ... plugins.use: [['@jsails/live', { registry, allowedOrigins, resolveUser }]]
```

The plugin's `describe()` reports `needsLive: true`, so it is excluded from
static-only builds.

## Design decisions

Payloads are full rows, never field deltas. Every durable system this layer
was modeled against — Firestore, Linear, Debezium, Convex — ships whole
records; Meteor's per-client minimal-diff cache ("mergebox") is cited by its own
community as a reason the Meteor Development Group moved away from it.

Publication membership must be a pure function of a row's own columns:
`limit`, `offset`, locks, relation predicates and included relations are rejected
at runtime (`unsupported_publication_shape`) rather than supported. A row that can enter or leave a result set without a
write is invisible to the change source, so excluding those predicates keeps
subscriptions cheaply, provably correct. This mirrors the deliberate
narrowing of ElectricSQL and Linear.