/**
 * The `db:encrypt` command module a schema config carries, on a SQLite file
 * beside the config module: it backfills under the primary key of
 * `JSAILS_ENCRYPTION_KEYS` and prints a report naming no value or key
 * material (as text or JSON), covers the models of the plugins the config
 * lists, and refuses a missing keyring, a malformed batch size and a model
 * with no encrypted column.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { definePlugin, lazy } from 'jsails/kernel';

import { defineSchemaConfig, SCHEMA_CONFIG, type SchemaCommandIo } from '../../src/cli/index.js';
import { EncryptionErrors, Keyring, parseEnvelope } from '../../src/encryption/index.js';
import { resolveDatabaseConfig } from '../../src/engine/index.js';
import { JsailsDataSource } from '../../src/record/index.js';
import { unguarded } from '../../src/unguarded/index.js';
import { Vault } from '../conformance/encryption/fixtures/encryption-models.js';

const KEY_A = Buffer.alloc(32, 1).toString('base64');
const KEY_B = Buffer.alloc(32, 2).toString('base64');

function terminal(
  t: { after(callback: () => unknown): void },
  env: Record<string, string>,
): SchemaCommandIo & { readonly lines: string[]; readonly file: string } {
  const directory = mkdtempSync(join(tmpdir(), 'jsails-encrypt-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lines: string[] = [];
  return {
    lines,
    file: join(directory, 'app.sqlite'),
    configPath: join(directory, 'jsails.database.js'),
    env,
    stdout: (line) => lines.push(line),
  };
}

const commands = () =>
  defineSchemaConfig({ database: { file: 'app.sqlite' }, models: [Vault] })[SCHEMA_CONFIG];

/** Push the vault table and store two secrets under key `a`. */
async function seeded(io: ReturnType<typeof terminal>): Promise<void> {
  assert.equal(await commands()['db:push']({ approve: [], approveAll: false, json: false }, io), 0);
  const dataSource = new JsailsDataSource({
    config: resolveDatabaseConfig({ file: io.file }, { env: {} }),
    models: [Vault],
    keyring: Keyring.parse(`a:${KEY_A}`),
  });
  try {
    await Vault.create({ secret: 'one' });
    await Vault.create({ secret: 'two' });
  } finally {
    await dataSource.close();
  }
}

async function keyIds(io: ReturnType<typeof terminal>): Promise<(string | undefined)[]> {
  const dataSource = new JsailsDataSource({
    config: resolveDatabaseConfig({ file: io.file }, { env: {} }),
    models: [],
  });
  try {
    const { rows } = await unguarded(dataSource).sql`SELECT secret FROM enc_vaults ORDER BY id`;
    return rows.map((row) => parseEnvelope(row['secret'] as Uint8Array)?.keyId);
  } finally {
    await dataSource.close();
  }
}

describe('db:encrypt', () => {
  it('reseals every value under the primary key and reports it', async (t) => {
    const io = terminal(t, { JSAILS_ENCRYPTION_KEYS: `b:${KEY_B},a:${KEY_A}` });
    await seeded(io);
    io.lines.length = 0;
    assert.equal(await commands()['db:encrypt']({ models: [], json: false }, io), 0);
    assert.deepEqual(io.lines, [
      '  Vault.secret: 2 value(s) rewritten in 2 pass(es)',
      'Every value of 1 encrypted column(s) is sealed under key b.',
    ]);
    assert.deepEqual(await keyIds(io), ['b', 'b']);
    io.lines.length = 0;
    assert.equal(
      await commands()['db:encrypt']({ models: ['Vault'], batchSize: '1', json: true }, io),
      0,
    );
    assert.deepEqual(JSON.parse(io.lines.join('\n')), {
      primaryKeyId: 'b',
      columns: [{ model: 'Vault', table: 'enc_vaults', column: 'secret', rewritten: 0, passes: 2 }],
    });
    assert.ok(!io.lines.join('\n').includes(KEY_B));
  });

  it('covers the models of the listed plugins, as the other row commands do', async (t) => {
    const io = terminal(t, { JSAILS_ENCRYPTION_KEYS: `b:${KEY_B},a:${KEY_A}` });
    const vaults = definePlugin({
      name: 'vaults',
      schema: lazy(async () => ({ default: { models: [Vault] } })),
      setup() {},
    });
    const listed = defineSchemaConfig({ database: { file: 'app.sqlite' }, plugins: [vaults()] });
    const table = listed[SCHEMA_CONFIG];
    assert.equal(await table['db:push']({ approve: [], approveAll: false, json: false }, io), 0);
    const opened = await table.open(io);
    assert.deepEqual(opened.models, { Vault });
    await Vault.create({ secret: 'one' });
    await opened.close();
    assert.deepEqual(await keyIds(io), ['b']);
    const { tables } = await table.describe(io);
    assert.deepEqual(
      tables.map(({ name }) => name),
      ['enc_vaults'],
    );
    const rotated = { ...io, env: { JSAILS_ENCRYPTION_KEYS: `a:${KEY_A},b:${KEY_B}` } };
    assert.equal(await table['db:encrypt']({ models: [], json: false }, rotated), 0);
    assert.deepEqual(await keyIds(io), ['a']);
  });

  it('refuses a missing keyring, a malformed batch size and an unknown model', async (t) => {
    const io = terminal(t, {});
    await assert.rejects(
      commands()['db:encrypt']({ models: [], json: false }, io),
      (error: unknown) => EncryptionErrors.is(error, 'missing_keyring'),
    );
    const keyed = terminal(t, { JSAILS_ENCRYPTION_KEYS: `a:${KEY_A}` });
    for (const batchSize of ['0', '-1', '1e3', '100000', ' 5']) {
      await assert.rejects(
        commands()['db:encrypt']({ models: [], batchSize, json: false }, keyed),
        (error: unknown) =>
          EncryptionErrors.is(error, 'invalid_options') && error.context.field === 'batch-size',
      );
    }
    await seeded(keyed);
    await assert.rejects(
      commands()['db:encrypt']({ models: ['Nope'], json: false }, keyed),
      (error: unknown) =>
        EncryptionErrors.is(error, 'unknown_model') && error.context.model === 'Nope',
    );
  });
});
