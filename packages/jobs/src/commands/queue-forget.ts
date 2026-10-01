/**
 * `jsails queue:forget <id...> | --all [--queue <name>]`: delete failed jobs.
 * A job in any other state is left alone.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import {
  forEachFailed,
  SELECTION_OPTIONS,
  type SelectionOptions,
  type TransportNeeds,
} from './jobs-command.js';

/**
 * The `queue:forget` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const queueForgetCommand: DefinedCommand<SelectionOptions, TransportNeeds> = defineCommand({
  summary: 'Delete failed jobs',
  options: SELECTION_OPTIONS,
  positionals: [{ name: 'id', summary: 'A failed job id', required: false, variadic: true }],
  needs: { services: [] },
  run: (context) =>
    forEachFailed(context, 'forgotten', async (failed, id) =>
      (await failed.remove(id)) ? 'forgotten' : 'not_found',
    ),
});

export default queueForgetCommand;
