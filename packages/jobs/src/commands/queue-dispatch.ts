/**
 * `jsails queue:dispatch <name> [--payload <json>]`: enqueue one registered
 * job. The payload goes through the job's schema like any dispatch's; the
 * line printed names the job's id and never the payload.
 */

import { defineCommand, type DefinedCommand } from 'jsails/kernel';

import { jobsToken } from '../plugin/tokens.js';
import { CONFIG_OPTION, type StringOption, type TransportNeeds } from './jobs-command.js';

const OPTIONS: { readonly config: StringOption; readonly payload: StringOption } = Object.freeze({
  config: CONFIG_OPTION,
  payload: Object.freeze({
    type: 'string',
    value: '<json>',
    summary: 'The payload, as JSON (default: null)',
  }),
});

/** The parsed payload, or `undefined` for text that is not JSON. */
function parsePayload(text: string | undefined): { readonly value: unknown } | undefined {
  if (text === undefined) return { value: null };
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    // The parser's message would quote the text; the usage line says what is expected.
    return undefined;
  }
}

/**
 * The `queue:dispatch` command, which this package's `jsails.commands` lists.
 *
 * @public
 */
const queueDispatchCommand: DefinedCommand<typeof OPTIONS, TransportNeeds> = defineCommand({
  summary: 'Enqueue one job by name',
  options: OPTIONS,
  positionals: [{ name: 'name', summary: 'The name of a registered job' }],
  needs: { services: [] },
  async run(context) {
    const payload = parsePayload(context.values.payload);
    if (payload === undefined) return context.usage('--payload must be JSON');
    const handle = await context.services.registry
      .get(jobsToken)
      .dispatchByName(context.positionals[0] ?? '', payload.value);
    context.stdout(handle.deduplicated ? `deduplicated ${handle.id}` : `dispatched ${handle.id}`);
    return 0;
  },
});

export default queueDispatchCommand;
