/**
 * The named adapter that feeds the application manifest's job entries to the
 * old job runtime (`core/src/jobs`), which keeps running until the jobs
 * cutover moves every queue onto `@jsails/jobs`.
 *
 * The build's project index lists every `*.job.ts` module under `jobs/` with its
 * path-derived name (`billing/send-invoice.job.ts` is `billing.sendInvoice`);
 * {@link jobRegistryFromManifest} loads each through the manifest's own
 * loader and builds the registry with the same rules the directory loader
 * applies (`collectJobDefinitions`), so a job's name and validation do not
 * depend on which side found it. No directory is read and no path imported.
 */

import { manifestModule, type AppManifest } from '../kernel/project-loader.js';
import { collectJobDefinitions } from './discovery.js';
import type { JobRegistry } from './registry.js';

/**
 * The job registry of `manifest`: one job per listed module.
 *
 * @throws `JobDiscoveryError` for a module that fails to load, exports no job,
 *   or takes a name another job has.
 */
export function jobRegistryFromManifest(manifest: AppManifest): Promise<JobRegistry> {
  return collectJobDefinitions(
    manifest.jobs.map(({ name, file }) => ({
      label: file,
      name,
      load: manifestModule(manifest, file).load,
    })),
  );
}
