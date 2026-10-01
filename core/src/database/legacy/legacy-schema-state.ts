/**
 * The tables legacy entities declare on a dialect, read from their metadata
 * alone, and the reconciler confined to those tables: the live schema it
 * compares with is introspected for them only, so no plan ever names another
 * table, whoever owns it.
 */

import { reconcileDataSource, type SchemaPlan } from '../../migrations/reconciler.js';
import type { SchemaState } from '../../migrations/schema-types.js';
import { LegacyDataSource } from './legacy-data-source.js';
import { LegacyErrors } from './legacy-errors.js';
import type { LegacyDialect, LegacyHost } from './legacy-host.js';

function unattachedHost(dialect: LegacyDialect): LegacyHost {
  const refuse = (): Promise<never> => Promise.reject(new LegacyErrors.Error('not_attached'));
  return {
    dialect,
    // TypeORM builds no MariaDB metadata without a database name.
    database: 'unattached',
    versionFloor: '',
    lease: refuse,
    transaction: refuse,
    current: () => undefined,
  };
}

/** The declared tables of `entities`; connects to nothing. */
export async function legacySchemaState(
  dialect: LegacyDialect,
  entities: readonly Function[],
): Promise<SchemaState> {
  const dataSource = new LegacyDataSource(unattachedHost(dialect), entities);
  return dataSource.getModelSchema();
}

const sameColumns = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((column) => b.includes(column));

/**
 * `live` with what introspection cannot tell read as declared: SQLite and
 * MariaDB store a `json` column as text, and TypeORM lists an index's columns
 * in table order on PostgreSQL.
 */
function asDeclared(live: SchemaState, desired: SchemaState): SchemaState {
  const declared = new Map(desired.tables.map((table) => [table.name, table]));
  return {
    ...live,
    tables: live.tables.map((table) => {
      const model = declared.get(table.name);
      if (model === undefined) return table;
      return {
        ...table,
        columns: table.columns.map((column) => {
          const same = model.columns.find(({ name }) => name === column.name);
          return column.type === 'text' && same?.type === 'json'
            ? { ...column, type: 'json' as const }
            : column;
        }),
        ...(table.indexes === undefined
          ? {}
          : {
              indexes: table.indexes.map((index) => {
                const same = model.indexes?.find(({ name }) => name === index.name);
                return same !== undefined && sameColumns(same.columns, index.columns)
                  ? { ...index, columns: same.columns }
                  : index;
              }),
            }),
      };
    }),
  };
}

/** The plan, destructive changes included, that brings the entities' own tables up to date. */
export async function planLegacySchema(dataSource: LegacyDataSource): Promise<SchemaPlan> {
  const desired = await dataSource.getModelSchema();
  const onlyTables = desired.tables.map((table) => table.name);
  return reconcileDataSource(
    {
      getModelSchema: () => desired,
      getLiveSchema: async () =>
        asDeclared(await dataSource.getLiveSchema({ onlyTables }), desired),
    },
    { allowDestructive: true },
  );
}
