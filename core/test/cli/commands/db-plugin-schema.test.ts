/**
 * Tests for `db:push`/`db:diff` over the legacy entities of enabled plugins:
 * their `schema.entities` and a `definePlugin` instance's lazy `schema`
 * contribution, without calling plugin `setup`, beside those the database
 * config declares. The plugins are the kernel's plugin graph in safe mode: a
 * managed app contributes the plugins its config declares and nothing else,
 * and legacy `extensions` contribute as `plugins.use` does. Every other table
 * is left alone, whatever the flags. With every first-party plugin in
 * `plugins.use`, and the models of those on the data layer in the database
 * config, `db:push` creates each declared table on an empty database.
 */

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';

import {
  runDbDiff,
  runDbPush,
  type DbDiffCommandOptions,
  type DbPushCommandOptions,
} from '../../../src/cli/commands/db.js';
import { LegacyErrors } from '../../../src/database/legacy/legacy-errors.js';
import { PluginErrors } from '../../../src/plugins/contract/errors.js';
import { bundleManifestJson } from '../../plugins/manifest-fixture.js';

/** The environment the in-process commands run in. */
const COMMAND_ENV = { JSAILS_ENV: 'development', NODE_ENV: 'development' } as const;

const fixtureRoot = mkdtempSync(
  join(fileURLToPath(new URL('../..', import.meta.url)), 'schema-plugin-'),
);

after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function openDatabase(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath);
}

const NOTIFICATIONS_MODULE = new URL(
  '../../../../../packages/notifications/dist/src/database/index.js',
  import.meta.url,
).href;

/** Source of `legacyPlugin`, a `JsailsPlugin` that owns the `jsails_notifications` entity. */
const LEGACY_PLUGIN = `import { notificationEntities } from ${JSON.stringify(NOTIFICATIONS_MODULE)};
const legacyPlugin = {
  name: 'legacy-owner',
  schema: { entities: notificationEntities },
  setup() { throw new Error('setup ran'); },
};
`;

/** Create a live table no declaration knows, as another migrator would. */
function seedForeignTable(dbPath: string, name: string): void {
  const db = openDatabase(dbPath);
  try {
    db.exec(`CREATE TABLE "${name}" ("id" varchar(36) PRIMARY KEY NOT NULL, "email" varchar(255))`);
  } finally {
    db.close();
  }
}

function readTables(dbPath: string): string[] {
  if (!existsSync(dbPath)) return [];
  const db = openDatabase(dbPath);
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => String(row['name']));
  } finally {
    db.close();
  }
}

/** Flags that change nothing; a test states the ones it is about. */
const PUSH: DbPushCommandOptions = {
  approve: [],
  approveAll: false,
  release: false,
  strict: false,
  json: false,
  allowDestructive: false,
};
const DIFF: DbDiffCommandOptions = { json: false, sql: false };

function writeFixture(name: string): {
  dir: string;
  configPath: string;
  appConfigPath: string;
  dbPath: string;
} {
  const dir = mkdtempSync(join(fixtureRoot, `${name}-`));
  const dbPath = join(dir, 'data.db');
  const pluginPath = join(dir, 'plugin.mjs');
  const appConfigPath = join(dir, 'jsails.app.js');
  const configPath = join(dir, 'jsails.database.js');

  writeFileSync(pluginPath, `${LEGACY_PLUGIN}export default () => legacyPlugin;\n`);
  writeFileSync(
    appConfigPath,
    `export default { plugins: { use: [${JSON.stringify(pathToFileURL(pluginPath).href)}] } };\n`,
  );
  writeFileSync(
    configPath,
    `import { defineSchemaConfig } from '@jsails/database/schema';\nexport default defineSchemaConfig({ database: { file: ${JSON.stringify(dbPath)} } });\n`,
  );
  return { dir, configPath, appConfigPath, dbPath };
}

describe('schema discovery from enabled plugins', () => {
  it('creates plugin-owned tables without listing entities', async () => {
    const fixture = writeFixture('enabled');
    const code = await runDbPush(
      fixture.configPath,
      { ...PUSH, appConfigPath: fixture.appConfigPath },
      COMMAND_ENV,
    );
    assert.equal(code, 0);
    const tables = readTables(fixture.dbPath);
    assert.ok(tables.includes('jsails_notifications'));
  });

  it('creates no plugin tables when the plugin is not enabled', async () => {
    const fixture = writeFixture('disabled');
    const appConfigPath = join(fixture.dir, 'empty.app.js');
    writeFileSync(appConfigPath, 'export default {};\n');
    const code = await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV);
    assert.equal(code, 0);
    const tables = readTables(fixture.dbPath);
    assert.equal(tables.includes('jsails_notifications'), false);
  });
});

describe('schema contributions of definePlugin instances', () => {
  /**
   * An app config enabling one kernel plugin whose lazy `schema` module
   * default-exports `contribution` (source text over `notificationEntities`), and
   * whose setup throws, so a test proves the commands never run it.
   */
  function writeKernelPluginApp(dir: string, contribution: string): string {
    const kernelModule = fileURLToPath(new URL('../../../src/kernel/index.js', import.meta.url));
    const schemaPath = join(dir, 'owner-schema.mjs');
    writeFileSync(
      schemaPath,
      `import { notificationEntities } from ${JSON.stringify(NOTIFICATIONS_MODULE)};\nexport default ${contribution};\n`,
    );
    const pluginPath = join(dir, 'owner-plugin.mjs');
    writeFileSync(
      pluginPath,
      [
        `import { definePlugin, lazy } from ${JSON.stringify(pathToFileURL(kernelModule).href)};`,
        'export default definePlugin({',
        "  name: 'owner',",
        `  schema: lazy(() => import(${JSON.stringify(pathToFileURL(schemaPath).href)})),`,
        "  setup() { throw new Error('setup ran'); },",
        '});',
        '',
      ].join('\n'),
    );
    const appConfigPath = join(dir, 'kernel.app.js');
    writeFileSync(
      appConfigPath,
      `export default { plugins: { use: [${JSON.stringify(pathToFileURL(pluginPath).href)}] } };\n`,
    );
    return appConfigPath;
  }

  it('creates the tables of the models a plugin contributes', async () => {
    const fixture = writeFixture('kernel-models');
    const appConfigPath = writeKernelPluginApp(fixture.dir, '{ models: notificationEntities }');
    const code = await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV);
    assert.equal(code, 0);
    const tables = readTables(fixture.dbPath);
    assert.ok(tables.includes('jsails_notifications'));
    assert.equal(await runDbDiff(fixture.configPath, { ...DIFF, appConfigPath }, COMMAND_ENV), 0);
  });

  it('leaves a plugin the database config lists to the data layer', async () => {
    const fixture = writeFixture('kernel-planned');
    const dataLayer = JSON.stringify(import.meta.resolve('@jsails/database/schema'));
    const model = JSON.stringify(import.meta.resolve('@jsails/database/model'));
    const appConfigPath = writeKernelPluginApp(
      fixture.dir,
      `{
  tables: [(await import(${model})).defineTable({ table: 'owner_rows', columns: {} })],
  dataMigrations: [(await import(${dataLayer})).defineDataMigration({ name: 'fill', async up() {} })],
}`,
    );
    writeFileSync(
      fixture.configPath,
      [
        `import { defineSchemaConfig } from ${dataLayer};`,
        "import owner from './owner-plugin.mjs';",
        `export default defineSchemaConfig({ database: { file: ${JSON.stringify(fixture.dbPath)} }, plugins: [owner()] });`,
        '',
      ].join('\n'),
    );
    assert.equal(await runDbDiff(fixture.configPath, { ...DIFF, appConfigPath }, COMMAND_ENV), 0);
    assert.equal(await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV), 0);
    const db = openDatabase(fixture.dbPath);
    try {
      const owners = db.prepare('SELECT * FROM jsails_schema_objects').all();
      assert.deepEqual(
        owners.map((row) => Object.values(row).slice(0, 2)),
        [['owner_rows', 'plugin:owner']],
      );
      const migrations = db.prepare('SELECT owner, name FROM jsails_data_migrations').all();
      assert.deepEqual(
        migrations.map((row) => ({ ...row })),
        [{ owner: 'plugin:owner', name: 'fill' }],
      );
    } finally {
      db.close();
    }
  });

  it('refuses table specs and data migrations of a plugin the config does not list', async () => {
    for (const [part, contribution] of [
      ['tables', "{ models: notificationEntities, tables: [{ name: 'owner_rows' }] }"],
      ['dataMigrations', "{ dataMigrations: [{ name: 'backfill' }] }"],
    ] as const) {
      const fixture = writeFixture(`kernel-${part}`);
      const appConfigPath = writeKernelPluginApp(fixture.dir, contribution);
      for (const run of [
        () => runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV),
        () => runDbDiff(fixture.configPath, { ...DIFF, appConfigPath }, COMMAND_ENV),
      ]) {
        await assert.rejects(
          run(),
          (error: unknown) =>
            PluginErrors.is(error, 'unsupported_contribution') &&
            error.context['plugin'] === 'owner' &&
            error.context['part'] === part,
        );
      }
      assert.deepEqual(readTables(fixture.dbPath), []);
    }
  });
});

describe('tables the legacy entities do not own', () => {
  it('stay, whatever a plugin declares and the flags allow', async () => {
    const fixture = writeFixture('foreign');
    seedForeignTable(fixture.dbPath, 'owned_user');
    seedForeignTable(fixture.dbPath, 'someone_elses');
    const pluginPath = join(fixture.dir, 'owner-plugin.mjs');
    writeFileSync(
      pluginPath,
      "export default () => ({ name: 'owner', schema: { unmanagedTables: ['owned_user'] }, setup() {} });\n",
    );
    writeFileSync(
      fixture.appConfigPath,
      readFileSync(fixture.appConfigPath, 'utf8').replace(
        ']] } };',
        `], ${JSON.stringify(pathToFileURL(pluginPath).href)}] } };`,
      ),
    );
    const { appConfigPath } = fixture;
    for (const allowDestructive of [false, true]) {
      const options = { ...PUSH, allowDestructive, appConfigPath };
      assert.equal(await runDbPush(fixture.configPath, options, COMMAND_ENV), 0);
      const tables = readTables(fixture.dbPath);
      for (const table of ['owned_user', 'someone_elses', 'jsails_notifications']) {
        assert.ok(tables.includes(table), table);
      }
    }
  });

  it('are never planned for an entity class that is not a legacy entity', async () => {
    const fixture = writeFixture('not-legacy');
    const typeorm = import.meta.resolve('typeorm');
    const pluginPath = join(fixture.dir, 'owner-plugin.mjs');
    writeFileSync(
      pluginPath,
      [
        `import { Entity, PrimaryGeneratedColumn } from ${JSON.stringify(typeorm)};`,
        'class Own {}',
        "Entity('app_own')(Own);",
        "PrimaryGeneratedColumn()(Own.prototype, 'id');",
        "export default () => ({ name: 'owner', schema: { entities: [Own] }, setup() {} });",
        '',
      ].join('\n'),
    );
    const appConfigPath = join(fixture.dir, 'owner.app.js');
    writeFileSync(
      appConfigPath,
      `export default { plugins: { use: [${JSON.stringify(pathToFileURL(pluginPath).href)}] } };\n`,
    );
    await assert.rejects(
      runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV),
      (error: unknown) => LegacyErrors.is(error, 'table_not_allowed'),
    );
    assert.ok(!readTables(fixture.dbPath).includes('app_own'));
  });
});

describe('schema discovery reads the config, never plugin state', () => {
  it('pushes a managed app in safe mode: a bundle on disk is never imported', async () => {
    const fixture = writeFixture('managed-safe');
    const versionDir = join(fixture.dir, 'storage', 'plugins', 'state-plugin', '1.0.0');
    mkdirSync(versionDir, { recursive: true });
    writeFileSync(
      join(versionDir, 'manifest.json'),
      `${JSON.stringify(
        bundleManifestJson({
          id: 'state-plugin',
          version: '1.0.0',
          jsailsCompat: '^0.1.0',
          entry: './index.mjs',
        }),
      )}\n`,
    );
    writeFileSync(
      join(versionDir, 'index.mjs'),
      "globalThis.__dbSchemaBundleImported = true;\nexport default { name: 'state-plugin', setup() {} };\n",
    );
    const appConfigPath = join(fixture.dir, 'managed.app.js');
    writeFileSync(
      appConfigPath,
      [
        'export default {',
        '  plugins: {',
        "    activation: { mode: 'managed' },",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    const code = await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV);
    assert.equal(code, 0);
    const probe = globalThis as { __dbSchemaBundleImported?: true };
    assert.equal(probe.__dbSchemaBundleImported, undefined);
  });

  it('collects the schema of legacy extensions as well as plugins.use', async () => {
    const fixture = writeFixture('extensions');
    const appConfigPath = join(fixture.dir, 'extensions.app.js');
    writeFileSync(
      appConfigPath,
      `${LEGACY_PLUGIN}export default { extensions: [legacyPlugin] };\n`,
    );
    const code = await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV);
    assert.equal(code, 0);
    assert.ok(readTables(fixture.dbPath).includes('jsails_notifications'));
  });
});

describe('db:push with every first-party plugin in plugins.use', () => {
  const packagesRoot = fileURLToPath(new URL('../../../../../packages/', import.meta.url));
  const coreDist = fileURLToPath(new URL('../../../src/', import.meta.url));

  /**
   * How each first-party plugin is constructed: a module body over `m` (the
   * package's built entry), `dep(name)` (another package's) and `core(path)`
   * (a built core module). The set must equal the packages that ship a
   * manifest, so a new first-party plugin fails here until it is added.
   */
  const CONSTRUCT: Readonly<Record<string, string>> = {
    admin: 'm.adminPlugin(m.defineAdminPanel({ authorize: () => false, adminPlugins: [] }))',
    auth: 'm.authPlugin()',
    blog: 'm.blogPlugin()',
    cache: "m.cachePlugin({ store: 'memory' })",
    config:
      "m.configPlugin({ sets: [m.defineConfig('test.site', { fields: { title: m.text({ default: 'x' }) } })] })",
    diagnostics: 'm.diagnosticsPlugin()',
    filesystem: "m.filesystemPlugin({ disks: { memory: { driver: 'memory' } } })",
    flags: 'm.flagsPlugin()',
    jobs: 'm.jobs()',
    live: "m.livePlugin({ registry: (await core('live/index.js')).createPublicationRegistry(), allowedOrigins: ['http://localhost'] })",
    logging: 'm.loggingPlugin()',
    mail: 'm.mailPlugin({ allowMemory: true })',
    notifications: 'm.notificationsPlugin({ mail: true })',
    tenancy: 'm.tenancyPlugin({ resolveTenant: () => null })',
    theme: 'm.themePlugin()',
    webhook:
      "m.webhookPlugin({ endpoints: [{ id: 'hook', path: '/webhooks/hook', secret: 'test-only-signing-secret', onEvent() {} }] })",
  };

  /** The models the database config lists: the package entry that exports them, and their name. */
  const MODELS = [
    ['config/dist/src/database/index.js', 'configModels'],
    ['flags/dist/src/database/index.js', 'flagsModels'],
    ['tenancy/dist/src/index.js', 'tenancyModels'],
  ] as const;

  /** The first-party packages that ship a manifest, with their declared table prefix. */
  function firstParty(): readonly { readonly dir: string; readonly tablePrefix?: string }[] {
    return readdirSync(packagesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(packagesRoot, entry.name, 'package.json'))
      .filter((path) => existsSync(path))
      .map((path) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
      .flatMap((pkg) => {
        const manifest = pkg['jsails'] as
          { readonly schema?: { readonly tablePrefix?: string } } | undefined;
        if (manifest === undefined) return [];
        const dir = (pkg['name'] as string).replace(/^@jsails\//, '');
        const tablePrefix = manifest.schema?.tablePrefix;
        return [tablePrefix === undefined ? { dir } : { dir, tablePrefix }];
      })
      .sort((a, b) => a.dir.localeCompare(b.dir));
  }

  it('creates every declared plugin table on an empty database', async () => {
    const plugins = firstParty();
    assert.deepEqual(
      plugins.map(({ dir }) => dir),
      Object.keys(CONSTRUCT).sort(),
    );
    const fixture = writeFixture('first-party');
    const uses = plugins.map(({ dir }) => {
      const wrapper = join(fixture.dir, `use-${dir}.mjs`);
      writeFileSync(
        wrapper,
        [
          `const dep = (name) => import(new URL(name + '/dist/src/index.js', ${JSON.stringify(pathToFileURL(packagesRoot).href)}).href);`,
          `const core = (path) => import(new URL(path, ${JSON.stringify(pathToFileURL(coreDist).href)}).href);`,
          `const m = await dep(${JSON.stringify(dir)});`,
          `export default async () => ${CONSTRUCT[dir] as string};`,
          '',
        ].join('\n'),
      );
      return pathToFileURL(wrapper).href;
    });
    const appConfigPath = join(fixture.dir, 'first-party.app.js');
    writeFileSync(appConfigPath, `export default { plugins: { use: ${JSON.stringify(uses)} } };\n`);
    writeFileSync(
      fixture.configPath,
      [
        "import { defineSchemaConfig } from '@jsails/database/schema';",
        ...MODELS.map(
          ([path, name]) =>
            `import { ${name} } from ${JSON.stringify(new URL(path, pathToFileURL(packagesRoot)).href)};`,
        ),
        `export default defineSchemaConfig({ database: { file: ${JSON.stringify(fixture.dbPath)} }, models: [${MODELS.map(([, name]) => `...${name}`).join(', ')}] });`,
        '',
      ].join('\n'),
    );
    const code = await runDbPush(fixture.configPath, { ...PUSH, appConfigPath }, COMMAND_ENV);
    assert.equal(code, 0);
    const tables = readTables(fixture.dbPath);
    assert.ok(tables.includes('jsails_tenants'));
    const prefixes = plugins.flatMap(({ tablePrefix }) => tablePrefix ?? []);
    assert.ok(prefixes.length > 0);
    for (const prefix of prefixes) {
      assert.ok(
        tables.some((table) => table.startsWith(prefix)),
        `no table starts with ${prefix}`,
      );
    }
    assert.equal(await runDbDiff(fixture.configPath, { ...DIFF, appConfigPath }, COMMAND_ENV), 0);
  });
});
