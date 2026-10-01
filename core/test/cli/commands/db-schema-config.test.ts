/**
 * The built-in `db:push`/`db:diff`/`db:encrypt` commands on a database
 * config module that default-exports a branded schema config (what
 * `defineSchemaConfig` from `@jsails/database` returns): the commands it
 * carries receive the parsed flags and the config path, their exit status is
 * the command's, the flags of the legacy phase are refused without legacy
 * entities, any other export is refused, and the schema flags are refused on
 * every other command.
 */

import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runCli } from '../../../src/cli/index.js';
import { schemaCommandTable } from '../../../src/cli/config-loader.js';
import { commandTable } from './schema-command-table.js';

interface Recorded {
  readonly command: string;
  readonly flags: Record<string, unknown>;
  readonly configPath: string;
}

const RECORD = Symbol.for('jsails.test.schema-config-record');

function recorded(): Recorded[] {
  const holder = globalThis as unknown as Record<symbol, Recorded[] | undefined>;
  holder[RECORD] ??= [];
  return holder[RECORD];
}

/** A config module whose commands record their call and exit with `status`. */
function schemaConfigModule(t: { after(callback: () => unknown): void }, status: number): string {
  const directory = mkdtempSync(join(tmpdir(), 'jsails-schema-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'jsails.database.js');
  writeFileSync(
    path,
    `const record = (command) => async (flags, io) => {
  globalThis[Symbol.for('jsails.test.schema-config-record')].push({ command, flags, configPath: io.configPath });
  return ${status};
};
export default {
  [Symbol.for('jsails.database.schema-config')]: {
    'db:push': record('db:push'),
    'db:diff': record('db:diff'),
    'db:encrypt': record('db:encrypt'),
    ...Object.fromEntries(
      ['open', 'seed', 'openSchema', 'describe', 'testTarget', 'prepareTest'].map((name) => [name, record(name)]),
    ),
  },
};
`,
  );
  return path;
}

describe('db:push, db:diff and db:encrypt on a schema config', () => {
  it('recognizes only a complete command table', () => {
    const brand = Symbol.for('jsails.database.schema-config');
    const table = commandTable();
    assert.equal(schemaCommandTable({ [brand]: table }), table);
    for (const missing of Object.keys(table)) {
      assert.equal(
        schemaCommandTable({ [brand]: { ...table, [missing]: undefined } }),
        undefined,
        missing,
      );
    }
    assert.equal(schemaCommandTable({}), undefined);
    assert.equal(schemaCommandTable(null), undefined);
  });

  it('hands db:push its flags and returns the command status', async (t) => {
    const path = schemaConfigModule(t, 3);
    const calls = recorded();
    calls.length = 0;
    const status = await runCli([
      'db:push',
      '--config',
      path,
      '--approve',
      '0123456789abcdef',
      '--approve',
      'fedcba9876543210',
      '--wait-lock',
      '5',
      '--release',
      '--strict',
      '--json',
    ]);
    assert.equal(status, 3);
    assert.deepEqual(calls, [
      {
        command: 'db:push',
        flags: {
          approve: ['0123456789abcdef', 'fedcba9876543210'],
          approveAll: false,
          json: true,
          release: true,
          strict: true,
          waitLock: '5',
        },
        configPath: path,
      },
    ]);
  });

  it('hands db:diff its flags', async (t) => {
    const path = schemaConfigModule(t, 0);
    const calls = recorded();
    calls.length = 0;
    assert.equal(await runCli(['db:diff', '--config', path]), 0);
    assert.deepEqual(calls, [{ command: 'db:diff', flags: { json: false }, configPath: path }]);
  });

  it('hands db:encrypt its flags', async (t) => {
    const path = schemaConfigModule(t, 0);
    const calls = recorded();
    calls.length = 0;
    assert.equal(await runCli(['db:encrypt', '--config', path]), 0);
    assert.equal(
      await runCli([
        'db:encrypt',
        '--config',
        path,
        '--model',
        'Member',
        '--model',
        'Card',
        '--batch-size',
        '100',
        '--json',
      ]),
      0,
    );
    assert.deepEqual(calls, [
      { command: 'db:encrypt', flags: { models: [], json: false }, configPath: path },
      {
        command: 'db:encrypt',
        flags: { models: ['Member', 'Card'], batchSize: '100', json: true },
        configPath: path,
      },
    ]);
  });

  it('refuses a config that is not a schema config', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'jsails-schema-config-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'jsails.database.js');
    writeFileSync(path, 'export default { options: {}, initialize() {} };\n');
    for (const command of ['db:push', 'db:diff', 'db:encrypt']) {
      assert.equal(await runCli([command, '--config', path]), 1, command);
    }
  });

  it('refuses the flags of the legacy phase without legacy entities', async (t) => {
    const path = schemaConfigModule(t, 0);
    const calls = recorded();
    calls.length = 0;
    assert.equal(await runCli(['db:push', '--config', path, '--allow-destructive']), 2);
    assert.equal(await runCli(['db:diff', '--config', path, '--sql']), 2);
    assert.deepEqual(calls, [], 'no command ran');
  });

  it('refuses a dataMigrations export without legacy entities', async (t) => {
    const path = schemaConfigModule(t, 0);
    appendFileSync(path, 'export const dataMigrations = {};\n');
    const calls = recorded();
    calls.length = 0;
    assert.equal(await runCli(['db:push', '--config', path]), 2);
    assert.deepEqual(calls, [], 'no command ran');
  });

  it("takes a dataMigrations list as the config's own", async (t) => {
    const path = schemaConfigModule(t, 0);
    appendFileSync(path, 'export const dataMigrations = [];\n');
    const calls = recorded();
    calls.length = 0;
    assert.equal(await runCli(['db:push', '--config', path]), 0);
    assert.equal(calls.length, 1);
  });

  it('refuses --allow-destructive beside --release', async (t) => {
    const path = schemaConfigModule(t, 0);
    const calls = recorded();
    calls.length = 0;
    assert.equal(
      await runCli(['db:push', '--config', path, '--release', '--allow-destructive']),
      2,
    );
    assert.deepEqual(calls, [], 'no command ran');
  });

  it('refuses the schema flags on other commands', async () => {
    assert.equal(await runCli(['db:diff', '--approve', '0123456789abcdef']), 2);
    assert.equal(await runCli(['db:diff', '--approve-all']), 2);
    assert.equal(await runCli(['db:diff', '--release']), 2);
    assert.equal(await runCli(['seed', '--strict']), 2);
    assert.equal(await runCli(['seed', '--wait-lock', '1']), 2);
  });
});
