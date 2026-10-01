/**
 * What the package's commands share: their options, the transport they work
 * on, and how they read a job or schedule id. Every command but `work` runs
 * over the app's services with no role, so none of them starts a worker, and
 * each needs a transport it can share with the worker: one that stays inside
 * a process is refused (`jobs.adapter_not_shared`).
 *
 * No command prints a payload or an error message: output names ids, jobs,
 * queues, codes and times.
 */

import type { ServiceRegistry } from 'jsails/extensions';
import type { CommandInvocation } from 'jsails/kernel';

import {
  requireCapability,
  type FailedJob,
  type FailedJobCursor,
  type FailedJobsCapability,
  type JobsAdapter,
  type ScheduleCapability,
} from '../contract/index.js';
import type { JobsHost } from '../plugin/jobs-host.js';
import { jobsHostToken } from '../plugin/tokens.js';
import { pauseSchedules, resumeSchedules } from '../schedules/index.js';

/** A string option as a command declares it. */
export interface StringOption {
  readonly type: 'string';
  readonly value: string;
  readonly summary: string;
}

/** A flag as a command declares it. */
export interface BooleanOption {
  readonly type: 'boolean';
  readonly summary: string;
}

/** The `needs` of every command that works on the transport: the services, for no role. */
export interface TransportNeeds {
  readonly services: readonly [];
}

export const CONFIG_OPTION: StringOption = Object.freeze({
  type: 'string',
  value: '<path>',
  summary: 'Path to the app config module (default: jsails.app.js)',
});

export const JSON_OPTION: BooleanOption = Object.freeze({
  type: 'boolean',
  summary: 'Print as JSON',
});

export const QUEUE_OPTION: StringOption = Object.freeze({
  type: 'string',
  value: '<name>',
  summary: 'Only this queue',
});

export const ALL_OPTION: BooleanOption = Object.freeze({
  type: 'boolean',
  summary: 'Every failed job instead of the given ids',
});

/** The options of `queue:forget`, and of `queue:retry` before its own. */
export type SelectionOptions = Readonly<{
  config: StringOption;
  all: BooleanOption;
  queue: StringOption;
}>;

export const SELECTION_OPTIONS: SelectionOptions = Object.freeze({
  config: CONFIG_OPTION,
  all: ALL_OPTION,
  queue: Object.freeze({ ...QUEUE_OPTION, summary: 'With --all, only this queue' }),
});

/** A page of the failed-job list, the most one read returns. */
export const FAILED_PAGE = 1_000;

/** What a command reads its services from. */
export interface ServicesContext {
  readonly services: { readonly registry: ServiceRegistry };
}

/** The plugin's host. */
export function hostOf(context: ServicesContext): JobsHost {
  return context.services.registry.get(jobsHostToken);
}

/** The shared transport. */
export function transportOf(context: ServicesContext): Promise<JobsAdapter> {
  return hostOf(context).sharedAdapter();
}

export async function failedJobsOf(context: ServicesContext): Promise<FailedJobsCapability> {
  return requireCapability(await transportOf(context), 'failedJobs');
}

export async function schedulesOf(context: ServicesContext): Promise<ScheduleCapability> {
  return requireCapability(await transportOf(context), 'schedules');
}

/**
 * The ids of every failed job now, oldest first: read whole before the first
 * is acted on, so a job that fails again meanwhile is not met twice.
 */
async function allFailedIds(
  failed: FailedJobsCapability,
  queue: string | undefined,
): Promise<readonly string[]> {
  const ids: string[] = [];
  let before: FailedJobCursor | undefined;
  for (;;) {
    const page: readonly FailedJob[] = await failed.list({
      limit: FAILED_PAGE,
      ...(queue === undefined ? {} : { queue }),
      ...(before === undefined ? {} : { before }),
    });
    ids.push(...page.map((job) => job.id));
    const last = page.at(-1);
    if (last === undefined || page.length < FAILED_PAGE) return ids.reverse();
    before = { failedAt: last.failedAt, id: last.id };
  }
}

/** The values and ids a selection is made from. */
export interface SelectionContext extends ServicesContext, Pick<CommandInvocation, 'usage'> {
  readonly values: { readonly all?: boolean; readonly queue?: string };
  readonly positionals: readonly string[];
}

/**
 * Act on the failed jobs the command names, one at a time: the given ids, or
 * with `--all` every one the list holds. `act` resolves the word its line
 * prints. Resolves with 0 when every job got the `done` word, else 1.
 */
export async function forEachFailed(
  context: SelectionContext & Pick<CommandInvocation, 'stdout'>,
  done: string,
  act: (failed: FailedJobsCapability, id: string) => Promise<string>,
): Promise<number> {
  const { all = false, queue } = context.values;
  const ids = [...new Set(context.positionals)];
  if (all && ids.length > 0) return context.usage('pass ids or --all, not both');
  if (!all && ids.length === 0) return context.usage('pass at least one id, or --all');
  if (!all && queue !== undefined) return context.usage('--queue applies only with --all');
  const failed = await failedJobsOf(context);
  let missed = false;
  for (const id of all ? await allFailedIds(failed, queue) : ids) {
    const result = await act(failed, id);
    if (result !== done) missed = true;
    context.stdout(`${result} ${id}`);
  }
  return missed ? 1 : 0;
}

/** The ids and output of a pause or a resume. */
export interface ScheduleIdsContext
  extends ServicesContext, Pick<CommandInvocation, 'positionals' | 'stdout' | 'stderr'> {}

/** Pause or resume the stored schedules the command names; 1 when one of them is not stored. */
export async function setSchedulesPaused(
  context: ScheduleIdsContext,
  paused: boolean,
): Promise<number> {
  const adapter = await transportOf(context);
  const stored = new Set(
    (await requireCapability(adapter, 'schedules').read()).schedules.map((entry) => entry.id),
  );
  const ids = [...new Set(context.positionals)];
  const known = ids.filter((id) => stored.has(id));
  if (known.length > 0) await (paused ? pauseSchedules : resumeSchedules)(adapter, known);
  for (const id of known) context.stdout(`${paused ? 'paused' : 'resumed'} ${id}`);
  for (const id of ids) if (!stored.has(id)) context.stderr(`not stored: ${id}`);
  return known.length === ids.length ? 0 : 1;
}

/** ISO text of epoch milliseconds. */
export function isoTime(at: number): string {
  return new Date(at).toISOString();
}
