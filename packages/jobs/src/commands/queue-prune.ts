/**
 * `jsails queue:prune --older-than <duration>`: delete the failed jobs that
 * failed longer ago than that. The age is required: nothing is deleted on a
 * default nobody chose.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import { MAX_JOB_DELAY_MS } from '../envelope/job-options.js';
import { parseDuration } from '../queues/queue-set.js';
import {
  CONFIG_OPTION,
  failedJobsOf,
  type StringOption,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: { readonly config: StringOption; readonly 'older-than': StringOption } =
  Object.freeze({
    config: CONFIG_OPTION,
    'older-than': Object.freeze({
      type: 'string',
      value: '<duration>',
      summary: 'The age to delete from: 30m, 12h, 7d (at most one year)',
    }),
  });

/**
 * The `queue:prune` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const queuePruneCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Delete failed jobs older than a duration',
  options: OPTIONS,
  needs: { services: [] },
  async run(context) {
    const olderThanMs = parseDuration(context.values['older-than']);
    if (olderThanMs === undefined || olderThanMs > MAX_JOB_DELAY_MS) {
      return context.usage('--older-than takes a duration such as 30m, 12h or 7d');
    }
    const failed = await failedJobsOf(context);
    context.stdout(`pruned ${await failed.prune({ olderThanMs })}`);
    return 0;
  },
});

export default queuePruneCommand;
