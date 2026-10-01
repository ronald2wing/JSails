/**
 * The scope a job's code runs in.
 *
 * One catalog holds the app's jobs and its plugins'. The code of a definition
 * (its schema, its key and overlap functions, its middleware, its handler and
 * its error policy) runs in the scope of whoever declared it, wherever that
 * happens: in a request that dispatches the job, in a reconcile that checks a
 * schedule's payload, in the worker. The host that knows who declared what
 * passes a {@link JobScopes} to the producer, the reconcile and the runtime;
 * without one, the code runs where it is called.
 */

import type { JobOverlap } from '../contract/index.js';
import { validKey } from '../envelope/job-options.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import { isReservedKey } from '../flows/flow-limits.js';
import { overlapFor, type OverlapOption } from '../overlap/overlap-option.js';
import type { Jobs } from './jobs-service.js';

/**
 * The scope of one declarer's jobs.
 *
 * @public
 */
export interface JobScope {
  /** Run `work`, code of the declarer, in its scope. */
  run<T>(work: () => T): T;
  /**
   * Put before every idempotency key and overlap lease key of its jobs, so
   * they share no key with anyone else's jobs. It lies in the reserved key
   * space, which no key a dispatch or a definition names may use. A key with
   * its prefix still holds at most 512 characters.
   */
  readonly keyPrefix?: string;
  /** The dispatcher its handlers receive, instead of the worker's own. */
  readonly jobs?: Jobs;
}

/**
 * The scope of the job named `job`; `undefined` runs its code where it is called.
 *
 * @public
 */
export type JobScopes = (job: string) => JobScope | undefined;

/** Run `work`, code of a job with `scope`, in that scope. */
export function inJobScope<T>(scope: JobScope | undefined, work: () => T): T {
  return scope === undefined ? work() : scope.run(work);
}

/** `key` under the scope's prefix, or `undefined` when the two together are no valid key. */
export function scopedKey(scope: JobScope | undefined, key: string): string | undefined {
  return scope?.keyPrefix === undefined ? key : validKey(`${scope.keyPrefix}${key}`);
}

/**
 * The overlap a job stores: its key computed, and prefixed, in the job's
 * scope. A key under the reserved prefix is refused, since the leases of the
 * plugins from plugin sources live there.
 */
export function overlapOf(
  option: OverlapOption,
  fallbackKey: string,
  parsed: unknown,
  scope: JobScope | undefined,
): JobOverlap {
  const overlap = inJobScope(scope, () => overlapFor(option, fallbackKey, parsed));
  if (isReservedKey(overlap.key)) {
    throw new JobsErrors.Error('invalid_option', { option: 'overlap' });
  }
  const key = scopedKey(scope, overlap.key);
  if (key === undefined) throw new JobsErrors.Error('invalid_option', { option: 'overlap' });
  return key === overlap.key ? overlap : Object.freeze({ ...overlap, key });
}
