/**
 * Applications with the jobs plugin, built from config objects and a manifest
 * in code: nothing is read from disk and no port is opened.
 */

import { tmpdir } from 'node:os';

import { createApplication, createLoadedApp, type Application } from 'jsails';
import {
  EMPTY_APP_MANIFEST,
  staticProjectLoader,
  type PluginInstance,
  type PluginRole,
  type PluginSource,
  type ResolvedPlugin,
} from 'jsails/kernel';
import type { PluginManifestV1 } from 'jsails/plugins';

import { jobs, jobsToken, type Jobs, type JobsPluginOptions } from '../../src/index.js';
import type { JobDefinition } from '../../src/index.js';

/** What an app is built from. */
export interface JobsAppOptions {
  readonly jobs?: JobsPluginOptions;
  /** The app's job modules, by file: `jobs/<name>.job.ts`. */
  readonly modules?: Readonly<Record<string, unknown>>;
  readonly plugins?: readonly PluginInstance[];
  /** Plugins a plugin source supplies. */
  readonly supplied?: readonly ResolvedPlugin[];
  readonly roles?: readonly PluginRole[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Where a test registers teardown. */
export interface Teardown {
  after(callback: () => Promise<void>): void;
}

/** Assemble an app with the jobs plugin; it is closed when the test ends. */
export async function jobsApp(t: Teardown, options: JobsAppOptions = {}): Promise<Application> {
  const modules = options.modules ?? {};
  const source: PluginSource | undefined =
    options.supplied === undefined
      ? undefined
      : { name: 'fixtures', resolve: async () => ({ plugins: options.supplied ?? [] }) };
  const app = await createApplication(
    createLoadedApp(
      {
        rootDir: tmpdir(),
        port: 0,
        plugins: {
          use: [...(options.plugins ?? []), jobs(options.jobs)],
          ...(source === undefined ? {} : { sources: [source] }),
        },
      },
      { cwd: tmpdir() },
    ),
    {
      roles: options.roles ?? ['web', 'worker'],
      env: { NODE_ENV: 'test', ...options.env },
      project: staticProjectLoader({
        ...EMPTY_APP_MANIFEST,
        modules: Object.fromEntries(
          Object.entries(modules).map(([file, value]) => [
            file,
            () => Promise.resolve({ default: value }),
          ]),
        ),
        jobs: Object.keys(modules)
          .filter((file) => file.startsWith('jobs/'))
          .map((file) => ({ name: file.slice('jobs/'.length, -'.job.ts'.length), file })),
      }),
    },
  );
  t.after(() => app.close());
  return app;
}

/** An app of `definitions` alone, started, with its dispatcher. */
export async function startedJobs(
  t: Teardown,
  definitions: readonly JobDefinition[],
  options: JobsAppOptions = {},
): Promise<{ readonly app: Application; readonly jobs: Jobs }> {
  const app = await jobsApp(t, {
    ...options,
    jobs: { ...options.jobs, definitions: () => definitions },
  });
  await app.start();
  return { app, jobs: app.services.get(jobsToken) };
}

/** A plugin a plugin source supplies, granted `permissions`. */
export function suppliedPlugin(
  id: string,
  permissions: readonly string[],
  load: () => PluginInstance,
): ResolvedPlugin {
  const manifest: PluginManifestV1 = {
    manifestVersion: 1,
    id,
    version: '1.0.0',
    name: id,
    summary: 'A plugin the tests build.',
    publisher: 'acme',
    jsailsCompat: '^1.0.0',
    apiTier: 'stable',
    browserSafe: false,
    permissions,
    plugins: [],
    entry: './index.mjs',
    marketplace: false,
  };
  return { manifest, origin: 'lock', grants: permissions, load: async () => load() };
}

/** Resolve once `predicate` holds, checking once per timer turn; the runner's timeout is the bound. */
export async function until(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise((resolve) => setTimeout(resolve, 2));
}
