/**
 * `jsails queue:failed [--queue <name>] [--limit <n>] [--json]`: the failed
 * jobs the transport keeps, newest first, without their payloads.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import type { FailedJob } from '../contract/index.js';
import { decodeEnvelope } from '../envelope/codec.js';
import {
  CONFIG_OPTION,
  FAILED_PAGE,
  failedJobsOf,
  isoTime,
  JSON_OPTION,
  QUEUE_OPTION,
  type BooleanOption,
  type StringOption,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: {
  readonly config: StringOption;
  readonly queue: StringOption;
  readonly limit: StringOption;
  readonly json: BooleanOption;
} = Object.freeze({
  config: CONFIG_OPTION,
  queue: QUEUE_OPTION,
  limit: Object.freeze({
    type: 'string',
    value: '<n>',
    summary: `At most this many entries (1-${FAILED_PAGE}, default 50)`,
  }),
  json: JSON_OPTION,
});

/** The job's name, or `undefined` when its stored envelope does not decode. */
function nameOf(job: FailedJob): string | undefined {
  const decoded = decodeEnvelope(job.envelope);
  return decoded.ok ? decoded.envelope.name : undefined;
}

/**
 * The `queue:failed` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const queueFailedCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'List the failed jobs the transport keeps',
  options: OPTIONS,
  needs: { services: [] },
  async run(context) {
    const { queue, limit: raw, json } = context.values;
    const limit = raw === undefined ? undefined : /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
    if (limit !== undefined && (limit < 1 || limit > FAILED_PAGE)) {
      return context.usage(`--limit must be an integer between 1 and ${FAILED_PAGE}`);
    }
    const failed = await failedJobsOf(context);
    const jobs = await failed.list({
      ...(queue === undefined ? {} : { queue }),
      ...(limit === undefined ? {} : { limit }),
    });
    const rows = jobs.map((job) => ({
      id: job.id,
      name: nameOf(job) ?? null,
      queue: job.queue,
      failedAt: isoTime(job.failedAt),
      error: job.error.code ?? job.error.name,
    }));
    if (json === true) {
      context.stdout(JSON.stringify(rows, null, 2));
      return 0;
    }
    for (const row of rows) {
      context.stdout(
        `${row.id}  ${row.name ?? '(unreadable)'}  ${row.queue}  ${row.failedAt}  ${row.error}`,
      );
    }
    if (rows.length === 0) context.stdout('no failed jobs');
    return 0;
  },
});

export default queueFailedCommand;
