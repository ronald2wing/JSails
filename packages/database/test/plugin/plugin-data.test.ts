/**
 * A plugin's data: the models of a gated plugin are bound beside the
 * application's, and `context.data` opens a handle on what the plugin owns and
 * was granted and on nothing else. A plugin whose models cannot be bound loses
 * its own data only.
 */

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { describe, it, type TestContext } from 'node:test';

import { createApplication, createLoadedApp } from 'jsails';
import {
  definePlugin,
  lazy,
  pluginDataToken,
  type PluginData,
  type PluginModel,
  type PluginSource,
  type ResolvedPlugin,
} from 'jsails/kernel';
import type { PluginManifestV1 } from 'jsails/plugins';

import {
  ApplicationRecord,
  database,
  databaseToken,
  JsailsDataSource,
  pluginData,
} from '../../src/index.js';
import { resolveDatabaseConfig } from '../../src/engine/index.js';
import { column, defineModel, type ModelTarget } from '../../src/model/index.js';
import { declaredTables } from '../../src/schema/declared-tables.js';
import { createTableStatements } from '../../src/schema/emit.js';
import { unguarded } from '../../src/unguarded/index.js';

class Page extends ApplicationRecord {
  declare id: number;
  declare title: string;
}
defineModel(Page, { table: 'site_pages', columns: { title: column.string(50) } });

class Member extends ApplicationRecord {
  declare id: number;
  declare email: string;
}
defineModel(Member, { table: 'site_members', columns: { email: column.string(50) } });

class Note extends ApplicationRecord {
  declare id: number;
  declare text: string;
}
defineModel(Note, { table: 'acme_notes', columns: { text: column.string(50) } });

/** A plugin model that claims a table of the site. */
class Stolen extends ApplicationRecord {
  declare id: number;
  declare email: string;
}
defineModel(Stolen, { table: 'site_members', columns: { email: column.string(50) } });

/** Plugin models that declare what only a model of the app can. */
class Paper extends ApplicationRecord {
  declare id: number;
}
defineModel(Paper, {
  table: 'paper_sheets',
  columns: {},
  attachments: { scan: { kind: 'one' } },
});

class Vault extends ApplicationRecord {
  declare id: number;
  declare secret: string;
}
defineModel(Vault, {
  table: 'vault_secrets',
  columns: { secret: column.string(64, { encrypted: { mode: 'random' } }) },
});

/** A plugin model the test binds to a data source of its own. */
class Held extends ApplicationRecord {
  declare id: number;
}
defineModel(Held, { table: 'held_rows', columns: {} });

/** A plugin model outside every prefix, with the name of a site model. */
const Twin = (() => {
  class Page extends ApplicationRecord {
    declare id: number;
  }
  return defineModel(Page, { table: 'twin_pages', columns: {} }) as unknown as PluginModel;
})();

function supplied(
  id: string,
  permissions: readonly string[],
  tablePrefix: string,
  models: () => readonly PluginModel[],
  received: (data: PluginData) => void,
): ResolvedPlugin {
  const manifest: PluginManifestV1 = {
    manifestVersion: 1,
    id,
    version: '1.0.0',
    name: id,
    summary: 'A plugin the tests build.',
    publisher: 'acme',
    jsailsCompat: '^1.0.0',
    apiTier: 'stable',
    browserSafe: false,
    permissions,
    plugins: [],
    entry: './index.mjs',
    marketplace: false,
    schema: { tablePrefix },
  };
  return {
    manifest,
    origin: 'lock',
    grants: permissions,
    load: async () =>
      definePlugin({
        name: id,
        ...(permissions.includes('data.own')
          ? { schema: lazy(async () => ({ default: { models: models() } })) }
          : {}),
        setup: ({ data }) => received(data),
      })(),
  };
}

/** Boot an app on an in-memory database with `plugins` from a source; its tables exist. */
async function boot(t: TestContext, plugins: readonly ResolvedPlugin[]): Promise<JsailsDataSource> {
  const source: PluginSource = { name: 'fixtures', resolve: async () => ({ plugins }) };
  const app = await createApplication(
    createLoadedApp(
      {
        rootDir: tmpdir(),
        port: 0,
        plugins: {
          use: [database({ file: ':memory:', models: () => [Page, Member] })],
          sources: [source],
        },
      },
      { cwd: tmpdir() },
    ),
    { env: { NODE_ENV: 'test' } },
  );
  t.after(() => app.close());
  assert.equal(app.services.has(pluginDataToken), true);
  const dataSource = await app.services.get(databaseToken).get();
  const conn = await unguarded(dataSource).lease();
  try {
    for (const table of declaredTables(dataSource.models, 'sqlite')) {
      for (const statement of createTableStatements(table, 'sqlite')) await conn.query(statement);
    }
  } finally {
    await conn.release();
  }
  return dataSource;
}

describe('a gated plugin and its data', () => {
  it('reads and writes the models it owns, which are bound beside the site models', async (t) => {
    let data: PluginData | undefined;
    const dataSource = await boot(t, [
      supplied(
        'acme',
        ['data.own'],
        'acme_',
        () => [Note],
        (given) => (data = given),
      ),
    ]);
    assert.deepEqual(dataSource.models, [Page, Member, Note]);
    assert.ok(data !== undefined);
    const handle = await pluginData(data);
    await handle.insertAll<Note>(Note, [{ text: 'own' }]);
    assert.deepEqual(
      (await handle.query(Note).getMany()).map(({ text }) => text),
      ['own'],
    );
    for (const model of [Page, Member] as ModelTarget[]) {
      assert.throws(() => handle.read(model), { code: 'data_source.not_granted' });
      assert.throws(() => handle.query(model), { code: 'data_source.not_granted' });
    }
    assert.throws(() => handle.model('Member'), {
      code: 'data_source.unresolved_grant',
      context: { model: 'Member', problem: 'not_granted' },
    });
    assert.throws(() => handle.model('not an identifier'), {
      code: 'data_source.unresolved_grant',
      context: { model: '_', problem: 'not_granted' },
    });
  });

  it('reads a model data.read names and writes one data.write names, by name', async (t) => {
    let data: PluginData | undefined;
    await boot(t, [
      supplied(
        'acme',
        ['data.read:Page', 'data.write:Member'],
        'acme_',
        () => [Note],
        (given) => (data = given),
      ),
    ]);
    await Page.create({ title: 'home' });
    assert.ok(data !== undefined);
    const handle = await pluginData(data);
    const page = handle.model('Page');
    assert.equal(page, Page);
    const [row] = await handle.read<Page>(page).getMany();
    assert.equal(row?.title, 'home');
    assert.equal(row instanceof Page, false);
    assert.throws(() => handle.query(page), {
      code: 'data_source.not_granted',
      context: { model: 'Page', access: 'write' },
    });
    assert.deepEqual(
      await handle.insertAll<Member>(handle.model('Member'), [{ email: 'a@example.com' }]),
      { affected: 1 },
    );
  });

  it('refuses a grant that names no model, or more than one', async (t) => {
    let missing: PluginData | undefined;
    let ambiguous: PluginData | undefined;
    await boot(t, [
      supplied(
        'one',
        ['data.read:Nothing'],
        'one_',
        () => [],
        (given) => (missing = given),
      ),
      supplied(
        'two',
        ['data.read:Page'],
        'two_',
        () => [],
        (given) => (ambiguous = given),
      ),
      supplied(
        'twin',
        ['data.own'],
        'twin_',
        () => [Twin],
        () => undefined,
      ),
    ]);
    assert.ok(missing !== undefined && ambiguous !== undefined);
    await assert.rejects(pluginData(missing), {
      code: 'data_source.unresolved_grant',
      context: { model: 'Nothing', problem: 'missing' },
    });
    await assert.rejects(pluginData(ambiguous), {
      code: 'data_source.unresolved_grant',
      context: { model: 'Page', problem: 'ambiguous' },
    });
  });

  it('leaves a plugin that claims a table it does not own without data, and the site with its', async (t) => {
    const received = new Map<string, PluginData>();
    const dataSource = await boot(t, [
      supplied(
        'site',
        ['data.own'],
        'site_',
        () => [Stolen],
        (given) => received.set('site', given),
      ),
      supplied(
        'stray',
        ['data.own'],
        'stray_',
        () => [Note],
        (given) => received.set('stray', given),
      ),
      supplied(
        'broken',
        ['data.own'],
        'broken_',
        () => {
          throw new Error('schema module');
        },
        (given) => received.set('broken', given),
      ),
    ]);
    assert.deepEqual(dataSource.models, [Page, Member]);
    for (const [id, model] of [
      ['site', 'Stolen'],
      ['stray', 'Note'],
    ] as const) {
      await assert.rejects(pluginData(received.get(id)!), {
        code: 'data_source.table_not_owned',
        context: { model },
      });
    }
    await assert.rejects(pluginData(received.get('broken')!), { message: 'schema module' });
    assert.equal((await Page.create({ title: 'still here' })).title, 'still here');
  });
});

describe('a plugin whose models the data source refuses', () => {
  it('loses its own data, whatever the refusal, and takes nobody else down', async (t) => {
    const elsewhere = new JsailsDataSource({
      config: resolveDatabaseConfig({ file: ':memory:' }, { env: {}, root: tmpdir() }),
      models: [Held],
    });
    t.after(() => elsewhere.close());
    const received = new Map<string, PluginData>();
    const owner = (id: string, model: PluginModel): ResolvedPlugin =>
      supplied(
        id,
        ['data.own'],
        `${id}_`,
        () => [model],
        (given) => received.set(id, given),
      );
    const dataSource = await boot(t, [
      owner('paper', Paper),
      owner('vault', Vault),
      owner('held', Held),
      owner('acme', Note),
    ]);
    assert.deepEqual(dataSource.models, [Page, Member, Note]);
    assert.equal((await Page.create({ title: 'still here' })).title, 'still here');
    const handle = await pluginData(received.get('acme')!);
    assert.deepEqual(await handle.insertAll<Note>(Note, [{ text: 'own' }]), { affected: 1 });
    for (const [id, model, feature] of [
      ['paper', 'Paper', 'attachments'],
      ['vault', 'Vault', 'encrypted_columns'],
    ] as const) {
      await assert.rejects(pluginData(received.get(id)!), {
        code: 'data_source.unsupported_plugin_model',
        context: { model, feature },
      });
    }
    await assert.rejects(pluginData(received.get('held')!), {
      code: 'data_source.already_bound',
      context: { model: 'Held' },
    });
  });
});

describe('a code plugin and its data', () => {
  it('opens the models it contributes, when the app lists them', async (t) => {
    let data: PluginData | undefined;
    const site = definePlugin({
      name: 'site',
      schema: lazy(async () => ({ default: { models: [Page] } })),
      setup: (context) => {
        data = context.data;
      },
    });
    const app = await createApplication(
      createLoadedApp(
        {
          rootDir: tmpdir(),
          port: 0,
          plugins: { use: [site(), database({ file: ':memory:', models: () => [Page, Member] })] },
        },
        { cwd: tmpdir() },
      ),
      { env: { NODE_ENV: 'test' } },
    );
    t.after(() => app.close());
    assert.ok(data !== undefined);
    const handle = await pluginData(data);
    assert.doesNotThrow(() => handle.query(Page));
    assert.throws(() => handle.query(Member), { code: 'data_source.not_granted' });
  });

  it('reports an app without the data layer, and a handle of another maker', async (t) => {
    let data: PluginData | undefined;
    const site = definePlugin({
      name: 'site',
      setup: (context) => {
        data = context.data;
      },
    });
    const app = await createApplication(
      createLoadedApp(
        { rootDir: tmpdir(), port: 0, plugins: { use: [site()] } },
        { cwd: tmpdir() },
      ),
      { env: { NODE_ENV: 'test' } },
    );
    t.after(() => app.close());
    assert.ok(data !== undefined);
    await assert.rejects(pluginData(data), { code: 'plugin.data_unavailable' });
    await assert.rejects(pluginData({ open: async () => ({}) }), {
      code: 'data_source.duplicate_package',
    });
  });
});
