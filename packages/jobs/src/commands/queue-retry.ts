/**
 * `jsails queue:retry <id...> | --all [--queue <name>] [--force]`: put failed
 * jobs back in their queue under the same id, with the envelope they were
 * dispatched with. A chain step whose catch already ran is left alone unless
 * `--force` says the chain may go on regardless.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import {
  forEachFailed,
  SELECTION_OPTIONS,
  type BooleanOption,
  type SelectionOptions,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: SelectionOptions & { readonly force: BooleanOption } = Object.freeze({
  ...SELECTION_OPTIONS,
  force: Object.freeze({
    type: 'boolean',
    summary: 'Retry a chain step even though the catch of its chain already ran',
  }),
});

/**
 * The `queue:retry` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const queueRetryCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Retry failed jobs under their ids',
  options: OPTIONS,
  positionals: [{ name: 'id', summary: 'A failed job id', required: false, variadic: true }],
  needs: { services: [] },
  run: (context) =>
    forEachFailed(context, 'retried', (failed, id) =>
      failed.retry(id, { force: context.values.force === true }),
    ),
});

export default queueRetryCommand;
