/**
 * A worker process: an application created for the worker role alone, started,
 * and drained on the first shutdown signal. `@jsails/jobs` runs it for its
 * `work` command (`runWorkerProcess` of `jsails/internal`).
 *
 * Nothing listens: the process runs the lifecycle units its plugins register
 * for the worker role. The first SIGINT/SIGTERM drains them under the app's
 * `shutdownTimeoutMs`, a second aborts what is still draining. An app whose
 * worker role has no dedicated unit (one registered for the worker role
 * alone, not also for the web role a serving process runs) fails with
 * `kernel.no_units` before anything starts: a Valkey connection unit, which
 * every role registers, does no work of its own.
 */

import type { Application, CreateApplicationOptions } from '../app/application.js';
import type { ResolvedAppConfig } from '../app/config/index.js';
import type { Awaitable } from '../contracts/awaitable.js';
import { KernelStageErrors } from '../kernel/errors.js';
import type { LoadedApp } from '../kernel/load-app.js';
import type { ServiceRegistry } from '../extensions/services.js';
import { waitForShutdownSignal, type ShutdownSignal } from './shutdown.js';

/**
 * Where a worker process gets its application and its signals; a test passes its own.
 *
 * @internal
 */
export interface WorkerProcessDeps {
  /** Create the application the process starts. */
  createApplication?(
    source: LoadedApp | ResolvedAppConfig,
    options?: CreateApplicationOptions,
  ): Promise<Application>;
  /** Install SIGINT/SIGTERM handlers: the first resolves, the second aborts the drain. */
  waitForShutdown?(): ShutdownSignal;
}

/**
 * What {@link runWorkerProcess} takes besides the app.
 *
 * @internal
 */
export interface WorkerProcessOptions {
  /** Runs once the plugins are set up, before any unit starts; a throw ends the process. */
  readonly beforeStart?: (services: ServiceRegistry) => Awaitable<void>;
  /** Write one line of progress. */
  readonly stdout: (line: string) => void;
}

async function createWorkerApplication(
  source: LoadedApp | ResolvedAppConfig,
  options?: CreateApplicationOptions,
): Promise<Application> {
  const { createApplication } = await import('../app/application.js');
  return createApplication(source, options);
}

/**
 * Create the application for the worker role, start its units, and wait for a
 * shutdown signal. The signal handlers are installed before the application is
 * created, so a signal during setup or a unit's start (a worker still
 * connecting) leads to a clean shutdown; they stay installed while it drains,
 * so a second signal aborts the drain. The application is closed exactly once
 * on every path. Resolves with the exit code.
 */
export async function runWorkerProcess(
  source: LoadedApp | ResolvedAppConfig,
  options: WorkerProcessOptions,
  deps: WorkerProcessDeps = {},
): Promise<number> {
  const create = deps.createApplication ?? createWorkerApplication;
  const signal = (deps.waitForShutdown ?? waitForShutdownSignal)();
  let app: Application | undefined;
  try {
    app = await create(source, { roles: ['worker'], purpose: 'worker' });
    if (app.dedicatedUnits.length === 0) {
      throw new KernelStageErrors.Error('no_units', { role: 'worker' });
    }
    await options.beforeStart?.(app.services);
    await app.start();
    options.stdout(`Worker started (${app.units.join(', ')}). Waiting for shutdown signal.`);
    await signal.promise;
  } finally {
    try {
      await app?.close({ signal: signal.abort });
    } finally {
      signal.dispose();
    }
  }
  return 0;
}
