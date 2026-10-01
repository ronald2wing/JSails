/**
 * `defineSchemaConfig({ database, dataMigrations, plugins })`: the database
 * config module of an app on this data layer. The models of the app's
 * `models/` come from its generated registry; `models` adds others. Its
 * default export tells `jsails db:push`, `jsails db:diff` and
 * `jsails db:encrypt` which database to work on, which models and data
 * migrations the app declares, and which plugins own schema beside it, and
 * carries their command modules, so the CLI reaches them through the config
 * it already loads and core never imports this package.
 *
 * Each plugin instance in `plugins` is the owner `plugin:<name>`; its
 * `schema` contribution (models, `defineTable` tables, data migrations) is
 * loaded when a command runs, so declaring a plugin costs nothing until
 * then. Listing `plugins` makes it the complete list: a table owned by a
 * plugin no longer listed, and not a managed plugin's, is reported orphaned
 * and dropped only by its digest.
 *
 * The object is branded with `Symbol.for('jsails.database.schema-config')`,
 * whose value is the command table core dispatches to. The `db:*` commands
 * stay built-in commands rather than ones the `database()` plugin
 * declares, because the old data stack still needs core's `db:push` until
 * DAT-15b retires it.
 */

import { resolve } from 'node:path';

import type { DatabaseOptions } from '../engine/config.js';
import type { ModelTarget } from '../model/index.js';
import { orderDataMigrations, type DataMigration } from '../schema/data-migrations.js';
import { SchemaErrors } from '../schema/schema-errors.js';
import { checkOwner, type OwnerSchema } from '../schema/schema-source.js';
import { isLegacyEntities, type LegacyEntities } from '../legacy/legacy-host.js';
import {
  runDbDiff,
  runDbPush,
  type SchemaCommandConfig,
  type SchemaCommandIo,
  type SchemaCommandTable,
} from './schema-commands.js';

/** The brand of a schema config; its value is the config's command table. */
export const SCHEMA_CONFIG: unique symbol = Symbol.for('jsails.database.schema-config') as never;

/** What {@link defineSchemaConfig} takes. */
export interface SchemaConfigOptions {
  /** The `database()` options: where the database is (secrets come from the environment). */
  readonly database?: DatabaseOptions;
  /** Models whose tables the commands reconcile, beside those of the app's `models/`. */
  readonly models?: readonly ModelTarget[];
  /**
   * The entities of packages that are not on the data layer yet; `db:push`
   * reconciles their tables in a phase of its own.
   */
  readonly legacyEntities?: LegacyEntities;
  /** The owner of these tables in the schema ledger. Default `app`. */
  readonly owner?: string;
  /** The app's data migrations (`defineDataMigration`). */
  readonly dataMigrations?: readonly DataMigration[];
  /** The plugin instances the app uses (`plugins.use`); each owns its contributed schema. */
  readonly plugins?: readonly object[];
}

/** A schema config: the database options, the models and the owner, with the CLI's commands. */
export interface SchemaConfig {
  readonly database: DatabaseOptions;
  /** The models the config states; the commands add the application's own. */
  readonly models: readonly ModelTarget[];
  readonly legacyEntities: LegacyEntities | undefined;
  readonly owner: string;
  readonly dataMigrations: readonly DataMigration[];
  /** `undefined` when the config lists no plugins, so no table counts as orphaned. */
  readonly plugins: readonly object[] | undefined;
  readonly [SCHEMA_CONFIG]: SchemaCommandTable;
}

/** The application's models: the registry of the application the config module belongs to. */
async function appModels(io: SchemaCommandIo): Promise<readonly ModelTarget[]> {
  // Loaded on use: an app's config module is loaded by every command.
  const { appModelsRoot, loadAppModels } = await import('jsails/kernel');
  return loadAppModels({ rootDir: await appModelsRoot(resolve(io.configPath)) });
}

/**
 * Every plugin's schema owner, from its `schema` contribution. An instance
 * listed twice under one name counts once; a plugin that contributes no
 * schema still owns nothing, so it is listed with no models.
 */
async function pluginOwners(plugins: readonly object[]): Promise<readonly OwnerSchema[]> {
  if (plugins.length === 0) return [];
  const { isPluginInstance, loadPluginContribution } = await import('jsails/kernel');
  const owners = new Map<string, OwnerSchema>();
  for (const plugin of plugins) {
    if (!isPluginInstance(plugin)) {
      throw new SchemaErrors.Error('invalid_config_module', { field: 'plugins' });
    }
    const owner = checkOwner(`plugin:${plugin.name}`);
    if (owners.has(owner)) continue;
    const schema = await loadPluginContribution(plugin, 'schema');
    owners.set(
      owner,
      Object.freeze({
        owner,
        models: [...(schema?.models ?? []), ...(schema?.tables ?? [])],
        dataMigrations: orderDataMigrations(schema?.dataMigrations ?? []),
      }),
    );
  }
  return [...owners.values()];
}

/** Declare the database, models and plugins the `db:push`, `db:diff` and `db:encrypt` commands work on. */
export function defineSchemaConfig(options: SchemaConfigOptions): SchemaConfig {
  if (options === null || typeof options !== 'object') {
    throw new SchemaErrors.Error('invalid_config_module', { field: 'options' });
  }
  if (options.models !== undefined && !Array.isArray(options.models)) {
    throw new SchemaErrors.Error('invalid_config_module', { field: 'models' });
  }
  if (options.legacyEntities !== undefined && !isLegacyEntities(options.legacyEntities)) {
    throw new SchemaErrors.Error('invalid_config_module', { field: 'legacyEntities' });
  }
  if (
    options.database !== undefined &&
    (options.database === null || typeof options.database !== 'object')
  ) {
    throw new SchemaErrors.Error('invalid_config_module', { field: 'database' });
  }
  if (options.plugins !== undefined && !Array.isArray(options.plugins)) {
    throw new SchemaErrors.Error('invalid_config_module', { field: 'plugins' });
  }
  const config = {
    database: Object.freeze({ ...options.database }),
    models: Object.freeze([...(options.models ?? [])]),
    legacyEntities: options.legacyEntities,
    owner: checkOwner(options.owner),
    dataMigrations: Object.freeze(orderDataMigrations(options.dataMigrations ?? [])),
    plugins: options.plugins === undefined ? undefined : Object.freeze([...options.plugins]),
  };
  const { plugins } = config;
  /** The config as one command reads it: with the application's own models, the plugins' lazily. */
  const resolved = async (io: SchemaCommandIo): Promise<SchemaCommandConfig> => ({
    ...config,
    models: [...new Set([...(await appModels(io)), ...config.models])],
    plugins: () => (plugins === undefined ? Promise.resolve(undefined) : pluginOwners(plugins)),
  });
  const commands: SchemaCommandTable = {
    'db:push': async (commandOptions, io) => runDbPush(await resolved(io), commandOptions, io),
    'db:diff': async (commandOptions, io) => runDbDiff(await resolved(io), commandOptions, io),
    // Loaded on use: the backfill needs the whole record layer, which the
    // schema commands never load.
    'db:encrypt': async (commandOptions, io) =>
      (await import('./db-encrypt.js')).runDbEncrypt(await resolved(io), commandOptions, io),
    open: async (io) => (await import('./opened-database.js')).openDatabase(await resolved(io), io),
    seed: async (seeders, seedOptions, io) =>
      (await import('./opened-database.js')).seedDatabase(
        await resolved(io),
        seeders,
        seedOptions,
        io,
      ),
    openSchema: async (io) => (await import('./opened-database.js')).openSchemaHost(config, io),
    describe: async (io) =>
      (await import('./opened-database.js')).describeSchema(await resolved(io), io),
    testTarget: async (io) => (await import('./test-database.js')).testTarget(config, io),
    prepareTest: async (testOptions, io) =>
      (await import('./test-database.js')).prepareTestDatabase(await resolved(io), testOptions, io),
  };
  Object.defineProperty(config, SCHEMA_CONFIG, {
    value: Object.freeze(commands),
    enumerable: false,
  });
  return Object.freeze(config) as SchemaConfig;
}
