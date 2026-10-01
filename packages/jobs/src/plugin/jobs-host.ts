/**
 * The jobs of one running application: the catalog, the transport, the
 * producer and the worker, opened on first use and closed once.
 *
 * The plugin's setup builds the host and opens nothing. The producer unit
 * opens it when a web or worker process starts; a console or a command opens
 * it with its first dispatch. Opening runs in the async context of the setup,
 * so a transport built during a request does not keep that request's context
 * for its own timers and sockets.
 *
 * A dispatch is refused where its job could never run: on a transport that
 * stays inside one process, in a process that runs no worker.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { createLazyResource, type LazyResource, type ValkeyConnections } from 'jsails/plugin-sdk';
import type { SignalBus } from 'jsails/signals';

import type { JobsAdapter, JobsAdapterFactory } from '../contract/index.js';
import {
  createProducer,
  type JobCatalog,
  type JobProducer,
  type Jobs,
  type JobScopes,
} from '../definition/index.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import { startRuntimeWorker, type RuntimeWorker } from '../runtime/index.js';
import {
  reconcileSchedules,
  type ReconcileResult,
  type ScheduleDefinition,
} from '../schedules/index.js';
import { loadJobs, type JobSourcesInput, type LoadedJobs } from './job-sources.js';
import type { JobsPluginOptions } from './options.js';

/** What this package's commands and release step read of the plugin. */
export interface JobsHost {
  readonly reach: JobsAdapter['reach'];
  /** The transport, refused when it keeps its jobs in another process than this one. */
  sharedAdapter(): Promise<JobsAdapter>;
  /** Make the declared schedules the stored set. */
  reconcile(options: { readonly by: string; readonly adopt?: boolean }): Promise<ReconcileResult>;
  /**
   * Work only `queues` once the worker unit starts.
   *
   * @throws `jobs.invalid_worker` naming `queues` for one that is not declared.
   */
  workOnly(queues: readonly string[]): void;
}

/** What a host is built from. */
export interface JobsHostInput extends JobSourcesInput {
  readonly app: string;
  readonly namespace: string;
  readonly adapter: () => Promise<JobsAdapterFactory>;
  readonly reach: JobsAdapter['reach'];
  /** Whether the app can have any job or schedule. */
  readonly active: boolean;
  /** Whether this process runs a worker. */
  readonly worker: boolean;
  /** The app's Valkey connections, asked for when a shared transport is built. */
  readonly valkey: () => ValkeyConnections | undefined;
  readonly signals: SignalBus | undefined;
  readonly runtime: Pick<
    JobsPluginOptions,
    'storeErrorMessages' | 'handlerGraceMs' | 'shutdownTimeoutMs'
  >;
}

/** The opened parts. */
interface OpenJobs {
  readonly catalog: JobCatalog;
  readonly schedules: readonly ScheduleDefinition[];
  readonly adapter: JobsAdapter;
  readonly producer: JobProducer;
  readonly scopes: JobScopes;
}

const NOTHING_RECONCILED: ReconcileResult = Object.freeze({
  upserted: Object.freeze([]),
  pruned: Object.freeze([]),
  unchanged: Object.freeze([]),
});

/** The host of one application's jobs. */
export class JobsRuntimeHost implements JobsHost {
  readonly #input: JobsHostInput;
  readonly #loaded: LazyResource<LoadedJobs>;
  readonly #opened: LazyResource<OpenJobs>;
  readonly #jobs: Jobs;
  #queues: readonly string[] | undefined;
  #worker: RuntimeWorker | undefined;
  #producer: JobProducer | undefined;
  #producerClosed = false;

  constructor(input: JobsHostInput) {
    this.#input = input;
    const inSetupContext = AsyncLocalStorage.snapshot();
    this.#loaded = createLazyResource<LoadedJobs>({
      create: () => inSetupContext(() => loadJobs(input)),
      close: () => undefined,
    });
    this.#opened = createLazyResource<OpenJobs>({
      create: () => inSetupContext(() => this.#open()),
      close: ({ adapter }) => this.#closeAdapter(adapter),
    });
    this.#jobs = this.#facade();
  }

  get reach(): JobsAdapter['reach'] {
    return this.#input.reach;
  }

  /** The dispatcher the plugin provides: opens the host on first use. */
  get jobs(): Jobs {
    return this.#jobs;
  }

  async sharedAdapter(): Promise<JobsAdapter> {
    if (this.#input.reach === 'process') throw new JobsErrors.Error('adapter_not_shared');
    return (await this.#opened.get()).adapter;
  }

  workOnly(queues: readonly string[]): void {
    if (!queues.every((queue) => this.#input.queues.has(queue))) {
      throw new JobsErrors.Error('invalid_worker', { option: 'queues' });
    }
    this.#queues = Object.freeze([...queues]);
  }

  async reconcile(options: {
    readonly by: string;
    readonly adopt?: boolean;
  }): Promise<ReconcileResult> {
    let opened: OpenJobs;
    try {
      opened = await this.#opened.get();
    } catch (error) {
      // An app that declares no job needs no transport, and one it never
      // configured holds no schedule of an older release either.
      const unconfigured =
        JobsErrors.is(error, 'transport_missing') || JobsErrors.is(error, 'missing_dependency');
      if (!this.#input.active && unconfigured) return NOTHING_RECONCILED;
      throw error;
    }
    if (opened.adapter.capabilities.schedules === undefined && opened.schedules.length === 0) {
      return NOTHING_RECONCILED;
    }
    return reconcileSchedules(opened.adapter, opened.schedules, {
      app: this.#input.app,
      by: options.by,
      adopt: options.adopt === true,
      scopes: opened.scopes,
    });
  }

  /** Open the transport: the producer unit's start. */
  async start(): Promise<void> {
    await this.#opened.get();
  }

  /** Refuse further dispatches: the producer unit's drain. */
  closeProducer(): void {
    this.#producerClosed = true;
    this.#producer?.close();
  }

  /**
   * Start the worker. On a transport inside this process the schedules are
   * reconciled first, since no release step can reach it; a shared one is
   * reconciled by the release alone, so a worker of an older release never
   * takes a newer one's schedules away.
   */
  async startWorker(): Promise<void> {
    const { catalog, adapter, scopes } = await this.#opened.get();
    if (this.#input.reach === 'process') await this.reconcile({ by: 'worker' });
    const { storeErrorMessages, handlerGraceMs } = this.#input.runtime;
    const { signals } = this.#input;
    this.#worker = await startRuntimeWorker({
      catalog,
      adapter,
      jobs: this.#jobs,
      scopes,
      ...(this.#queues === undefined ? {} : { queues: this.#queues }),
      ...(storeErrorMessages === undefined ? {} : { storeErrorMessages }),
      ...(handlerGraceMs === undefined ? {} : { handlerGraceMs }),
      ...(signals === undefined ? {} : { signals }),
    });
  }

  async drainWorker(): Promise<void> {
    const deadlineMs = this.#input.runtime.shutdownTimeoutMs;
    await this.#worker?.drain(deadlineMs === undefined ? {} : { deadlineMs });
  }

  async abortWorker(): Promise<void> {
    await this.#worker?.abort();
  }

  /**
   * Close the transport; resolves whether it closed. One whose worker still
   * holds an attempt stays open: closing it would wait for code that does not
   * end, and the process is about to exit.
   */
  async close(): Promise<boolean> {
    this.closeProducer();
    await this.#opened.close();
    await this.#loaded.close();
    return (this.#worker?.held ?? 0) === 0;
  }

  async #closeAdapter(adapter: JobsAdapter): Promise<void> {
    if ((this.#worker?.held ?? 0) > 0) return;
    await adapter.close();
  }

  async #open(): Promise<OpenJobs> {
    const input = this.#input;
    const loaded = await this.#loaded.get();
    const factory = await input.adapter();
    const valkey = input.reach === 'shared' ? input.valkey() : undefined;
    const adapter = await factory({
      namespace: input.namespace,
      queues: input.queues.declarations,
      ...(valkey === undefined ? {} : { valkey }),
    });
    try {
      if (adapter.reach !== input.reach) throw new JobsErrors.Error('adapter_reach');
      const scopes = loaded.scopes(this.#jobs);
      const producer = createProducer({ catalog: loaded.catalog, adapter, scopes });
      if (this.#producerClosed) producer.close();
      this.#producer = producer;
      return { catalog: loaded.catalog, schedules: loaded.schedules, adapter, producer, scopes };
    } catch (error) {
      await adapter.close();
      throw error;
    }
  }

  async #dispatcher(): Promise<JobProducer> {
    if (this.#producerClosed) throw new JobsErrors.Error('producer_closed');
    if (this.#input.reach === 'process' && !this.#input.worker) {
      throw new JobsErrors.Error('adapter_not_shared');
    }
    return (await this.#opened.get()).producer;
  }

  #facade(): Jobs {
    const producer = (): Promise<JobProducer> => this.#dispatcher();
    return Object.freeze<Jobs>({
      dispatch: async (call, options) => (await producer()).dispatch(call, options),
      dispatchByName: async (name, payload, options) =>
        (await producer()).dispatchByName(name, payload, options),
      chain: async (steps, options) => (await producer()).chain(steps, options),
      batch: async (items, options) => (await producer()).batch(items, options),
      batchStatus: async (id) => (await producer()).batchStatus(id),
      batchFailures: async (id, options) => (await producer()).batchFailures(id, options),
    });
  }
}
