/**
 * `jsails schedules:pause <id...>`: stop schedules from firing, until they
 * are resumed. The pause is stored with the schedule and outlives releases.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import {
  CONFIG_OPTION,
  setSchedulesPaused,
  type StringOption,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: { readonly config: StringOption } = Object.freeze({ config: CONFIG_OPTION });

/**
 * The `schedules:pause` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const schedulesPauseCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Pause stored schedules',
  options: OPTIONS,
  positionals: [{ name: 'id', summary: 'A schedule id', variadic: true }],
  needs: { services: [] },
  run: (context) => setSchedulesPaused(context, true),
});

export default schedulesPauseCommand;
