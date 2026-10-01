/**
 * The options of `jobs()`. They are data and functions: the declared queues
 * as a record, and functions that import the adapter, the definitions and the
 * schedules, so a config module that lists the plugin loads none of them.
 */

import { fn, moduleOption, type ModuleRef } from 'jsails/kernel';
import { z } from 'jsails/zod';

import type { JobsAdapterFactory } from '../contract/index.js';
import type { JobDefinition } from '../definition/index.js';
import { MAX_JOB_DELAY_MS } from '../envelope/job-options.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import {
  defineQueues,
  isNamespacePart,
  isQueueName,
  type QueueOptions,
} from '../queues/queue-set.js';
import type { ScheduleDefinition } from '../schedules/index.js';

/**
 * A list the app hands the plugin: a function that resolves it, or an app module that default-exports it.
 *
 * @public
 */
export type JobsModule<T> = (() => readonly T[] | Promise<readonly T[]>) | ModuleRef<readonly T[]>;

/**
 * Options of {@link jobs}.
 *
 * @public
 */
export interface JobsPluginOptions {
  /**
   * Imports the transport: `async () => valkeyJobs()`. Defaults to memory in
   * development and test, and to Valkey everywhere else.
   */
  readonly adapter?: () => Promise<JobsAdapterFactory>;
  /** The queues, by name; `default` is always declared. */
  readonly queues?: Readonly<Record<string, QueueOptions>>;
  /**
   * Jobs besides the ones under `jobs/`, which the build finds on its own:
   * those of a library, say.
   */
  readonly definitions?: JobsModule<JobDefinition>;
  /** The app's schedules. */
  readonly schedules?: JobsModule<ScheduleDefinition>;
  /**
   * The environment part of the jobs' namespace, `<app>:<environment>`:
   * letters, digits, `.`, `_` and `-`. Defaults to the name of the
   * environment the app runs in (`JSAILS_ENV`), so two environments of one
   * app sharing a transport are apart already; name it to keep apart two
   * deployments of one environment.
   */
  readonly environment?: string;
  /** Keep each error's own message in failure summaries. Off by default. */
  readonly storeErrorMessages?: boolean;
  /** How long an aborted or timed-out attempt may keep running before its worker is poisoned. */
  readonly handlerGraceMs?: number;
  /** Abort the attempts still running this long after a drain began; the shutdown deadline is the bound without it. */
  readonly shutdownTimeoutMs?: number;
}

/** Whether a queue record declares valid queues. */
function declaresQueues(value: Readonly<Record<string, QueueOptions>>): boolean {
  try {
    defineQueues(value);
    return true;
  } catch (error) {
    if (JobsErrors.is(error, 'invalid_queue')) return false;
    throw error;
  }
}

const milliseconds = z.number().int().nonnegative().max(MAX_JOB_DELAY_MS);
const duration = z.union([
  z.number(),
  z.templateLiteral([z.number(), z.enum(['ms', 's', 'm', 'h', 'd'])]),
]);
const retention = z.object({ age: duration.optional(), count: z.number().optional() }).strict();

const queue = z
  .object({
    concurrency: z.number().optional(),
    retention: z
      .object({ completed: retention.optional(), failed: retention.optional() })
      .strict()
      .optional(),
  })
  .strict();

/** The options schema. */
export const jobsOptions: z.ZodType<JobsPluginOptions> = z
  .object({
    adapter: fn<() => Promise<JobsAdapterFactory>>().optional(),
    queues: z
      .record(z.string().refine(isQueueName, { message: 'must be a queue name' }), queue)
      .refine(declaresQueues, { message: 'must declare queues within their bounds' })
      .optional(),
    definitions: z
      .union([
        fn<() => readonly JobDefinition[] | Promise<readonly JobDefinition[]>>(),
        moduleOption<readonly JobDefinition[]>(),
      ])
      .optional(),
    schedules: z
      .union([
        fn<() => readonly ScheduleDefinition[] | Promise<readonly ScheduleDefinition[]>>(),
        moduleOption<readonly ScheduleDefinition[]>(),
      ])
      .optional(),
    environment: z.string().refine(isNamespacePart, { message: 'must be a name' }).optional(),
    storeErrorMessages: z.boolean().optional(),
    handlerGraceMs: milliseconds.min(1).optional(),
    shutdownTimeoutMs: milliseconds.optional(),
  })
  .strict();
