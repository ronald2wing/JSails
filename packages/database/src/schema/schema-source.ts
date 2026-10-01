/**
 * What a push, a diff or a boot check works from: a resolved database
 * configuration, the models (and data migrations) of the primary owner, and,
 * for a push of a whole application, every plugin owner beside it. A schema
 * config module or a test builds one directly.
 *
 * The shared steps live here too: checking a source before any connection
 * opens, opening the dedicated schema connection, and planning over a
 * connection that is already open.
 */

import { assertSealedContinuity } from '../encryption/encryption-continuity.js';
import { readEncryptionLedger } from '../encryption/encryption-ledger.js';
import { MEMORY_DATABASE, type DatabaseConfig } from '../engine/config.js';
import type { Conn, Dialect, Engine } from '../engine/contract.js';
import { createEngine } from '../engine/create-engine.js';
import { modelDefinition, type ModelTarget, type TableState } from '../model/index.js';
import { orderDataMigrations, type DataMigration } from './data-migrations.js';
import { declaredTables } from './declared-tables.js';
import { introspect } from './introspect.js';
import { SchemaErrors } from './schema-errors.js';
import {
  readMetaKeys,
  readOwnership,
  SCHEMA_META_TABLE,
  SCHEMA_OBJECTS_TABLE,
} from './schema-ledger.js';
import { planSchema, type SchemaPlan } from './schema-plan.js';

/**
 * One owner beside the primary one: a plugin's models, tables and data migrations.
 * @public
 */
export interface OwnerSchema {
  /** `plugin:<name>`, or another owner name. */
  readonly owner: string;
  /** Its models and `defineTable` tables. */
  readonly models?: readonly ModelTarget[];
  readonly dataMigrations?: readonly DataMigration[];
}

/** The database and the schema a push, diff or boot check compares. */
export interface SchemaSource {
  readonly config: DatabaseConfig;
  /** The primary owner's models and `defineTable` tables. */
  readonly models: readonly ModelTarget[];
  /** The primary owner's data migrations. */
  readonly dataMigrations?: readonly DataMigration[];
  /**
   * Every other owner the application declares (its plugins). When given, it
   * is the complete list: a table whose owner is neither the primary owner
   * nor listed, and is not a managed plugin's, is orphaned. Leave it out for a
   * push of one owner alone.
   */
  readonly plugins?: readonly OwnerSchema[];
}

/** One owner of a checked source: its lowered tables and its ordered data migrations. */
export interface CheckedOwner {
  readonly owner: string;
  readonly tables: readonly TableState[];
  readonly migrations: readonly DataMigration[];
}

/** The owner a push manages when none is named: the application. */
export const APP_OWNER = 'app';

const OWNER = /^[A-Za-z0-9_@][A-Za-z0-9_.:@/-]{0,127}$/;

/** Check an owner name: an identifier of at most 128 characters. */
export function checkOwner(owner: unknown): string {
  if (owner === undefined) return APP_OWNER;
  if (typeof owner !== 'string' || !OWNER.test(owner)) {
    throw new SchemaErrors.Error('invalid_options', { field: 'owner' });
  }
  return owner;
}

/** Refuse, by its owner, a class this data layer does not know among `models`. */
function assertModels(owner: string, models: readonly ModelTarget[]): void {
  if (Array.isArray(models) && models.some((model) => modelDefinition(model) === undefined)) {
    throw new SchemaErrors.Error('not_a_model', { owner });
  }
}

/** Lower one owner's models. */
function ownerTables(
  owner: string,
  models: readonly ModelTarget[],
  dialect: Dialect,
): TableState[] {
  assertModels(owner, models);
  return declaredTables(models, dialect);
}

/**
 * Every model of `source`, whichever owner declares it: what a command that
 * works on rows binds. The primary owner's come first.
 */
export function sourceModels(
  source: Pick<SchemaSource, 'models' | 'plugins'>,
): readonly ModelTarget[] {
  const models = new Set(source.models);
  for (const plugin of source.plugins ?? []) {
    assertModels(plugin.owner, plugin.models ?? []);
    for (const model of plugin.models ?? []) models.add(model);
  }
  return [...models];
}

/**
 * Check `source` and lower every owner's models, before any connection
 * opens; the primary owner is `owner` and comes first. Refuses an in-memory
 * SQLite database, which a second connection cannot reach, a plugin owner
 * named twice or like the primary one, a model that is no model of this data
 * layer (a plugin's `schema` slot may still hold TypeORM entities), and data
 * migrations that cannot be ordered. `complete` says whether the source lists
 * every owner.
 */
export function checkSource(
  source: SchemaSource,
  owner: string = APP_OWNER,
): {
  readonly config: DatabaseConfig;
  readonly owners: readonly CheckedOwner[];
  readonly complete: boolean;
} {
  if (source === null || typeof source !== 'object') {
    throw new SchemaErrors.Error('invalid_source', { field: 'source' });
  }
  const { config } = source;
  if (config === null || typeof config !== 'object' || typeof config.dialect !== 'string') {
    throw new SchemaErrors.Error('invalid_source', { field: 'config' });
  }
  if (config.dialect === 'sqlite' && config.file === MEMORY_DATABASE) {
    throw new SchemaErrors.Error('memory_database');
  }
  const owners: CheckedOwner[] = [
    {
      owner,
      tables: ownerTables(owner, source.models, config.dialect),
      migrations: orderDataMigrations(source.dataMigrations ?? []),
    },
  ];
  if (source.plugins !== undefined && !Array.isArray(source.plugins)) {
    throw new SchemaErrors.Error('invalid_source', { field: 'plugins' });
  }
  for (const plugin of source.plugins ?? []) {
    if (plugin === null || typeof plugin !== 'object') {
      throw new SchemaErrors.Error('invalid_source', { field: 'plugins' });
    }
    const name = checkOwner(plugin.owner);
    if (owners.some((entry) => entry.owner === name)) {
      throw new SchemaErrors.Error('invalid_source', { field: 'plugins' });
    }
    owners.push({
      owner: name,
      tables: ownerTables(name, plugin.models ?? [], config.dialect),
      migrations: orderDataMigrations(plugin.dataMigrations ?? []),
    });
  }
  return { config, owners, complete: source.plugins !== undefined };
}

/** The tables of every owner. */
export function declaredOf(owners: readonly CheckedOwner[]): readonly TableState[] {
  return owners.flatMap(({ tables }) => tables);
}

/** Open the dedicated schema connection: `migrationUrl ?? url`, one connection, no statement timeout. */
export function openSchemaEngine(config: DatabaseConfig): Promise<Engine> {
  return createEngine(config, { purpose: 'migration' });
}

/**
 * Plan over an open connection without changing anything: the ledger is read
 * when it exists and treated as empty when it does not. A declaration under
 * which sealed values would no longer authenticate is refused
 * (`column_encryption.aad_changed`), once the plan has refused a table that
 * is not its owner's to read.
 */
export async function planOnConnection(
  conn: Conn,
  dialect: Dialect,
  owners: readonly CheckedOwner[],
  complete: boolean,
  refuseAdoption = false,
): Promise<SchemaPlan> {
  const live = await introspect(conn, dialect);
  const has = (name: string): boolean => live.tables.some((table) => table.name === name);
  const ownership = has(SCHEMA_OBJECTS_TABLE)
    ? await readOwnership(conn, dialect)
    : new Map<string, string>();
  const meta = has(SCHEMA_META_TABLE);
  const managed = meta
    ? new Set(
        [...(await readMetaKeys(conn, dialect, 'managed:'))].map((key) =>
          key.slice('managed:'.length),
        ),
      )
    : new Set<string>();
  const plan = planSchema({
    dialect,
    owners: owners.map(({ owner, tables }) => ({ owner, tables })),
    live,
    ownership,
    complete,
    managed,
    refuseAdoption,
  });
  const sealed = meta ? await readEncryptionLedger(conn, dialect) : new Map();
  await assertSealedContinuity(conn, dialect, declaredOf(owners), live, sealed);
  return plan;
}
