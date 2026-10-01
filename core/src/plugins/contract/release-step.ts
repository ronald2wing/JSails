/**
 * Release steps: what a plugin does once per release, between building the
 * new version and starting it (push its schema, reconcile its schedules).
 *
 * A plugin contributes them in its `release` slot; a release runs every
 * plugin's steps with no role, in phase order (`schema`, then `post-schema`)
 * and, within a phase, in plugin order. A step is idempotent, since a release
 * that failed is run again. A plugin a plugin source supplied contributes
 * none: a step runs with the deploy's authority.
 */

import type { ServiceRegistry } from '../../extensions/services.js';

/**
 * When a step runs: with the schema change, or once every schema step is done.
 *
 * @public
 */
export type ReleasePhase = 'schema' | 'post-schema';

/**
 * What a release step receives.
 *
 * @public
 */
export interface ReleaseStepContext {
  /** The application's services, opened for no role. */
  readonly services: ServiceRegistry;
  /** Who runs the release, for the records a step leaves: letters, digits and `._:@/-`. */
  readonly by: string;
}

/**
 * How a step ended: it changed something, found everything in place, or left
 * work for an operator to decide (`deferred` names it, without values).
 *
 * @public
 */
export interface ReleaseStepResult {
  readonly status: 'applied' | 'unchanged' | 'deferred';
  /** What was deferred: names and digests only. */
  readonly deferred?: readonly string[];
}

/**
 * One step of a release.
 *
 * @public
 */
export interface ReleaseStep {
  /** An identifier, unique within the application (`jobs.schedules`). */
  readonly id: string;
  readonly phase: ReleasePhase;
  /** Whether the step only makes the schedules match, so a rollback can run it alone. */
  readonly schedules?: true;
  run(context: ReleaseStepContext): Promise<ReleaseStepResult>;
}
