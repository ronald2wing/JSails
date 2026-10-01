/**
 * `jsails work [--queue a,b]`: run the app's worker role until SIGINT or
 * SIGTERM. A second signal aborts what is still draining.
 *
 * It runs the worker units of every plugin, the jobs worker among them;
 * `--queue` narrows that one to the queues named. It never changes the stored
 * schedules of a shared transport: the release reconciles them.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import { jobsHostToken } from '../plugin/tokens.js';
import { CONFIG_OPTION, type StringOption } from './jobs-command.js';

const OPTIONS: { readonly config: StringOption; readonly queue: StringOption } = Object.freeze({
  config: CONFIG_OPTION,
  queue: Object.freeze({
    type: 'string',
    value: '<names>',
    summary: 'Work only these queues, separated by commas',
  }),
});

/**
 * The `work` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const workCommand: DefinedCommand<typeof OPTIONS, 'app'> = defineCommand({
  summary: 'Run the worker role until SIGINT/SIGTERM',
  options: OPTIONS,
  needs: 'app',
  async run(context) {
    const queues = context.values.queue?.split(',').map((name) => name.trim());
    if (queues?.some((name) => name === '') === true) {
      return context.usage('--queue takes queue names separated by commas');
    }
    const { runWorkerProcess } = await import('jsails/internal');
    return runWorkerProcess(context.app, {
      stdout: (line) => context.stdout(line),
      ...(queues === undefined
        ? {}
        : { beforeStart: (services) => services.get(jobsHostToken).workOnly(queues) }),
    });
  },
});

export default workCommand;
