/**
 * `jsails schedules:resume <id...>`: let paused schedules fire again, from
 * their next fire time on; the ones missed while paused are skipped.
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
 * The `schedules:resume` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const schedulesResumeCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Resume stored schedules',
  options: OPTIONS,
  positionals: [{ name: 'id', summary: 'A schedule id', variadic: true }],
  needs: { services: [] },
  run: (context) => setSchedulesPaused(context, false),
});

export default schedulesResumeCommand;
