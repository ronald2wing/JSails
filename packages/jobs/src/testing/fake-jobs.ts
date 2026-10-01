/**
 * `createFakeJobs()`: a `Jobs` dispatcher for tests that records what is
 * dispatched and runs nothing.
 *
 * It is the real producer over a transport that only writes down what it is
 * handed, so a payload the schema refuses, an unknown option, a key or a flow
 * out of bounds is refused here exactly as it is in the app. Idempotency keys
 * deduplicate per queue, without a window.
 *
 * ```ts
 * const jobs = createFakeJobs();
 * await placeOrder({ jobs }, cart);
 * jobs.assertDispatched(SendReceipt, (payload) => payload.orderId === 7);
 * ```
 */

import { AssertionError } from 'node:assert';

import type { z } from 'jsails/zod';

import type { JobEnvelope, JobHandle, JobsAdapter, QueueDeclaration } from '../contract/index.js';
import {
  createProducer,
  type JobCall,
  type JobCatalog,
  type JobDefinition,
  type Jobs,
} from '../definition/index.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import { DEFAULT_QUEUE, DEFAULT_RETENTION, type QueueSet } from '../queues/queue-set.js';

/**
 * One recorded call of a job: a dispatch, a chain step, or a batch item.
 *
 * @public
 */
export interface RecordedCall {
  readonly name: string;
  readonly queue: string;
  /** The payload as the transport stores it: the schema's input, as plain JSON. */
  readonly payload: unknown;
  readonly tags: readonly string[];
}

/**
 * One recorded dispatch.
 *
 * @public
 */
export interface RecordedDispatch extends RecordedCall {
  readonly id: string;
  readonly key: string | undefined;
  /** When the job may run, for a delayed one. */
  readonly runAt: Date | undefined;
  /** Whether its key was taken, so that nothing was enqueued. */
  readonly deduplicated: boolean;
}

/**
 * One recorded chain.
 *
 * @public
 */
export interface RecordedChain {
  readonly id: string;
  readonly steps: readonly RecordedCall[];
  readonly catch: RecordedCall | undefined;
}

/**
 * One recorded batch.
 *
 * @public
 */
export interface RecordedBatch {
  readonly id: string;
  readonly items: readonly RecordedCall[];
  readonly then: RecordedCall | undefined;
  readonly catch: RecordedCall | undefined;
  readonly finally: RecordedCall | undefined;
}

/**
 * Decides whether a recorded payload is the expected one.
 *
 * @public
 */
export type PayloadMatch<S extends z.ZodType> = (payload: z.input<S>) => boolean;

/**
 * Options of {@link createFakeJobs}.
 *
 * @public
 */
export interface FakeJobsOptions {
  /**
   * The app's jobs. Any other is then refused as unknown, and
   * `dispatchByName` finds them; without it every definition is accepted.
   */
  readonly definitions?: readonly JobDefinition[];
}

/**
 * A `Jobs` dispatcher that records.
 *
 * @public
 */
export interface FakeJobs extends Jobs {
  /** Every dispatch, in order. */
  readonly dispatched: readonly RecordedDispatch[];
  /** Every chain, in order. */
  readonly chains: readonly RecordedChain[];
  /** Every batch, in order. */
  readonly batches: readonly RecordedBatch[];
  /** Fail unless `job` was dispatched (`times` times, when given) with a payload `match` accepts. */
  assertDispatched<S extends z.ZodType>(
    job: JobDefinition<string, S>,
    match?: PayloadMatch<S>,
    times?: number,
  ): void;
  /** Fail when `job` was dispatched with a payload `match` accepts. */
  assertNotDispatched<S extends z.ZodType>(
    job: JobDefinition<string, S>,
    match?: PayloadMatch<S>,
  ): void;
  /** Fail when anything was dispatched, chained or batched. */
  assertNothingDispatched(): void;
  /** Fail unless one chain ran exactly these jobs in this order. */
  assertChained(jobs: readonly JobDefinition[]): void;
  /** Fail unless one batch held exactly these jobs, in any order. */
  assertBatched(jobs: readonly JobDefinition[]): void;
  /** Forget everything recorded, the idempotency keys included. */
  clear(): void;
}

function fail(message: string): never {
  throw new AssertionError({ message, stackStartFn: fail });
}

/** A queue set that declares every queue: which queues an app has is not what a fake tests. */
const ANY_QUEUE: QueueSet = Object.freeze({
  names: Object.freeze([DEFAULT_QUEUE]),
  declarations: Object.freeze([]),
  has: (_name: string): _name is string => true,
  get: (name: string): QueueDeclaration => ({
    name,
    concurrency: 1,
    retention: DEFAULT_RETENTION,
  }),
});

interface StoredCall {
  readonly name: string;
  readonly payload: unknown;
  readonly tags?: readonly string[];
}

function recorded(queue: string, call: StoredCall): RecordedCall {
  return Object.freeze({
    name: call.name,
    queue,
    payload: call.payload,
    tags: Object.freeze([...(call.tags ?? [])]),
  });
}

function fromEnvelope(queue: string, envelope: JobEnvelope): RecordedCall {
  const { tags } = envelope.meta;
  return recorded(queue, {
    name: envelope.name,
    payload: envelope.payload,
    ...(tags === undefined ? {} : { tags }),
  });
}

function fromStep(step: (StoredCall & { readonly queue: string }) | undefined) {
  return step === undefined ? undefined : recorded(step.queue, step);
}

function names(calls: readonly { readonly name: string }[]): readonly string[] {
  return calls.map((call) => call.name);
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/**
 * A recording {@link Jobs} dispatcher.
 *
 * @public
 */
export function createFakeJobs(options: FakeJobsOptions = {}): FakeJobs {
  const dispatched: RecordedDispatch[] = [];
  const chains: RecordedChain[] = [];
  const batches: RecordedBatch[] = [];
  const keys = new Map<string, string>();
  const known = new Map<string, JobDefinition>(
    (options.definitions ?? []).map((definition) => [definition.name, definition]),
  );
  let ids = 0;

  const store = (queue: string, envelope: JobEnvelope): JobHandle => {
    const { key } = envelope.meta;
    const slot = key === undefined ? undefined : `${queue}\n${key}`;
    const taken = slot === undefined ? undefined : keys.get(slot);
    if (taken !== undefined) return { id: taken, deduplicated: true };
    ids += 1;
    const id = `fake-${ids}`;
    if (slot !== undefined) keys.set(slot, id);
    return { id, deduplicated: false };
  };

  const adapter: JobsAdapter = {
    name: 'fake',
    reach: 'process',
    capabilities: {
      flows: {
        enqueueBatch: (batch) => {
          const repeated = batches.some((entry) => entry.id === batch.id);
          if (!repeated) {
            const payload = batch.finalizer.envelope.payload as Partial<
              Record<'then' | 'catch' | 'finally', StoredCall & { readonly queue: string }>
            >;
            batches.push(
              Object.freeze({
                id: batch.id,
                items: Object.freeze(
                  batch.children.map((child) => fromEnvelope(child.queue, child.envelope)),
                ),
                then: fromStep(payload.then),
                catch: fromStep(payload.catch),
                finally: fromStep(payload.finally),
              }),
            );
          }
          return Promise.resolve({ deduplicated: repeated });
        },
        batchStatus: (id) => {
          const batch = batches.find((entry) => entry.id === id);
          return Promise.resolve(
            batch === undefined
              ? undefined
              : {
                  total: batch.items.length,
                  completed: 0,
                  failed: 0,
                  skipped: 0,
                  pending: batch.items.length,
                  settled: false,
                  retriedAfterSettlement: 0,
                },
          );
        },
        childFailures: () => Promise.resolve(Object.freeze([])),
      },
      // A definition with overlap control is dispatched like any other: its
      // lease is the worker's to take, and nothing here works.
      leases: {
        acquire: () => Promise.resolve(undefined),
        renew: () => Promise.resolve(false),
        release: () => Promise.resolve(false),
      },
    },
    enqueue: (queue, envelope) => {
      const handle = store(queue, envelope);
      const { flow, key, runAt } = envelope.meta;
      if (flow?.kind === 'chain') {
        if (!handle.deduplicated) {
          chains.push(
            Object.freeze({
              id: flow.id,
              steps: Object.freeze([
                fromEnvelope(queue, envelope),
                ...flow.next.map((step) => recorded(step.queue, step)),
              ]),
              catch: fromStep(flow.catch),
            }),
          );
        }
        return Promise.resolve(handle);
      }
      dispatched.push(
        Object.freeze({
          ...fromEnvelope(queue, envelope),
          id: handle.id,
          key,
          runAt: runAt === undefined ? undefined : new Date(runAt),
          deduplicated: handle.deduplicated,
        }),
      );
      return Promise.resolve(handle);
    },
    startWorker: () => Promise.reject(new JobsErrors.Error('adapter_not_shared')),
    close: () => Promise.resolve(),
  };

  const catalog: JobCatalog = Object.freeze({
    queues: ANY_QUEUE,
    definitions: Object.freeze([...known.values()]),
    get: (name: string) => known.get(name),
  });
  const producer = createProducer({ catalog, adapter });

  /** Register a call's definition under its name, the first one to use it. */
  const learn = (calls: readonly (JobCall | undefined)[]): void => {
    if (options.definitions !== undefined) return;
    for (const call of calls) {
      const definition = call?.definition;
      if (definition !== undefined && !known.has(definition.name)) {
        known.set(definition.name, definition);
      }
    }
  };

  const matching = <S extends z.ZodType>(
    job: JobDefinition<string, S>,
    match: PayloadMatch<S> | undefined,
  ): number =>
    dispatched.filter(
      (entry) =>
        !entry.deduplicated &&
        entry.name === job.name &&
        (match === undefined || match(entry.payload as z.input<S>)),
    ).length;

  return Object.freeze<FakeJobs>({
    get dispatched() {
      return Object.freeze([...dispatched]);
    },
    get chains() {
      return Object.freeze([...chains]);
    },
    get batches() {
      return Object.freeze([...batches]);
    },
    dispatch(call, dispatchOptions) {
      learn([call]);
      return producer.dispatch(call, dispatchOptions);
    },
    dispatchByName: (name, payload, dispatchOptions) =>
      producer.dispatchByName(name, payload, dispatchOptions),
    chain(steps, chainOptions) {
      learn([...steps, chainOptions?.catch]);
      return producer.chain(steps, chainOptions);
    },
    batch(items, batchOptions) {
      learn([...items, batchOptions?.then, batchOptions?.catch, batchOptions?.finally]);
      return producer.batch(items, batchOptions);
    },
    batchStatus: (id) => producer.batchStatus(id),
    batchFailures: (id, failureOptions) => producer.batchFailures(id, failureOptions),
    assertDispatched(job, match, times) {
      const count = matching(job, match);
      if (times === undefined ? count > 0 : count === times) return;
      fail(
        `expected ${job.name} to be dispatched${times === undefined ? '' : ` ${times} time(s)`}` +
          `${match === undefined ? '' : ' with a matching payload'}, found ${count}`,
      );
    },
    assertNotDispatched(job, match) {
      const count = matching(job, match);
      if (count > 0) fail(`expected ${job.name} not to be dispatched, found ${count}`);
    },
    assertNothingDispatched() {
      const found = [
        ...names(dispatched),
        ...chains.flatMap((chain) => names(chain.steps)),
        ...batches.flatMap((batch) => names(batch.items)),
      ];
      if (found.length > 0) fail(`expected nothing to be dispatched, found ${found.join(', ')}`);
    },
    assertChained(jobs) {
      const expected = names(jobs);
      if (chains.some((chain) => sameList(names(chain.steps), expected))) return;
      fail(`expected a chain of ${expected.join(', ')}, found ${chains.length} other chain(s)`);
    },
    assertBatched(jobs) {
      const expected = [...names(jobs)].sort();
      if (batches.some((batch) => sameList([...names(batch.items)].sort(), expected))) return;
      fail(`expected a batch of ${expected.join(', ')}, found ${batches.length} other batch(es)`);
    },
    clear() {
      dispatched.length = 0;
      chains.length = 0;
      batches.length = 0;
      keys.clear();
    },
  });
}
