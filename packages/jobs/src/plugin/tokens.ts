/**
 * The services of the jobs plugin: `jobsToken`, the app's dispatcher, which
 * any plugin or route of the app may read, and the plugin's own host, which
 * only this package's commands and release step read.
 */

import { createServiceToken, type ServiceToken } from 'jsails/kernel';

import type { Jobs } from '../definition/jobs-service.js';
import type { JobsHost } from './jobs-host.js';

/**
 * The app's {@link Jobs} dispatcher, provided by the jobs plugin. It carries
 * no permission, so a plugin from a plugin source does not reach it: such a
 * plugin dispatches its own jobs through `context.jobs` in their handlers.
 *
 * @public
 */
export const jobsToken: ServiceToken<Jobs> = createServiceToken<Jobs>('jobs');

/** The plugin's host. Not exported from the package. */
export const jobsHostToken: ServiceToken<JobsHost> = createServiceToken<JobsHost>('jobs.host');
