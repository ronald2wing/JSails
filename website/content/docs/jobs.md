---
title: Jobs
order: 18
section: Operating
---

# Background Jobs

`@jsails/jobs` runs work outside the request: you define a job with a Zod schema
and a typed handler, dispatch typed calls of it, and the app's worker role runs
them. One plugin puts an app's jobs together, over memory while you develop and
over Valkey in production.

## The plugin

```sh
npm install @jsails/jobs bullmq
```

```ts
// jsails.app.js
import { jobs } from '@jsails/jobs';

export default {
  plugins: {
    use: [jobs({ queues: { default: { concurrency: 5 }, mail: { concurrency: 2 } } })],
  },
};
```

`['@jsails/jobs', options]` names the same plugin by package. The plugin
collects the app's jobs from three places, provides the dispatcher under
`jobsToken`, and registers two lifecycle units: `jobs.producer` for the `web`
and `worker` roles, and `jobs.worker` for the `worker` role, which starts after
the producer and drains before it.

- **`jobs/**/*.job.ts`**: each module default-exports one definition. `jsails
  build` lists them in the app manifest, so there is nothing to register;
  a module that exports anything else fails the start with
  `jobs.invalid_job_module`, naming the file. Files without the suffix are
  helpers.
- **`definitions`**: jobs from elsewhere (a library's), as a function or an app
  module (`moduleRef('app/jobs')`) that default-exports the list.
- **plugins**: what each plugin contributes in its `jobs` and `schedules`
  slots, see [Jobs of a plugin](#jobs-of-a-plugin).

```ts
// jobs/welcome.job.ts
import { defineJob } from '@jsails/jobs';
import { z } from 'zod';

export default defineJob({
  name: 'mail.welcome',
  schema: z.object({ userId: z.string() }),
  queue: 'mail',
  handle: (payload, ctx) => {
    console.log(`welcome ${payload.userId}, attempt ${ctx.attempt}`);
  },
});
```

| Option | Meaning |
| --- | --- |
| `queues` | The declared queues with their concurrency and retention; `default` is always there. |
| `adapter` | `async () => factory`: the transport. Default: memory in development and test, Valkey elsewhere. |
| `definitions` | Jobs besides the ones under `jobs/`. |
| `schedules` | The app's schedules, as a function or a module. |
| `environment` | The environment part of the namespace `<app>:<environment>`; by default the environment the app runs in (`JSAILS_ENV`), so staging and production sharing a server stay apart. Name it to keep apart two deployments of one environment. |
| `storeErrorMessages` | Keep each error's own message in failure summaries (off). |
| `handlerGraceMs` | How long an aborted attempt may keep running before its worker is poisoned (30 s). |
| `shutdownTimeoutMs` | Abort the attempts still running this long after a drain began; without it the app's shutdown deadline is the bound. |

Queue names are the app's to choose and the options are data and functions, so
a config that lists the plugin loads no adapter. An app that can have no job
(no module, option or contribution) registers no unit and needs no transport.

### Dispatching

```ts
import { defineJob, jobsToken } from '@jsails/jobs';
import { definePlugin, publicAccess } from 'jsails/kernel';
import { z } from 'zod';

// Usually imported from jobs/welcome.job.ts.
const welcome = defineJob({
  name: 'mail.welcome',
  schema: z.object({ userId: z.string() }),
  handle: () => undefined,
});

export const welcomePlugin = definePlugin({
  name: 'welcome',
  requires: [jobsToken],
  setup({ routes, services }) {
    const jobs = services.get(jobsToken);
    routes.add({
      methods: ['POST'],
      path: '/welcome',
      access: publicAccess('documentation example'),
      handler: async () => {
        const { id } = await jobs.dispatch(welcome.with({ userId: '7' }));
        return Response.json({ id });
      },
    });
  },
});
```

`jobsToken` is the `Jobs` service, which a route module reads from its
context's `services`: `dispatch`, `dispatchByName`, `chain`,
`batch`, `batchStatus` and `batchFailures`. The transport opens with the first
dispatch or when a web or worker process starts. A dispatch after the app
closed is refused with `jobs.producer_closed`.

A job a row depends on is dispatched once the row is committed:

```ts
import { defineJob, dispatchAfterCommit, type CommitHooks, type Jobs } from '@jsails/jobs';
import { z } from 'zod';

const ProcessDelivery = defineJob({
  name: 'webhook.process',
  schema: z.object({ endpoint: z.string(), deliveryId: z.string() }),
  handle: () => undefined,
});

// Called in a transaction that inserted the delivery row.
export function enqueueDelivery(jobs: Jobs, tx: CommitHooks, deliveryId: string): void {
  dispatchAfterCommit(jobs, tx, ProcessDelivery.with({ endpoint: 'stripe', deliveryId }), {
    key: `wh:stripe:${deliveryId}`,
  });
}
```

It takes the `Tx` of `@jsails/database`, dispatches after the outermost commit,
and never after a rollback. The commit stands when the enqueue fails: the
failure goes to `onError`, or to a process warning
(`JSAILS_JOBS_AFTER_COMMIT`) that names the job alone. So treat the row as the
record and the dispatch as its fast path, and let a schedule sweep the rows
that still wait: a handler that leases its row before it works, and a sweep
that dispatches the rows with no lease or an expired one, process a delivery
once even when an enqueue was lost, a worker died, or a handler failed for
good before it took the lease. The sweep dispatches without a key: the
request's key (`wh:stripe:<id>`) holds for its whole window whatever became of
its job, so a sweep under it would be swallowed and the delivery left waiting
for a day. The lease alone makes the work happen once, and an extra dispatch
finds the row leased or processed and does nothing.

```ts
import { defineJob } from '@jsails/jobs';
import { z } from 'zod';

const ProcessDelivery = defineJob({
  name: 'webhook.process',
  schema: z.object({ endpoint: z.string(), deliveryId: z.string() }),
  handle: () => undefined,
});

// The ids of the delivery rows with no lease, or an expired one.
declare function waitingDeliveries(): Promise<readonly string[]>;

export const Sweep = defineJob({
  name: 'webhook.sweep',
  schema: z.null(),
  handle: async (_payload, { jobs }) => {
    for (const deliveryId of await waitingDeliveries()) {
      await jobs.dispatch(ProcessDelivery.with({ endpoint: 'stripe', deliveryId }));
    }
  },
});
```

### The worker

| Process | Roles | Transport |
| --- | --- | --- |
| `jsails dev`, `jsails serve --with worker` | web and worker | memory or shared |
| `jsails serve` | web | shared |
| `jsails work [--queue a,b]` | worker | shared |
| a command, a console, a test without the role | none | shared, to dispatch |

Over a transport that stays inside a process, `serve` and `work` are each
refused with `kernel.adapter_not_shared` before anything starts, and a dispatch
from a process that runs no worker with `jobs.adapter_not_shared`, instead of
enqueueing jobs nobody will run. Outside development and test an app without a
transport fails its start with `jobs.transport_missing`: set `VALKEY_URL`, list
the Valkey plugin, or name an `adapter`.

`jsails work` runs every worker unit of the app until SIGINT or SIGTERM, drains
under `shutdownTimeoutMs`, and aborts on a second signal. `--queue` narrows the
jobs worker to the queues named, which must be declared. It never changes the
stored schedules of a shared transport.

### Releases and schedules

Schedules are declared in code and stored by the transport:

```ts
// jsails.app.js
import { defineJob, jobs, schedule } from '@jsails/jobs';
import { z } from 'zod';

const digest = defineJob({ name: 'digest', schema: z.null(), handle: () => undefined });

export default {
  plugins: {
    use: [
      jobs({
        definitions: () => [digest],
        schedules: () => [schedule('digest', digest.with(null), { cron: '0 8 * * 1-5' })],
      }),
    ],
  },
};
```

Reconciling makes the stored set the declared one. It belongs to the release,
not to a worker: during a rollout workers of two releases run side by side, and
each would undo the other's set. The plugin contributes the release step
`jobs.schedules`; `jsails schedules:reconcile` runs it on its own, once per
release and again after a rollback, which restores the set the older release
declares. A schedule of a job the app does not register is refused with
`jobs.schedule_job`, and a set another app reconciled last with
`jobs.schedule_owner_mismatch` (`--adopt` takes it over). Over a process-local
transport no release can reach the schedules, so the worker reconciles them
when it starts.

### Jobs of a plugin

```ts
import { defineJob, schedule } from '@jsails/jobs';
import { definePlugin, lazy } from 'jsails/kernel';
import { z } from 'zod';

const sweep = defineJob({ name: 'webhook.sweep', schema: z.null(), handle: () => undefined });

export const webhook = definePlugin({
  name: 'webhook',
  jobs: lazy(async () => ({ default: [sweep] })),
  schedules: lazy(async () => ({
    default: [schedule('webhook.sweep', sweep.with(null), { everyMs: 60_000, overlap: true })],
  })),
  setup: () => undefined,
});
```

Every job and schedule a plugin contributes is named `<plugin>.` and a name
of its own (`jobs.contribution_name` otherwise), `<plugin>` being its id, or
its name for a plugin of the app config. A job name takes any plugin id or
name before that dot (`2fa.sync`, `@acme/mail.send`), and the kernel refuses
two plugins whose ids nest (`acme` and `acme.forms`), so no plugin's names lie
in another's namespace. Its code runs in the plugin's scope. A plugin from a
plugin source needs the `jobs.define` and `jobs.schedule` grants, and is
confined to its own work: its handlers' `ctx.jobs` dispatches and schedules
the jobs it declared alone (`jobs.unknown_job` for any other, even one of the
app named under its id), flow ids start with its id and a dot, the status of
any other flow reads as absent, and its idempotency and overlap keys are
stored under `jsails:plugin:<id>:`, where no key of the site or of another
plugin can lie.

### Commands

| Command | Does |
| --- | --- |
| `jsails work [--queue a,b]` | Run the worker role. |
| `jsails queue:dispatch <name> [--payload <json>]` | Enqueue one job by name. |
| `jsails queue:failed [--queue q] [--limit n] [--json]` | List the failed jobs. |
| `jsails queue:retry <id...> \| --all [--queue q] [--force]` | Retry failed jobs under their ids. |
| `jsails queue:forget <id...> \| --all [--queue q]` | Delete failed jobs. |
| `jsails queue:prune --older-than 30d` | Delete failed jobs older than a duration. |
| `jsails schedules [--json]` | List the stored schedules, with their next fire. |
| `jsails schedules:reconcile [--adopt]` | Make the stored schedules the declared ones. |
| `jsails schedules:pause <id...>`, `schedules:resume <id...>` | Change the pause flag, which reconciling keeps. |

They are the package's own commands, so they exist in an app that depends on
`@jsails/jobs`. Every one but `work` needs a shared transport; output names
ids, jobs, queues, codes and times, never a payload or an error message.
`queue:retry`, `queue:forget`, `schedules:pause` and `schedules:resume` exit 1
when one of the ids was not acted on.

Each is the default export of `@jsails/jobs/commands/<name>`, so a test can run
one in process with `runCommand` of `jsails/testing`:

```ts
import dispatch from '@jsails/jobs/commands/queue-dispatch';
import failed from '@jsails/jobs/commands/queue-failed';
import forget from '@jsails/jobs/commands/queue-forget';
import prune from '@jsails/jobs/commands/queue-prune';
import retry from '@jsails/jobs/commands/queue-retry';
import schedules from '@jsails/jobs/commands/schedules';
import pause from '@jsails/jobs/commands/schedules-pause';
import reconcile from '@jsails/jobs/commands/schedules-reconcile';
import resume from '@jsails/jobs/commands/schedules-resume';
import work from '@jsails/jobs/commands/work';

for (const command of [dispatch, failed, forget, prune, retry]) console.log(command.summary);
for (const command of [schedules, pause, reconcile, resume, work]) console.log(command.summary);
```

### Testing

`createFakeJobs()` from `@jsails/jobs/testing` is a `Jobs` dispatcher that
records and runs nothing. It is the real producer, so a payload the schema
refuses or an unknown option is refused as it is in the app:

```ts
import { defineJob } from '@jsails/jobs';
import { createFakeJobs } from '@jsails/jobs/testing';
import { z } from 'zod';

const Receipt = defineJob({
  name: 'receipt',
  schema: z.object({ orderId: z.number() }),
  handle: () => undefined,
});

const jobs = createFakeJobs();
await jobs.dispatch(Receipt.with({ orderId: 7 }));
jobs.assertDispatched(Receipt, (payload) => payload.orderId === 7);
jobs.assertNotDispatched(Receipt, (payload) => payload.orderId === 8);
```

`dispatched`, `chains` and `batches` hold what was recorded; the assertions are
`assertDispatched(job, match?, times?)`, `assertNotDispatched`,
`assertNothingDispatched`, `assertChained` and `assertBatched`; `clear()`
forgets everything. `createFakeJobs({ definitions })` refuses any other job and
answers `dispatchByName`. To run jobs, start a test app with the plugin: in the
test environment it works them in memory.

### The previous runtime

`jsails/jobs` (`jobsPlugin`, `ApplicationJob`, `jsails.runtime.js` and
`jsails.schedules.json`) still serves the queued delivery of
[Mail](/docs/mail#queued-delivery), the `mail: 'queue'` channel of
[Notifications](/docs/notifications#retries) and the
[admin jobs dashboard](/docs/admin#jobs-dashboard) until they move to
`@jsails/jobs`, and is removed with them. It has no commands any more, and
its `jobsPlugin` reads the same `jobs/` directory, so an app lists one of the
two: an app that uses any of those three replaces the `['@jsails/jobs', ...]`
entry of a server starter with `jobsPlugin`. Its names are imported from
`jsails/jobs`; none of them is a bare name. Write no new job on it otherwise.

## Typed definitions and calls

`defineJob` is the one definition form. A definition's only operation is
`with(payload, options?)`, which returns an inert, typed call; nothing runs
until a `Jobs` service dispatches it. The call's payload is typed by the
schema's input, the handler receives the schema's output, and there is no
generated register or ambient dispatcher.

```ts
import { defineJob, type Jobs } from '@jsails/jobs';
import { z } from 'zod';

async function renderReport(id: string, format: 'pdf' | 'csv', signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return `${id}.${format}`;
}

export const SendReport = defineJob({
  name: 'reports.send',
  schema: z.object({ reportId: z.string(), format: z.enum(['pdf', 'csv']).default('pdf') }),
  queue: 'reports',
  attempts: 5,
  backoff: { type: 'exponential', delayMs: 2_000 },
  key: (payload) => `report:${payload.reportId}`,
  async handle(payload, ctx) {
    await renderReport(payload.reportId, payload.format, ctx.signal);
  },
});

export async function requestReport(jobs: Jobs, reportId: string): Promise<void> {
  await jobs.dispatch(SendReport.with({ reportId }), { delayMs: 60_000, tags: ['reports'] });
}
```

A wrong payload, an unknown option, or a queue the app does not declare is a
compile error, and the same checks run again at dispatch for untyped callers:
`jobs.dispatchByName(name, payload)` validates the payload with the job's
schema at runtime. Dispatch options are `attempts`, `backoff`, `timeoutMs`,
`priority`, `delayMs` or `runAt` (at most one year ahead), `key`,
`keyWindowMs`, and `tags`; anything else is refused with a value-free
`unknown_option` error.

## Idempotency keys

A key deduplicates every dispatch of the same key on the same queue for its
window (`keyWindowMs`, one day by default), whatever happened to the first
job: running, completed, failed, or already evicted by retention. A duplicate
dispatch enqueues nothing and returns the first job's id with
`deduplicated: true`. So a dispatch that recovers lost work, such as a sweep's,
takes no key, or one of its own: under the first dispatch's key it would be
swallowed for the rest of the window. Any string of up to 512 characters is a
key, colons and non-ASCII text included, except one starting with `jsails:`,
which the framework keeps for its flows, its schedules and the keys of plugins
from plugin sources (an overlap key may not start with it either). A
definition's `key` function computes the key from the parsed payload; a
dispatch `key` overrides it.

## Declared queues

An app declares its queues once, each with its own concurrency and
retention. `default` is always present, so a definition without `queue`
always has a home; a definition whose queue is not declared is refused when
the job catalog is built.

```ts
import { createJobCatalog, defineJob, defineQueues, jobsNamespace } from '@jsails/jobs';
import { z } from 'zod';

const queues = defineQueues({
  mail: { concurrency: 10, retention: { failed: { age: '30d', count: 10_000 } } },
  reports: { concurrency: 2 },
});

const Welcome = defineJob({
  name: 'mail.welcome',
  schema: z.object({ userId: z.string() }),
  queue: 'mail',
  handle: () => undefined,
});

export const catalog = createJobCatalog({ queues, definitions: [Welcome] });
export const namespace = jobsNamespace('shop', 'production'); // 'shop:production'
```

Retention bounds settled jobs by `age` (`'500ms'`, `'30s'`, `'15m'`, `'1h'`,
`'7d'`, or milliseconds) and `count`, whichever is reached first; completed
jobs default to one hour or 1,000 jobs, failed jobs to seven days or 100,000.
The failed jobs a queue retains are its failed-job list. The namespace
`<app>:<environment>` keeps two apps, or two environments of one app, apart
on a shared transport.

## The envelope

A transport stores one framework-owned value per job, the envelope: the job
name, the payload exactly as dispatched, the resolved options, and metadata a
caller can never supply (the key and its window, tags, the serialized
execution context, the run time, the dispatch time). Every field is plain
JSON, so a payload holding a `Date`, a `Map`, `undefined` or a non-finite
number is refused at dispatch with `payload_not_json`; pass an ISO string or
a number instead and let the schema transform it in the handler. Dispatch
validates and stores a copy of the payload taken when it is called, so
changing the object afterwards changes nothing that was enqueued.

The execution context is captured at each dispatch from the ambient one
(`serializeContext()` from `jsails/context`): the request id, the trace, and
every propagating context key, the current tenant included. A context value
that cannot be encoded rejects the dispatch with its `context.*` code rather
than enqueueing a job that would run without it.

The envelope is versioned, and its decoder tells an envelope of a newer
version apart from a malformed one, so a worker of an older release can leave
the job for a newer worker instead of failing it, and a rolling deploy or a
rollback does not spend retries.

## The in-memory transport

`memoryJobs()` keeps every job in the process. It is the transport for
development and tests, and it holds the same contract a shared transport
does: windowed keys, attempt counting, retention, delays of any length, and
all four capabilities (`flows`, `failedJobs`, `schedules` and `leases`). Its
schedules fire while at least one of its workers runs, so a process that only
dispatches never fires one. Two hooks exist for tests: `redeliver(id)`
delivers a retained job again under the same id, as a shared transport does
after a lost lock, and `evictCompleted(queue)` evicts a queue's completed
jobs at once, as retention eventually would.
Delays, retry backoffs and release delays wait on `setLongTimeout` (a
repeating wait uses `setLongInterval`), which splits a wait into chunks a Node
timer can hold, so a 30-day delay fires once, after 30 days, instead of at
once. Because it is process-local, the memory transport
cannot serve a web process and a worker process that run apart.

```ts
import { setLongTimeout } from '@jsails/jobs';

const DAY_MS = 86_400_000;

const reminder = setLongTimeout(() => {
  console.log('thirty days later');
}, 30 * DAY_MS);

reminder.cancel();
```

## The Valkey transport

`valkeyJobs()` from `@jsails/jobs/valkey` is the shared transport: producers
and workers in any number of processes share one app environment's jobs on a
Valkey server, through BullMQ. `bullmq` is an optional peer, so install it
next to the package (`npm install bullmq`); importing the subpath loads
nothing, and building the adapter without BullMQ installed rejects with
`jobs.missing_dependency`.

```ts
import { createJobCatalog, createProducer, defineJob, defineQueues, jobsNamespace } from '@jsails/jobs';
import { valkeyJobs } from '@jsails/jobs/valkey';
import { createValkeyConnections } from 'jsails/plugin-sdk';
import { z } from 'zod';

const Welcome = defineJob({
  name: 'mail.welcome',
  schema: z.object({ userId: z.string() }),
  queue: 'mail',
  handle: () => undefined,
});

const queues = defineQueues({ mail: { concurrency: 10 } });
const catalog = createJobCatalog({ queues, definitions: [Welcome] });
const namespace = jobsNamespace('shop', 'production');
const connections = createValkeyConnections(process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379', {
  appPrefix: namespace,
  name: 'shop',
});

const adapter = await valkeyJobs({ connections })({ namespace, queues: queues.declarations });
export const jobs = createProducer({ catalog, adapter });
```

The options are checked when `valkeyJobs` is called, so a bad one fails at
assembly: `connections` (the app's Valkey provider; the plugin hands the
adapter the one under `valkeyToken`, else its own from `VALKEY_URL`, and an
adapter built without either rejects with `jobs.transport_missing`), `lockDurationMs` (how long a worker's lock on
a job lasts before it is renewed, 30 s by default), `maxStalledCount` (how
often a job may lose its worker, 1 by default), `scheduleSyncMs` (how often a
worker process looks for schedule changes made elsewhere, 5 s by default),
and `onError` (failures no caller awaits, value-free; a process warning by
default). Building the adapter loads BullMQ, takes the provider's `command`
connection for dispatches and scripts, and waits until every declared queue
is ready, so an unreachable server fails the app at assembly. Each worker
queue gets its own dedicated `queue`-role connection, closed with the
worker; the provider belongs to the app and is never closed by the adapter.
Every key lives under `<namespace>:jobs`.

It holds the contract the memory transport holds, with what a server-side
store adds:

- a key deduplicates on its queue for its window after the first job
  completed, failed or was evicted by retention;
- a worker renews its lock while a job runs; when a worker process dies, its
  jobs run again on another worker once their lock lapses, and a job that
  loses its worker more than `maxStalledCount` times fails for good with
  `jobs.job_stalled` (a chain step's catch fires, a batch child is counted
  failed) without running its handler again;
- what a final outcome writes besides settling the job (a chain's next step,
  a batch record, a fired catch) is written just before BullMQ settles it,
  while the lock is held; each of those writes is keyed or idempotent, so a
  crash between the two runs the job again and stores nothing twice;
- a batch that is not chunked stores every child in one transaction, or
  none: a failed enqueue leaves no child to run, and `batchStatus` does not
  report it until it is stored;
- chunked batches resume by id: a producer that dies while it enqueues a
  batch of up to 100,000 children (stored in chunks of 1,000) issues it
  again and no child runs twice; `batchStatus` costs one read at any size;
- a batch id issued again once its status expired (seven days after it
  settled) starts a new batch, whatever jobs of the earlier one the queues
  still keep;
- schedules fire in every process that runs a worker (a producer-only
  process never fires), each fire keyed, so two workers enqueue a slot once;
  a reconcile or a pause made elsewhere reaches a worker within
  `scheduleSyncMs`;
- `adapter.close()` stops every worker, one still starting included, and
  waits for every schedule fire already on its way before it closes the
  queues, so nothing it started reaches the server after it resolves.

Run Valkey with persistence (AOF) and `maxmemory-policy noeviction`, as
BullMQ requires: an evicted key is a lost job or a lost deduplication window.
The transport runs on one Valkey server (with replicas if you like); Valkey
Cluster is not supported.

## Custom transports

`defineJobsAdapter(reach, build)` makes the factory the `adapter` option
resolves: `build` receives the app's namespace, its declared queues and its
Valkey connections (when it has any), and returns a `JobsAdapter` of that
reach (`jobs.adapter_reach` otherwise). The reach is the factory's own, since
the app decides which processes may run apart before one of them builds an
adapter. The conformance suite of `@jsails/jobs/testing` holds an adapter to
the contract.

## The worker runtime

The plugin starts it; a program of its own can run the parts without an app.

`startRuntimeWorker` runs the jobs of a catalog over any adapter. The
processor it hands the adapter decodes the envelope, looks the job up,
restores the dispatcher's execution context, validates the payload again
with the worker's schema, runs the job's middleware and handler under the
attempt's abort signal, and reports exactly one outcome per attempt:

- `completed`, also when a handler resolves after its attempt was aborted
  (its effect happened, so running it again would duplicate it);
- `failed`, retryable or not, decided by the error's kind (`isRetryableKind`
  from `jsails/errors`): a refused payload, an unknown job or a malformed
  envelope fails for good, an unexpected error or a timeout is retried;
- `discarded`, when the job's `onError` returns `'discard'`;
- `released`, which spends no attempt: a shutdown, or a job this worker's
  release does not know yet (a newer envelope or context version, a name
  missing from its catalog, or a chain step or batch finalizer whose next
  step or callback names a queue missing from it, left before anything
  runs), released again after 500 ms doubling to 60 s, and failed with
  `jobs.unknown_job` (or `jobs.unknown_queue`) after ten releases.

A handler sees `ctx.actor` (`{ kind: 'system', reason: 'job:<name>' }`),
`ctx.requestId` and `ctx.trace` of the restored context (the attempt is a
child span of the dispatcher's trace), and `ctx.meta`, the envelope's
metadata without the raw context carrier.

A definition's `middleware` wraps its handler, the first entry outermost,
and the whole chain runs inside the attempt: its job stays held, under its
timeout and grace, until every part of the chain settled, also when a
middleware neither awaits nor returns `next()`. `next()` runs the rest of the
chain once and only while its middleware runs; a second call
(`jobs.middleware_next_reused`) or a later one, from a timer say
(`jobs.middleware_next_late`), runs nothing and fails the attempt. A failure
of the handler or of an inner middleware fails the attempt even when an
outer middleware resolves; a middleware may throw its own error instead, and
`onError` returning `'discard'` is how a job ends on a failure without a
retry.

```ts
import {
  createJobCatalog,
  createProducer,
  defineJob,
  defineQueues,
  MemoryJobsAdapter,
  startRuntimeWorker,
} from '@jsails/jobs';
import { z } from 'zod';

const Ping = defineJob({
  name: 'ping',
  schema: z.object({ at: z.string() }),
  timeoutMs: 10_000,
  handle: (payload, ctx) => {
    console.log(`ping ${payload.at} (attempt ${ctx.attempt})`);
  },
});

const catalog = createJobCatalog({ queues: defineQueues({}), definitions: [Ping] });
const adapter = new MemoryJobsAdapter({
  namespace: 'shop:development',
  queues: catalog.queues.declarations,
});
const jobs = createProducer({ catalog, adapter });
const worker = await startRuntimeWorker({ catalog, adapter, jobs, handlerGraceMs: 30_000 });

await jobs.dispatch(Ping.with({ at: new Date().toISOString() }));
await worker.drain({ deadlineMs: 25_000 });
jobs.close();
await adapter.close();
```

`drain()` stops fetching and waits for the attempts in flight, which can
still dispatch; with `deadlineMs` it aborts whatever still runs then.
`abort()` stops fetching, aborts every attempt, and waits at most
`abortCollectMs` (one second by default) for them to report: a cooperative
handler's job comes back released, its attempts unchanged. Both are bounded
and idempotent, and an `abort()` (or a poisoning) while a drain waits ends
that drain too, deadline or not, as soon as the abort returns.

An adapter never gives a job back while its handler still runs, so a job
never runs twice at once. A handler that ignores its abort signal for longer
than `handlerGraceMs` (30 s by default) after a timeout or a shutdown
poisons the worker: it stops fetching, releases its other attempts, and
calls `onPoisoned`. The default, `exitPoisonedProcess`, writes one line to
stderr and ends the process with exit code 75 (through the host's `SIGTERM`
handler when there is one), so its supervisor starts a fresh one; a shared
transport's lock then lapses and the stuck job is delivered again, once. A
host whose shutdown path then reports success (sets `process.exitCode` to 0
or calls `process.exit(0)`) still exits with 75; an exit code of its own that
signals a failure stands.

## Chains

`jobs.chain(steps, options?)` runs its steps one after another: each step is
enqueued once the one before it completed, or was discarded by its
`onError`. Every step, and the catch, is validated before the first one is
enqueued; a refused item rejects the call with `jobs.flow_item_refused`,
whose `item` is its index (steps first, then the catch) and whose cause is
the item's own error, and nothing is enqueued.

```ts
import { defineJob, type Jobs } from '@jsails/jobs';
import { z } from 'zod';

const Charge = defineJob({
  name: 'orders.charge',
  schema: z.object({ orderId: z.string() }),
  handle: () => undefined,
});
const Ship = defineJob({
  name: 'orders.ship',
  schema: z.object({ orderId: z.string() }),
  handle: () => undefined,
});
const Refund = defineJob({
  name: 'orders.refund',
  schema: z.object({ orderId: z.string() }),
  handle: () => undefined,
});

export async function fulfil(jobs: Jobs, orderId: string): Promise<string> {
  const handle = await jobs.chain([Charge.with({ orderId }), Ship.with({ orderId })], {
    id: `order-${orderId}`,
    catch: Refund.with({ orderId }),
  });
  return handle.chain;
}
```

The remaining steps travel in the step's envelope, so a chain survives a
producer restart and needs no transport capability. The worker builds the
next step itself, keyed `jsails:chain:<id>:<step>`, and the transport stores
it in the same operation that settles the step, so a step delivered twice
never forks the chain, a retried step continues it, and a step whose handler
completed is never failed because its next step could not be enqueued. A chain has 1 to 100 steps,
and its first envelope, which carries every later step, is at most 256 KiB
(`jobs.flow_too_large`). The chain id defaults to a random UUID.

A step that fails for good stops the chain and enqueues the catch once,
keyed `jsails:chain:<id>:catch`, in the same operation that records the
failure; its failed record is marked so. Retrying that record returns
`'not_retryable'` unless `force: true` is passed, and a forced retry
continues the chain without firing the catch again: every later step
carries the mark, however long after the first failure it fails. A step that
overlap control skipped stops the chain and fires no catch, unless its
definition says `onSkip: 'continue'`.

Chain steps, batch children and callbacks take the job options and `tags`
only: `delayMs`, `runAt`, `key` and `keyWindowMs` are refused with
`jobs.invalid_option`, because the worker builds these follow-ups and the
keys belong to the flow. Flow and schedule keys start with `jsails:`, a
prefix no dispatch key may use (`jobs.invalid_option`), so no job of the app
can take one and swallow a step, a child or a callback. A handler reads its place in a flow from
`ctx.meta.flow`: `{ kind: 'chain', id, step, remaining }` or
`{ kind: 'batch', id, index }`, never the other steps' payloads.

## Batches

`jobs.batch(items, options?)` enqueues its children together and, once every
child has a final outcome, runs `then` when none failed or `catch` when one
did, and then `finally`. Each callback runs once, keyed
`jsails:batch:<id>:<then|catch|finally>`, and lives in the transport, so it
still fires after the producer that started the batch is gone. The
finalizer hands its callbacks to the transport together, in the operation
that completes it, so a finalizer that failed enqueued none, and retrying
it, however late, enqueues each one once. `finally` is
enqueued after `then` or `catch` but does not wait for it to finish: work
that must follow `then` belongs in `then`. Batches need an adapter with the
`flows` capability (`jobs.capability_missing` otherwise).

```ts
import { defineJob, type Jobs } from '@jsails/jobs';
import { z } from 'zod';

const Resize = defineJob({
  name: 'images.resize',
  schema: z.object({ imageId: z.string() }),
  handle: () => undefined,
});
const Publish = defineJob({
  name: 'albums.publish',
  schema: z.object({ albumId: z.string() }),
  handle: () => undefined,
});
const Notify = defineJob({
  name: 'albums.notify',
  schema: z.object({ albumId: z.string() }),
  handle: () => undefined,
});

export async function processAlbum(jobs: Jobs, albumId: string, imageIds: string[]): Promise<void> {
  const batch = await jobs.batch(
    imageIds.map((imageId) => Resize.with({ imageId })),
    { id: `album-${albumId}`, then: Publish.with({ albumId }), finally: Notify.with({ albumId }) },
  );
  const status = await jobs.batchStatus(batch.id);
  console.log(`${status?.completed ?? 0} of ${batch.total} resized`);
  for (const failure of await jobs.batchFailures(batch.id, { limit: 10 })) {
    console.log(`image ${failure.index} failed: ${failure.error.code ?? failure.error.kind}`);
  }
}
```

A batch has 1 to 1,000 children, or up to 100,000 with `chunked: true`,
which lets the transport store them over several operations and therefore
needs an `id` (`jobs.invalid_flow` with rule `chunked_id`), so a call that
failed half-way can be issued again with the same id. Re-issuing an id with
the same number of children returns the first batch with
`deduplicated: true`; another number is `jobs.flow_conflict`, and so is a new
batch one of whose child keys another job holds. Every child is
validated before any is enqueued, and the callbacks are at most 256 KiB in
all. The callbacks run on the batch's `queue` (a declared queue, `default`
when omitted).

A discarded child counts as completed. A child's first final outcome is
recorded once: retrying it before the batch settled re-opens it, so the
batch waits for the retry; retrying it after the batch settled changes no
count and is counted in `retriedAfterSettlement`. `batchStatus(id)` returns
`total`, `completed`, `failed`, `skipped`, `pending`, `settled` and
`retriedAfterSettlement`, and stays readable for at least seven days after
the batch settled; `batchFailures(id, { limit })` lists the failed children
by index, at most 100 at a time.

## Overlap control

A definition's `overlap` keeps two runs with the same key from running at
once: a run whose key is held is `skipped` (reason `overlap`), spends no
attempt, and never advances a chain unless `onSkip: 'continue'`. The key is
the job name by default, a fixed string, or a function of the parsed
payload; the lease lasts `ttlMs` (1 s to 1 h, five minutes by default) and is
renewed every third of it while the attempt runs, then released before a
chain's next step is enqueued. A renewal that fails is tried again at the
next third: the lease counts as lost only when the store refuses a renewal,
or when none succeeded within `ttlMs` of the last request it confirmed.

```ts
import { defineJob } from '@jsails/jobs';
import { z } from 'zod';

export const SyncTenant = defineJob({
  name: 'tenants.sync',
  schema: z.object({ tenantId: z.string() }),
  overlap: { key: (payload) => `tenant:${payload.tenantId}`, ttlMs: 60_000 },
  onSkip: 'continue',
  handle: () => undefined,
});
```

Overlap needs an adapter with the `leases` capability: `createProducer` and
`startRuntimeWorker` refuse a catalog with an overlap job otherwise
(`jobs.capability_missing`). A lease store that cannot be reached fails the
attempt retryably with `jobs.overlap_unavailable`; a lease lost while the
handler runs aborts its signal with `jobs.overlap_lost`, with the same grace
as a timeout. Overlap is a scheduling guard, not a lock: a handler whose
writes must never interleave also guards them in its own database.

## Failed jobs

A job that failed for good stays in its transport's failed set, within the
queue's failed retention, and the adapter's `failedJobs` capability reads and
changes it. `list({ queue, limit, before })` is newest first (50 by default,
at most 1,000), and the next page starts `before` the `failedAt` and `id` of
the last entry, a cursor that still works once that job is pruned. `retry`
moves a failed job back to waiting, with the same id, envelope and a fresh
attempt count, in one atomic operation, and answers `'retried'`,
`'not_found'`, `'not_failed'` or `'not_retryable'` (a chain step whose catch
fired, without `force`).

```ts
import type { JobsAdapter } from '@jsails/jobs';

export async function retryMailFailures(adapter: JobsAdapter): Promise<number> {
  const failed = adapter.capabilities.failedJobs;
  if (failed === undefined) return 0;
  let retried = 0;
  for (const job of await failed.list({ queue: 'mail', limit: 100 })) {
    if ((await failed.retry(job.id)) === 'retried') retried += 1;
  }
  await failed.prune({ olderThanMs: 30 * 86_400_000 });
  return retried;
}
```

`get(id)` reads one, `remove(id)` deletes one, and `prune({ olderThanMs })`
deletes those that failed before then. A definition with
`onFinalFailure: 'drop'` keeps no failed record at all: the transport deletes
the job in the same operation that settles it, for a payload that must not
linger.

## Schedules

`schedule(id, call, options)` declares one recurring job, and
`reconcileSchedules(adapter, schedules, { app, by })` makes the transport's
stored schedules match the declared ones: it validates every schedule first,
then stores the new and changed ones and removes the ones no longer
declared in one compare-and-set on the stored set, and answers which ids it
`upserted`, `pruned` and left `unchanged`. Schedules need the `schedules` capability, and the `leases`
capability when one has overlap control.

```ts
import { defineJob, reconcileSchedules, schedule, type JobsAdapter } from '@jsails/jobs';
import { z } from 'zod';

const Digest = defineJob({
  name: 'mail.digest',
  schema: z.object({ period: z.string() }),
  handle: () => undefined,
});
const Cleanup = defineJob({
  name: 'storage.cleanup',
  schema: z.null(),
  handle: () => undefined,
});

const schedules = [
  schedule('daily-digest', Digest.with({ period: 'day' }), {
    cron: '0 8 * * 1-5',
    timezone: 'Europe/Paris',
  }),
  schedule('cleanup', Cleanup.with(null), { everyMs: 15 * 60_000, overlap: true }),
];

export async function syncSchedules(adapter: JobsAdapter): Promise<void> {
  const result = await reconcileSchedules(adapter, schedules, { app: 'shop', by: 'deploy' });
  console.log(`stored ${result.upserted.length}, removed ${result.pruned.length}`);
}
```

An app has at most 1,000 schedules, each with exactly one of `everyMs` (1 s
to one year) and `cron`. The transport fires each one, enqueueing a fresh job
keyed `jsails:schedule:<id>:<fire time>`, so two firing processes still
fire it once; a fire carries no execution context of the deploy that reconciled. An
`everyMs` schedule fires every interval after it was first stored, or after
its interval last changed; a reconcile that changes nothing keeps its
rhythm. Fire times missed while nothing fired come as one fire when firing
resumes.

`pauseSchedules(adapter, ids)` and `resumeSchedules(adapter, ids)` change
the stored pause flag, which no reconcile resets, so a schedule an operator
paused stays paused across releases; resuming skips the fire times missed
while it was paused. Each reconcile records the app and `by` that ran it;
a reconcile by another app is refused with `jobs.schedule_owner_mismatch`
unless `adopt: true` is passed, the deliberate path after an app rename. A
reconcile that raced another one finds the stored set changed, applies
nothing, and reads it again, so two apps deploying into one namespace at
once never overwrite each other unnoticed; one that loses five such races
in a row gives up with `jobs.schedule_conflict`.

### Cron patterns and time zones

A cron pattern has the five classic fields (minute, hour, day of month,
month, day of week) with an optional leading seconds field, month and day
names, ranges, steps, lists, `?` in either day field, and the lower-case
aliases (`@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly`,
`@weekdays` and the rest). The `L`,
`W`, `#` and `H` extensions are refused (rule `cron_extension`), and so is a
pattern that restricts both the day of month and the day of week (rule
`cron_day_conflict`), because that is where cron implementations disagree; a
pattern that would not fire within eight years is refused too (rule
`cron_never`). Errors never echo the pattern.

A cron schedule fires on the occurrences after it was stored, in its
`timezone`, an IANA name (`UTC` by default; refused on an `everyMs`
schedule). A wall time that a daylight-saving change skips fires when the
gap ends, and one that occurs twice fires once, at its first occurrence;
an elapsed cadence that ignores the clock belongs in `everyMs`.
`CRON_FIRE_CASES` from `@jsails/jobs/testing` lists the fire times every
transport must agree on.

## Commands as jobs

The unit of the scheduler is a job, not a CLI command, since a worker has no
terminal and no prompts. `defineCommandJob` is the explicit bridge:

```ts
import { defineCommandJob } from '@jsails/jobs';
import { defineCommand } from 'jsails/kernel';

// The command `jsails reports` runs, usually imported from commands/reports.ts.
const reportsCommand = defineCommand({
  summary: 'Rebuild the nightly reports',
  options: { force: { type: 'boolean', summary: 'Rebuild reports that are current' } },
  needs: 'environment',
  run(context) {
    context.stdout(context.values.force === true ? 'rebuilding all' : 'rebuilding stale');
  },
});

export default defineCommandJob(reportsCommand, { name: 'reports', args: ['--force'] });
```

The command must need only the environment, runs without interaction, and its
output goes to the worker's unless `stdout` and `stderr` are given. A command
that throws fails the attempt with `jobs.command_threw`, one that exits
non-zero with `jobs.command_exit`. The payload is `{ args?: string[] }`; its
`args` override the fixed ones.

## Failures and signals

A failed attempt is stored as a value-free summary: the error's `code` (for
a framework error), its `kind`, its class name, and the stack frames
without the message line. The message, the cause, and the payload are not
stored, because that is where personal data and secrets end up; a worker
started with `storeErrorMessages: true` also keeps each error's message, up
to 1,000 characters. The summaries are what the `failedJobs` capability
lists.

Given a `signals` bus, the worker emits one signal per settled attempt:
`jobCompleted` (`discarded` holds the summary of a discarded failure),
`jobSkipped`, `jobReleased` (with its reason and delay), and `jobFailed`
(with the summary, `retryable`, and `final` for the last attempt, plus
`failedJob`, the `id` and `queue` of the record a final failure left in the
failed set, absent when `onFinalFailure: 'drop'` kept none or the queue's
failed retention evicted it at once). An
observer's error stays with the bus; a bus that throws surfaces as an
uncaught exception rather than being dropped.

## Errors

Every failure of the package is a `jobs.*` code of `JobsErrors`, with a
message built from declared values only. `JobsErrors.is(error, code)` tests
one:

| Code | Kind | Raised when |
| --- | --- | --- |
| `jobs.invalid_definition` | internal | a definition is malformed, or its name starts with the reserved `jsails.`; `rule` names the check |
| `jobs.duplicate_job` | internal | two definitions share a name |
| `jobs.undeclared_queue` | internal | a definition names a queue the app does not declare |
| `jobs.unknown_option` | invalid | an option object has a field that is not an option |
| `jobs.invalid_option` | invalid | a dispatch option is invalid; `option` names it |
| `jobs.unknown_job` | not_found | no definition has the name, or a skewed job ran out of releases |
| `jobs.invalid_payload` | invalid | the job's schema refuses the payload |
| `jobs.payload_not_json` | invalid | the payload is not plain JSON |
| `jobs.context_not_json` | internal | the serialized context is not plain JSON |
| `jobs.invalid_envelope` | invalid | a stored value is not a valid envelope |
| `jobs.producer_closed` | unavailable | a dispatch after the producer closed |
| `jobs.invalid_queue` | internal | a queue declaration is malformed; `rule` names the check |
| `jobs.invalid_namespace` | internal | an app or environment name could break the namespace |
| `jobs.invalid_delay` | internal | a long timer's delay is not a non-negative safe integer |
| `jobs.command_threw` | internal | a command job's command threw (its error is the cause) |
| `jobs.command_exit` | internal | a command job's command exited non-zero |
| `jobs.unknown_queue` | internal | an adapter is asked about a queue it was not given |
| `jobs.adapter_closed` | unavailable | an adapter is used after it closed |
| `jobs.invalid_worker` | internal | a worker option is invalid; `option` names it |
| `jobs.worker_aborted` | aborted | the reason of an attempt's signal on shutdown |
| `jobs.attempt_timeout` | timeout | the reason of an attempt's signal past its `timeoutMs` |
| `jobs.processor_broke_contract` | internal | a processor returned something that is not an outcome |
| `jobs.middleware_next_reused` | internal | a middleware called `next` twice |
| `jobs.middleware_next_late` | internal | a middleware called `next` after it settled |
| `jobs.capability_missing` | internal | the adapter lacks the capability a feature needs; `capability` names it |
| `jobs.invalid_flow` | invalid | a chain or batch is malformed; `rule` names the check |
| `jobs.flow_too_large` | too_large | a chain's first envelope or a batch's callbacks exceed 256 KiB |
| `jobs.flow_item_refused` | invalid | an item of a chain or batch was refused; `item` is its index, the cause its error |
| `jobs.flow_conflict` | conflict | a batch id is re-issued with another number of children, or a child's key is taken |
| `jobs.flow_missing` | not_found | the batch record a finalizer needs is gone |
| `jobs.overlap_unavailable` | unavailable | the lease store could not be reached |
| `jobs.overlap_lost` | unavailable | the reason of an attempt's signal when its overlap lease was lost |
| `jobs.invalid_schedule` | internal | a schedule is malformed; `rule` names the check |
| `jobs.duplicate_schedule` | internal | two schedules share an id |
| `jobs.schedule_owner_mismatch` | conflict | another app reconciled the namespace's schedules last |
| `jobs.schedule_conflict` | conflict | other reconciles changed the stored schedules before each of five applies |
| `jobs.missing_dependency` | internal | the Valkey transport is built without `bullmq` installed |
| `jobs.transport_failed` | unavailable | the Valkey server did not complete an operation (the transport error is the cause) |
| `jobs.transport_missing` | unavailable | an app with jobs has no transport outside development and test |
| `jobs.adapter_not_shared` | unavailable | a dispatch, or a command, over a process-local transport in a process without the worker |
| `jobs.adapter_reach` | internal | an adapter has another reach than its factory declares |
| `jobs.invalid_job_module` | internal | a module of `jobs/` does not export a definition; `file` names it |
| `jobs.contribution_name` | internal | a plugin contributes a job or a schedule under a name that is not its own |
| `jobs.schedule_job` | internal | a schedule runs a job the app does not register, or not its plugin's own |
| `jobs.attempt_failed` | internal | the marker a Valkey job keeps for an attempt that failed and will run again |
| `jobs.job_stalled` | unavailable | a Valkey job lost its worker more often than `maxStalledCount` allows |

## Next steps

- [Testing](/docs/testing) — the in-process `createTestApp` surface and the native
  `node:test` suite.
- [CLI](/docs/cli) — `serve`, `dev` and how a package's commands are found.
