/**
 * The command table a `defineSchemaConfig()` config carries, as a test states
 * it: every command it does not give fails the test when it is called.
 */

import type { DatabaseConfigModule, SchemaCommandTable } from '../../../src/cli/config-loader.js';

/** A command table of `commands`; the others reject. */
export function commandTable(commands: Partial<SchemaCommandTable> = {}): SchemaCommandTable {
  const unexpected = (name: string) => (): Promise<never> =>
    Promise.reject(new Error(`unexpected ${name}`));
  return {
    'db:push': unexpected('db:push'),
    'db:diff': unexpected('db:diff'),
    'db:encrypt': unexpected('db:encrypt'),
    open: unexpected('open'),
    seed: unexpected('seed'),
    openSchema: unexpected('openSchema'),
    describe: unexpected('describe'),
    testTarget: unexpected('testTarget'),
    prepareTest: unexpected('prepareTest'),
    ...commands,
  };
}

/** A loaded database config without legacy entities. */
export function databaseConfig(commands: Partial<SchemaCommandTable> = {}): DatabaseConfigModule {
  return { commands: commandTable(commands), legacyEntities: [], plugins: new Set() };
}
