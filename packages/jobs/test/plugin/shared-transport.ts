/**
 * A transport that says it is shared and outlives the apps built over it: the
 * memory adapter, kept by the test, behind a factory of reach `shared`.
 */

import { defineJobsAdapter, MemoryJobsAdapter } from '../../src/index.js';
import type { JobsAdapter, JobsAdapterContext, JobsAdapterFactory } from '../../src/index.js';

export interface SharedTransport {
  /** The adapter, once an app opened it. */
  adapter(): JobsAdapter;
  /** What the app built it for. */
  readonly contexts: readonly JobsAdapterContext[];
  /** The `adapter` option of an app over it. */
  readonly option: () => Promise<JobsAdapterFactory>;
  close(): Promise<void>;
}

export function sharedTransport(): SharedTransport {
  let memory: MemoryJobsAdapter | undefined;
  const contexts: JobsAdapterContext[] = [];
  const opened = (): MemoryJobsAdapter => {
    if (memory === undefined) throw new Error('no app opened the transport');
    return memory;
  };
  const view = (): JobsAdapter => {
    const adapter = opened();
    return {
      name: 'shared-memory',
      reach: 'shared',
      capabilities: adapter.capabilities,
      enqueue: (queue, envelope) => adapter.enqueue(queue, envelope),
      startWorker: (options, process) => adapter.startWorker(options, process),
      close: () => Promise.resolve(),
    };
  };
  return {
    adapter: view,
    contexts,
    option: () =>
      Promise.resolve(
        defineJobsAdapter('shared', (context) => {
          contexts.push(context);
          memory ??= new MemoryJobsAdapter(context);
          return view();
        }),
      ),
    close: async () => {
      await memory?.close();
    },
  };
}
