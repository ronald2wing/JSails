/**
 * What a schema config opens for core's built-in commands: the application's
 * data source (`jsails console`), the schema connection of the legacy phase
 * (`db:push`, `db:diff`), and the declared tables (`jsails describe`), which
 * need no connection.
 */

import { keyringFromEnv } from '../encryption/keyring.js';
import type { DatabaseConfig } from '../engine/config.js';
import { createEngine } from '../engine/create-engine.js';
import { dataSourceHost } from '../legacy/data-source-host.js';
import { legacyHost } from '../legacy/legacy-host.js';
import { modelSpec, type ModelTarget } from '../model/index.js';
import { JsailsDataSource } from '../record/data-source.js';
import { declaredTables } from '../schema/declared-tables.js';
import { sourceModels } from '../schema/schema-source.js';
import type { Seeder } from '../testing/seeders.js';
import {
  commandDatabase,
  commandSource,
  type DescribedSchema,
  type OpenedDatabase,
  type OpenedSchema,
  type SchemaCommandConfig,
  type SchemaCommandIo,
} from './schema-commands.js';

/** Open the application's data source on its own connection. */
export async function openDatabase(
  config: SchemaCommandConfig,
  io: SchemaCommandIo,
): Promise<OpenedDatabase> {
  const source = await commandSource(config, io);
  const { config: database } = source;
  const models = sourceModels(source);
  const keyring = keyringFromEnv(io.env);
  const dataSource = new JsailsDataSource({
    config: database,
    models,
    ...(keyring === undefined ? {} : { keyring }),
  });
  let detach: (() => Promise<void>) | undefined;
  try {
    detach = await config.legacyEntities?.attach(dataSourceHost(dataSource));
  } catch (error) {
    await dataSource.close();
    throw error;
  }
  const byName: Record<string, ModelTarget> = {};
  for (const model of models) byName[modelSpec(model).name] = model;
  return {
    dialect: database.dialect,
    dataSource,
    models: Object.freeze(byName),
    async close() {
      await detach?.();
      await dataSource.close();
    },
  };
}

/** Run `seeders`, or those `options` names, in order, each in a transaction of its own. */
export async function seedDatabase(
  config: SchemaCommandConfig,
  seeders: readonly unknown[],
  options: { readonly names?: readonly string[] },
  io: SchemaCommandIo,
): Promise<readonly string[]> {
  const { runSeeders } = await import('../testing/seeders.js');
  const { dataSource, close } = await openDatabase(config, io);
  try {
    return await runSeeders(
      dataSource as JsailsDataSource,
      // Checked by `runSeeders`.
      seeders as readonly Seeder[],
      options.names === undefined ? {} : { only: options.names },
    );
  } finally {
    await close();
  }
}

/**
 * The connections the legacy phase holds at once: the schema lock's session,
 * the executor's (or a data migration's) runner, and the transaction that
 * runner opens.
 */
const LEGACY_PHASE_CONNECTIONS = 3;

/**
 * Open the schema connection (`migrationUrl ?? url`) as a legacy host, with no
 * statement timeout. Unlike a push it holds several connections, so a smaller
 * application pool does not bound it.
 */
export async function openSchemaHost(
  config: Pick<SchemaCommandConfig, 'database'>,
  io: SchemaCommandIo,
): Promise<OpenedSchema> {
  const database = commandDatabase(config, io);
  const connection = database.migration ?? database.connection;
  const schemaConfig: DatabaseConfig = Object.freeze({
    ...database,
    ...(connection === undefined ? {} : { connection }),
    pool: Object.freeze({ max: Math.max(database.pool.max, LEGACY_PHASE_CONNECTIONS) }),
    statementTimeoutMs: 0,
  });
  const engine = await createEngine(schemaConfig);
  return {
    host: legacyHost(schemaConfig, () => Promise.resolve(engine)),
    close: () => engine.close(),
  };
}

/** The dialect the config selects, or SQLite's when the environment selects no database. */
function describedDialect(
  config: SchemaCommandConfig,
  io: SchemaCommandIo,
): DatabaseConfig['dialect'] {
  try {
    return commandDatabase(config, io).dialect;
  } catch {
    // Describing the declared schema needs no database, so a missing one is no failure.
    return 'sqlite';
  }
}

/** The declared tables, those of the plugins included. */
export async function describeSchema(
  config: SchemaCommandConfig,
  io: SchemaCommandIo,
): Promise<DescribedSchema> {
  const dialect = describedDialect(config, io);
  const plugins = await config.plugins();
  const models = sourceModels({
    models: config.models,
    ...(plugins === undefined ? {} : { plugins }),
  });
  const tables = declaredTables(models, dialect).map((table) => ({
    name: table.name,
    columns: table.columns.map((column) => ({
      name: column.name,
      type: column.type,
      nullable: column.nullable,
      ...(table.primaryKey.includes(column.name) ? { primaryKey: true } : {}),
    })),
    indexes: table.indexes.map(({ name, columns, unique }) => ({ name, columns, unique })),
    foreignKeys: table.foreignKeys.map(
      ({ name, columns, referencedTable, referencedColumns, onDelete }) => ({
        name,
        columns,
        referencedTable,
        referencedColumns,
        ...(onDelete === undefined ? {} : { onDelete }),
      }),
    ),
  }));
  return { dialect, tables };
}
