/**
 * The dispatcher the handlers of a plugin from a plugin source receive:
 * `Jobs`, confined to the plugin's own jobs. A call naming a job the plugin
 * did not declare (by the record of who declared what, not by its name, so a
 * job of the app or of another plugin under a name that looks like the
 * plugin's is refused too) is refused like one no app registers. A flow
 * takes an id under the plugin's own namespace (a random one by default),
 * and the status of any other flow reads as absent, so one plugin can
 * neither run, deduplicate nor watch another's work. The kernel refuses two
 * plugins whose namespaces nest (`acme` and `acme.forms`), so a flow id
 * under `<plugin>.` belongs to that plugin alone.
 */

import { randomBytes } from 'node:crypto';

import type { BatchOptions, ChainOptions, JobCall, Jobs } from '../definition/index.js';
import { JobsErrors } from '../errors/jobs-errors.js';

/**
 * A random flow id under `prefix`: 128 random bits in 22 characters, so the
 * id of a plugin as long as the kernel allows (100 characters) leaves room
 * within a flow id's 128.
 */
function randomFlowId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString('base64url')}`;
}

/** The flow id under `prefix`; a caller's own id must already be under it. */
function ownFlowId(prefix: string, id: unknown): string {
  if (id === undefined) return randomFlowId(prefix);
  if (typeof id === 'string' && id.startsWith(prefix)) return id;
  throw new JobsErrors.Error('invalid_flow', { rule: 'id' });
}

/** Who may be dispatched, and where the plugin's flows live. */
export interface Confinement {
  /** Whether the plugin declared the job named `name`. */
  owns(name: string): boolean;
  /** The namespace of its flow ids: `<plugin>.`. */
  readonly flowPrefix: string;
}

/** `jobs` confined to the jobs the plugin declared and the flows under its namespace. */
export function confinedJobs(jobs: Jobs, confinement: Confinement): Jobs {
  const { owns, flowPrefix } = confinement;
  const checkName = (name: unknown): void => {
    if (typeof name !== 'string' || !owns(name)) throw new JobsErrors.Error('unknown_job');
  };
  const checkCalls = (calls: unknown): void => {
    // A value that is no call list is refused, with its own code, by the producer.
    if (!Array.isArray(calls)) return;
    for (const call of calls as readonly (JobCall | undefined)[]) {
      if (call !== undefined) checkName((call as JobCall | null)?.name);
    }
  };
  const ownsFlow = (id: unknown): boolean => typeof id === 'string' && id.startsWith(flowPrefix);
  return Object.freeze<Jobs>({
    async dispatch(call, options) {
      checkName((call as JobCall | undefined)?.name);
      return jobs.dispatch(call, options);
    },
    async dispatchByName(name, payload, options) {
      checkName(name);
      return jobs.dispatchByName(name, payload, options);
    },
    async chain(steps, options?: ChainOptions) {
      checkCalls(steps);
      checkCalls([options?.catch]);
      return jobs.chain(steps, { ...options, id: ownFlowId(flowPrefix, options?.id) });
    },
    async batch(items, options?: BatchOptions) {
      checkCalls(items);
      checkCalls([options?.then, options?.catch, options?.finally]);
      return jobs.batch(items, { ...options, id: ownFlowId(flowPrefix, options?.id) });
    },
    async batchStatus(id) {
      return ownsFlow(id) ? jobs.batchStatus(id) : undefined;
    },
    async batchFailures(id, options) {
      return ownsFlow(id) ? jobs.batchFailures(id, options) : Object.freeze([]);
    },
  });
}
