/**
 * `jsails schedules:reconcile [--adopt]`: make the stored schedules the ones
 * this release declares: run it once per release, and again after a rollback.
 * It is the jobs plugin's release step, run on its own.
 *
 * `--adopt` takes over schedules another app reconciled last, after a rename.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import {
  CONFIG_OPTION,
  hostOf,
  type BooleanOption,
  type StringOption,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: { readonly config: StringOption; readonly adopt: BooleanOption } = Object.freeze({
  config: CONFIG_OPTION,
  adopt: Object.freeze({
    type: 'boolean',
    summary: 'Take over the schedules another app reconciled last',
  }),
});

/**
 * The `schedules:reconcile` command, which this package's `jsails.commands`
 * lists.
 *
 * @public
 */
const schedulesReconcileCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Make the stored schedules the declared ones',
  options: OPTIONS,
  needs: { services: [] },
  async run(context) {
    const host = hostOf(context);
    if (host.reach === 'process') {
      context.stdout('the worker keeps the schedules and reconciles them when it starts');
      return 0;
    }
    const result = await host.reconcile({
      by: 'schedules:reconcile',
      adopt: context.values.adopt === true,
    });
    for (const id of result.upserted) context.stdout(`stored ${id}`);
    for (const id of result.pruned) context.stdout(`pruned ${id}`);
    if (result.upserted.length + result.pruned.length === 0) {
      context.stdout('schedules are up to date');
    }
    return 0;
  },
});

export default schedulesReconcileCommand;
