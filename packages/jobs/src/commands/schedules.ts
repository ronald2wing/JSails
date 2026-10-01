/**
 * `jsails schedules [--json]`: the schedules the transport stores, with their
 * next fire and who reconciled them last.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import type { ScheduleRepeat } from '../contract/index.js';
import {
  CONFIG_OPTION,
  isoTime,
  JSON_OPTION,
  schedulesOf,
  type BooleanOption,
  type StringOption,
  type TransportNeeds,
} from './jobs-command.js';

const OPTIONS: { readonly config: StringOption; readonly json: BooleanOption } = Object.freeze({
  config: CONFIG_OPTION,
  json: JSON_OPTION,
});

function repeatText(repeat: ScheduleRepeat): string {
  return 'cron' in repeat ? `${repeat.cron} (${repeat.tz})` : `every ${repeat.everyMs} ms`;
}

/**
 * The `schedules` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const schedulesCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'List the stored schedules',
  options: OPTIONS,
  needs: { services: [] },
  async run(context) {
    const { schedules, stamp } = await (await schedulesOf(context)).read();
    const rows = schedules.map((schedule) => ({
      id: schedule.id,
      job: schedule.envelope.name,
      queue: schedule.queue,
      repeat: schedule.repeat,
      paused: schedule.paused,
      nextAt: schedule.nextAt === undefined ? null : isoTime(schedule.nextAt),
    }));
    const reconciled =
      stamp === undefined
        ? null
        : { app: stamp.app, by: stamp.by, appliedAt: isoTime(stamp.appliedAt) };
    if (context.values.json === true) {
      context.stdout(JSON.stringify({ schedules: rows, reconciled }, null, 2));
      return 0;
    }
    for (const row of rows) {
      const next = row.paused ? 'paused' : `next ${row.nextAt ?? 'never'}`;
      context.stdout(`${row.id}  ${row.job}  ${row.queue}  ${repeatText(row.repeat)}  ${next}`);
    }
    if (rows.length === 0) context.stdout('no schedules');
    if (reconciled !== null) {
      context.stdout(
        `reconciled ${reconciled.appliedAt} by ${reconciled.by} (app ${reconciled.app})`,
      );
    }
    return 0;
  },
});

export default schedulesCommand;
