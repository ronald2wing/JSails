/**
 * The jobs plugin's release step: make the stored schedules the declared
 * ones, whatever release is deployed, so rolling back to an older release
 * restores the set it declares.
 *
 * On a transport inside one process there is nothing a release could reach:
 * the worker reconciles when it starts.
 */

import type { ReleaseStep } from 'jsails/kernel';

import { jobsHostToken } from './tokens.js';

/** The `jobs.schedules` step. */
export const schedulesStep: ReleaseStep = Object.freeze<ReleaseStep>({
  id: 'jobs.schedules',
  phase: 'post-schema',
  schedules: true,
  async run({ services, by }) {
    const host = services.get(jobsHostToken);
    if (host.reach === 'process') return { status: 'unchanged' };
    const { upserted, pruned } = await host.reconcile({ by });
    return { status: upserted.length + pruned.length === 0 ? 'unchanged' : 'applied' };
  },
});

const releaseSteps: readonly ReleaseStep[] = Object.freeze([schedulesStep]);

export default releaseSteps;
