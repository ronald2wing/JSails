/**
 * The `database()` plugin: its data source is a substrate resource under
 * `databaseToken`, registered before any setup and owned by the kernel.
 * Declaring it resolves the configuration (from the options, the declared
 * `DATABASE_*` variables and the application root only) and binds nothing;
 * the first `get()` constructs the data source, binding the models and
 * connecting nothing; the kernel closes it after the last cleanup, which
 * unbinds them. A malformed connection fails before any setup, its option
 * schema is data only, and invalid options are refused echoing no input.
 *
 * The models are the application manifest's, then the option's. A legacy
 * entity set is attached to the engine while the plugin is set up.
 *
 * Encryption: the keyring comes from `JSAILS_ENCRYPTION_KEYS` (a malformed
 * one fails before any setup, echoing no key), and every role runs the
 * `database.encryption` unit, whose start is the encryption boot check:
 * fatal in production, a process warning and a failing readiness probe in
 * development.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { JsailsMediaAsset, mediaEntities } from '@jsails/media';
import { executeSchemaPlan, reconcileDataSource } from 'jsails';
import {
  activeStorageEntities,
  hasOneAttached,
  legacyEntities,
  legacyEntitiesToken,
} from 'jsails/database';
import { runExtensions } from 'jsails/extensions';
import type { Disk } from 'jsails/filesystem';
import {
  checkOptionSchema,
  ConfigErrors,
  defineAppManifest,
  definePlugin,
  EMPTY_APP_MANIFEST,
  PLUGIN_ROLES,
  pluginDataToken,
  staticProjectLoader,
} from 'jsails/kernel';
import { testPlugin } from 'jsails/testing';

import { resolveDatabaseConfig } from '../../src/engine/index.js';
import { database, databaseToken, EncryptionErrors, JsailsDataSource } from '../../src/index.js';
import { pushSchema } from '../../src/schema/index.js';
import { unguarded } from '../../src/unguarded/index.js';
import { Vault } from '../conformance/encryption/fixtures/encryption-models.js';
import { LegacyFlag, legacyFlagEntities, legacyFlagStore } from '../legacy/legacy-flag.js';
import { Author, MODELS, Post } from '../query/fixtures/query-models.js';

/** A disk that a record without an attachment never reaches. */
const noDisk = {} as Disk;

describe('database()', () => {
  it('declares the data source as a substrate resource that binds its models when opened', async () => {
    const run = await testPlugin(database({ file: ':memory:', models: () => MODELS }));
    const handle = run.services.get(databaseToken);
    let dataSource: JsailsDataSource;
    try {
      assert.deepEqual(run.substrate, [databaseToken]);
      assert.deepEqual(run.provided, [pluginDataToken]);
      assert.throws(() => Post.all(), { code: 'data_source.not_bound' });
      dataSource = await handle.get();
      assert.equal(await handle.get(), dataSource);
      assert.ok(dataSource instanceof JsailsDataSource);
      assert.equal(dataSource.dialect, 'sqlite');
      assert.deepEqual(dataSource.models, MODELS);
      assert.doesNotThrow(() => Post.all());
    } finally {
      await run.close();
    }
    assert.equal(handle.closed, true);
    assert.equal(dataSource.closed, true);
    assert.throws(() => Author.all(), { code: 'data_source.not_bound' });
  });

  it('is reachable before every setup and closed by the kernel after every cleanup', async () => {
    const events: string[] = [];
    const reader = definePlugin({
      name: 'reader',
      requires: [databaseToken],
      setup({ services }) {
        const handle = services.get(databaseToken);
        events.push(`setup reader, open: ${String(!handle.closed)}`);
        return async () => {
          const dataSource = await handle.get();
          events.push(`cleanup reader, bound: ${String(dataSource.models.includes(Author))}`);
        };
      },
    });
    const runtime = await runExtensions(
      [reader(), database({ file: ':memory:', models: () => [Author] })],
      { rootDir: tmpdir() },
    );
    const dataSource = await runtime.services.get(databaseToken).get();
    assert.doesNotThrow(() => Author.all());
    await runtime.close();
    assert.equal(dataSource.closed, true);
    assert.throws(() => Author.all(), { code: 'data_source.not_bound' });
    assert.deepEqual(events, ['setup reader, open: true', 'cleanup reader, bound: true']);
  });

  it('resolves a relative SQLite file against the application root', async () => {
    const base = mkdtempSync(join(tmpdir(), 'jsails-db-plugin-'));
    try {
      // The root is reached through a link, as on macOS, where the temporary
      // directory lies under /var -> /private/var: SQLite may report either
      // spelling of the file, so the two are compared resolved.
      const real = join(base, 'real');
      mkdirSync(real);
      const root = join(base, 'link');
      symlinkSync(real, root, 'junction');
      const run = await testPlugin(database({ file: 'app.sqlite', models: () => [Author] }), {
        rootDir: root,
      });
      try {
        const raw = unguarded(await run.services.get(databaseToken).get());
        const { rows } = await raw.sql`PRAGMA database_list`;
        const file = rows.find((row) => row['name'] === 'main')?.['file'];
        assert.equal(typeof file, 'string');
        assert.equal(realpathSync(file as string), realpathSync(join(root, 'app.sqlite')));
      } finally {
        await run.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('reads the connection from DATABASE_URL and DATABASE_PASSWORD, and nothing else', async () => {
    const run = await testPlugin(
      database({ dialect: 'postgres', host: 'options.invalid', models: () => [Author] }),
      {
        env: {
          DATABASE_URL: 'postgres://app@db.invalid:5433/app',
          DATABASE_PASSWORD: 'pw',
          JSAILS_DATABASE_URL: 'postgres://ignored@ignored.invalid/ignored',
        },
      },
    );
    try {
      const dataSource = await run.services.get(databaseToken).get();
      assert.equal(dataSource.dialect, 'postgres');
    } finally {
      await run.close();
    }
  });

  it('refuses a malformed connection before any setup, echoing no value', async () => {
    const SECRET = 'zz-secret-url';
    let setups = 0;
    const later = definePlugin({
      name: 'later',
      setup() {
        setups += 1;
      },
    });
    await assert.rejects(
      runExtensions([later(), database({ models: () => [Author] })], {
        rootDir: tmpdir(),
        env: { DATABASE_URL: `ftp://${SECRET}` },
      }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'invalid_config');
        assert.ok(!`${String(error)}${JSON.stringify(error)}`.includes(SECRET));
        return true;
      },
    );
    assert.equal(setups, 0);
    assert.throws(() => Author.all(), { code: 'data_source.not_bound' });
  });

  it('has an options schema of data only', () => {
    assert.deepEqual(checkOptionSchema(database.definition.options!), []);
  });

  const SECRET = 'zz-secret-input';
  const cases: readonly { readonly name: string; readonly input: unknown }[] = [
    { name: 'a non-object', input: SECRET },
    { name: 'a legacy entity set that is none', input: { legacyEntities: { [SECRET]: 1 } } },
    { name: 'an unknown option', input: { [SECRET]: 1, models: () => [] } },
    { name: 'a password option', input: { password: SECRET, models: () => [] } },
    { name: 'a mistyped port', input: { port: SECRET, models: () => [] } },
  ];
  for (const { name, input } of cases) {
    it(`refuses ${name} with config.invalid_options, echoing no input`, () => {
      const factory = database as unknown as (input: unknown) => unknown;
      assert.throws(
        () => factory(input),
        (error: unknown) => {
          assert.ok(ConfigErrors.is(error, 'invalid_options'), String(error));
          const rendered = `${String(error)}\n${JSON.stringify(error.payload)}`;
          assert.ok(!rendered.includes(SECRET), rendered);
          return true;
        },
      );
    });
  }
});

describe('database() and the application', () => {
  it("binds the models of the application's manifest, then its own, each once", async () => {
    const project = staticProjectLoader(
      defineAppManifest({
        ...EMPTY_APP_MANIFEST,
        models: () => Promise.resolve({ models: [Author] }),
      }),
    );
    const run = await testPlugin(database({ file: ':memory:', models: () => MODELS }), { project });
    try {
      const { models } = await run.services.get(databaseToken).get();
      assert.deepEqual(models, [Author, ...MODELS.filter((model) => model !== Author)]);
    } finally {
      await run.close();
    }
  });

  it('refuses to bind an application whose models are not built', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jsails-db-unbuilt-'));
    try {
      mkdirSync(join(root, 'models'));
      writeFileSync(
        join(root, 'models', 'post.ts'),
        'export class Post extends ApplicationRecord { declare title: string; }\n',
      );
      const run = await testPlugin(database({ file: ':memory:' }), { rootDir: root });
      try {
        await assert.rejects(run.services.get(databaseToken).get(), {
          code: 'app_models.not_built',
        });
      } finally {
        await run.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('attaches legacy entities to its engine, provides them, and detaches them', async () => {
    const legacy = legacyEntities([LegacyFlag]);
    const run = await testPlugin(database({ file: ':memory:', legacyEntities: legacy }));
    try {
      assert.deepEqual(run.provided, [pluginDataToken, legacyEntitiesToken]);
      const provided = run.services.get(legacyEntitiesToken);
      const dataSource = provided.getDataSource();
      await executeSchemaPlan(
        dataSource,
        (
          await reconcileDataSource({
            getModelSchema: () => dataSource.getModelSchema(),
            getLiveSchema: () => dataSource.getLiveSchema(),
          })
        ).operations,
      );
      const flags = legacyFlagStore(dataSource);
      await flags.set('on', true);
      const raw = unguarded(await run.services.get(databaseToken).get());
      assert.equal((await raw.sql`SELECT value FROM jsails_notifications`).rows.length, 1);
    } finally {
      await run.close();
    }
    assert.throws(() => legacy.getDataSource(), { code: 'legacy_entities.not_attached' });
  });

  it('attached entities serve their statics, stores and attachments with no further call', async () => {
    const legacy = legacyEntities([
      ...mediaEntities,
      ...legacyFlagEntities,
      ...activeStorageEntities,
    ]);
    const run = await testPlugin(database({ file: ':memory:', legacyEntities: legacy }));
    try {
      const dataSource = legacy.getDataSource();
      assert.equal(dataSource.isInitialized, true);
      await executeSchemaPlan(dataSource, (await reconcileDataSource(dataSource)).operations);
      assert.deepEqual(await JsailsMediaAsset.find(), []);
      assert.equal(await legacyFlagStore(dataSource).get('none'), null);
      const cover = hasOneAttached({ name: 'cover', recordType: 'post', dataSource, disk: noDisk });
      assert.equal(await cover.url({ id: 1 }), null);
    } finally {
      await run.close();
    }
  });

  it('attaches legacy entities without connecting', async () => {
    // Nothing listens on the discard port; a connection would fail the plugin.
    const unreachable = {
      dialect: 'mariadb',
      host: '127.0.0.1',
      port: 9,
      user: 'app',
      database: 'app',
    } as const;
    const legacy = legacyEntities(legacyFlagEntities);
    const run = await testPlugin(database({ ...unreachable, legacyEntities: legacy }));
    try {
      assert.equal(legacy.getDataSource().isInitialized, true);
      await assert.rejects(legacy.getDataSource().getRepository(LegacyFlag).count());
    } finally {
      await run.close();
    }
  });
});

describe('database() encryption', () => {
  const key = (fill: number): string => Buffer.alloc(32, fill).toString('base64');

  /** A pushed SQLite file holding the encrypted `Vault` table, removed afterwards. */
  async function vaultFile(): Promise<{ file: string; [Symbol.asyncDispose](): Promise<void> }> {
    const directory = mkdtempSync(join(tmpdir(), 'jsails-db-encryption-'));
    const file = join(directory, 'vault.sqlite');
    await pushSchema(
      { config: resolveDatabaseConfig({ file }, { env: {} }), models: [Vault] },
      { environment: 'development' },
    );
    return {
      file,
      [Symbol.asyncDispose]: () => {
        rmSync(directory, { recursive: true, force: true });
        return Promise.resolve();
      },
    };
  }

  function encryptionUnit(run: { units: readonly { unit: { name: string } }[] }) {
    const registration = run.units.find((entry) => entry.unit.name === 'database.encryption');
    assert.ok(registration !== undefined);
    return registration as unknown as {
      roles: readonly string[];
      unit: { start(): Promise<void>; ready(): unknown };
    };
  }

  it('runs the boot check in every role, which records the primary key in use', async () => {
    await using vault = await vaultFile();
    const run = await testPlugin(database({ file: vault.file, models: () => [Vault] }), {
      env: { JSAILS_ENCRYPTION_KEYS: `a:${key(1)}` },
    });
    try {
      const { roles, unit } = encryptionUnit(run);
      assert.deepEqual(roles, PLUGIN_ROLES);
      await unit.start();
      assert.equal(unit.ready(), true);
      const { rows } = await unguarded(await run.services.get(databaseToken).get())
        .sql`SELECT key FROM jsails_schema_meta WHERE key LIKE ${'encryption:key:%'}`;
      assert.deepEqual(
        rows.map((row) => row['key']),
        ['encryption:key:enc_vaults.secret:a'],
      );
    } finally {
      await run.close();
    }
  });

  it('fails the production boot without the keys in use, and warns in development', async () => {
    await using vault = await vaultFile();
    const first = await testPlugin(database({ file: vault.file, models: () => [Vault] }), {
      env: { JSAILS_ENCRYPTION_KEYS: `a:${key(1)}` },
    });
    try {
      await encryptionUnit(first).unit.start();
    } finally {
      await first.close();
    }
    const production = await testPlugin(database({ file: vault.file, models: () => [Vault] }), {
      env: { JSAILS_ENCRYPTION_KEYS: `b:${key(2)}` },
    });
    try {
      await assert.rejects(encryptionUnit(production).unit.start(), (error: unknown) =>
        EncryptionErrors.is(error, 'key_not_in_ring'),
      );
    } finally {
      await production.close();
    }
    const warnings: string[] = [];
    const onWarning = (warning: Error & { code?: string }) => {
      if (warning.code === 'JSAILS_ENCRYPTION') warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    const development = await testPlugin(database({ file: vault.file, models: () => [Vault] }), {
      env: { NODE_ENV: 'development', JSAILS_ENCRYPTION_KEYS: `b:${key(2)}` },
    });
    try {
      const { unit } = encryptionUnit(development);
      await unit.start();
      assert.equal(unit.ready(), false);
      // A warning is emitted on the next tick.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? '', /enc_vaults/);
    } finally {
      process.off('warning', onWarning);
      await development.close();
    }
  });

  it('fails the boot of an encrypted model without a keyring', async () => {
    await using vault = await vaultFile();
    const run = await testPlugin(database({ file: vault.file, models: () => [Vault] }), {
      env: { NODE_ENV: 'development' },
    });
    try {
      await assert.rejects(encryptionUnit(run).unit.start(), (error: unknown) =>
        EncryptionErrors.is(error, 'missing_keyring'),
      );
    } finally {
      await run.close();
    }
  });

  it('refuses a malformed keyring before any setup, echoing no key', async () => {
    const material = key(3);
    await assert.rejects(
      testPlugin(database({ file: ':memory:', models: () => [Vault] }), {
        env: { JSAILS_ENCRYPTION_KEYS: `a:${material},a:${key(4)}` },
      }),
      (error: unknown) => {
        assert.ok(EncryptionErrors.is(error, 'invalid_keyring'), String(error));
        assert.ok(!`${String(error)}${JSON.stringify(error)}`.includes(material));
        return true;
      },
    );
  });
});
