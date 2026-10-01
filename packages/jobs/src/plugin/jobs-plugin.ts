/**
 * The `jobs` plugin: the one place an application's jobs are put together.
 *
 * `jobs(options)` collects the app's job modules (the build manifest's), the
 * `definitions` option and every plugin's contributions, and provides the
 * dispatcher under `jobsToken`. It registers two lifecycle units:
 *
 * - `jobs.producer` (web and worker): opens the transport, and refuses
 *   dispatches once it drains, after the worker;
 * - `jobs.worker` (worker): runs the worker runtime.
 *
 * Both name the transport `jobs` and its reach, so the kernel refuses to
 * split a process-local transport between processes
 * (`kernel.adapter_not_shared`). An app that can have no job at all registers
 * neither: there is nothing to run, and nothing to configure a transport for.
 *
 * Schedules are reconciled by the release (the `jobs.schedules` step, run by
 * `jsails schedules:reconcile`) on a shared transport, and by the worker's
 * start on a process-local one, which no release can reach. A worker on a
 * shared transport never changes the stored set.
 *
 * The jobs' namespace is `<app>:<environment>`, the environment the app runs
 * in (`JSAILS_ENV`), so staging and production of one app keep apart queues,
 * keys and schedules on one server although both run in the production mode.
 */

import {
  definePlugin,
  envVar,
  lazy,
  type PluginFactory,
  type PluginSetupContext,
} from 'jsails/kernel';
import { createValkeyConnections, defaultAppPrefix, valkeyToken } from 'jsails/plugin-sdk';
import type { ValkeyConnections } from 'jsails/plugin-sdk';
import { signalsToken } from 'jsails/signals';

import type { JobsAdapterFactory } from '../contract/index.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import { memoryJobs } from '../memory/index.js';
import { defineQueues, jobsNamespace } from '../queues/queue-set.js';
import { JobsRuntimeHost } from './jobs-host.js';
import { declaresJobs, type JobSourcesInput } from './job-sources.js';
import { jobsOptions, type JobsPluginOptions } from './options.js';
import { jobsHostToken, jobsToken } from './tokens.js';

/** The transport the plugin's units use, as the kernel's reach rule names it. */
const TRANSPORT = 'jobs';

/** The client name of the connections the plugin creates from `VALKEY_URL`. */
const CLIENT_NAME = 'jsails-jobs';

/** The longest app part of a namespace. */
const MAX_APP_NAME = 64;

/** The plugin's environment. */
interface JobsEnv {
  readonly VALKEY_URL: string | undefined;
}

function isFactory(value: unknown): value is JobsAdapterFactory {
  if (typeof value !== 'function') return false;
  const { reach } = value as { readonly reach?: unknown };
  return reach === 'process' || reach === 'shared';
}

/** The app part of the namespace: the package name of a key prefix, within the part's bounds. */
function appNameOf(prefix: string): string {
  const name = prefix.slice(0, prefix.indexOf(':')).replace(/^[^A-Za-z0-9]+/, '');
  return name.slice(0, MAX_APP_NAME) || 'jsails';
}

async function valkeyFactory(): Promise<JobsAdapterFactory> {
  const { valkeyJobs } = await import('../valkey/index.js');
  return valkeyJobs();
}

/** The adapter an app that names none gets: memory while developing and testing, else Valkey. */
async function adapterOf(
  options: JobsPluginOptions,
  mode: PluginSetupContext['mode'],
): Promise<{
  readonly reach: JobsAdapterFactory['reach'];
  readonly load: () => Promise<JobsAdapterFactory>;
}> {
  if (options.adapter !== undefined) {
    const factory: unknown = await options.adapter();
    if (!isFactory(factory)) throw new JobsErrors.Error('invalid_option', { option: 'adapter' });
    return { reach: factory.reach, load: () => Promise.resolve(factory) };
  }
  if (mode !== 'production') {
    return { reach: 'process', load: () => Promise.resolve(memoryJobs()) };
  }
  return { reach: 'shared', load: valkeyFactory };
}

/** The app's Valkey connections: another plugin's, or the plugin's own from `VALKEY_URL`. */
function valkeyOf(
  context: PluginSetupContext<JobsPluginOptions | undefined, JobsEnv>,
  appPrefix: string,
): { readonly get: () => ValkeyConnections | undefined; close(): Promise<void> } {
  const { services, env } = context;
  const provided = services.tryGet(valkeyToken);
  let own: ValkeyConnections | undefined;
  return {
    get: () => {
      if (provided !== undefined) return provided;
      if (env.VALKEY_URL === undefined) return undefined;
      own ??= createValkeyConnections(env.VALKEY_URL, { appPrefix, name: CLIENT_NAME });
      return own;
    },
    close: async () => {
      await own?.close();
    },
  };
}

/**
 * The jobs plugin.
 *
 * ```js
 * jobs({ queues: { default: {}, mail: { concurrency: 5 } } })
 * ```
 *
 * @public
 */
export const jobs: PluginFactory<JobsPluginOptions | undefined> = definePlugin({
  name: 'jobs',
  options: jobsOptions.optional(),
  env: { VALKEY_URL: envVar.url().optional() },
  optional: [valkeyToken, signalsToken],
  provides: [jobsToken, jobsHostToken],
  release: lazy(() => import('./release-steps.js')),
  async setup(context) {
    const { services, rootDir, mode, environment, roles, lifecycle, project, contributions } =
      context;
    const options = context.options ?? {};
    const appPrefix = defaultAppPrefix(rootDir, { NODE_ENV: mode });
    const app = appNameOf(appPrefix);
    const queues = defineQueues(options.queues ?? {});
    const adapter = await adapterOf(options, mode);
    const valkey = valkeyOf(context, appPrefix);
    const sources: JobSourcesInput = { project, contributions, options, queues };
    const active = await declaresJobs(sources);
    const host = new JobsRuntimeHost({
      ...sources,
      app,
      namespace: jobsNamespace(app, options.environment ?? environment),
      adapter: adapter.load,
      reach: adapter.reach,
      active,
      worker: roles.has('worker'),
      valkey: valkey.get,
      signals: services.tryGet(signalsToken),
      runtime: options,
    });
    services.provide(jobsToken, host.jobs);
    services.provide(jobsHostToken, host);
    if (active) {
      const transport = { name: TRANSPORT, reach: adapter.reach };
      lifecycle.register(
        ['web', 'worker'],
        {
          name: 'jobs.producer',
          start: () => host.start(),
          drain: () => host.closeProducer(),
          abort: () => host.closeProducer(),
        },
        { transport },
      );
      lifecycle.register(
        ['worker'],
        {
          name: 'jobs.worker',
          start: () => host.startWorker(),
          drain: () => host.drainWorker(),
          abort: () => host.abortWorker(),
        },
        { after: ['jobs.producer'], transport },
      );
    }
    return async () => {
      if (await host.close()) await valkey.close();
    };
  },
});
