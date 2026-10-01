/**
 * The legacy phase of `db:push` and `db:diff`: the tables of the package
 * entities that are not on the data layer yet (`legacyEntities()`), reconciled
 * by the TypeORM reconciler on the data layer's schema connection.
 *
 * It runs after the data layer's own phase and plans only the entities' own
 * tables (`legacy-schema-state.ts`), so it never names a table of the
 * application, of the data layer, or of another migrator. It leaves with the
 * last legacy entity. `jsails test` prepares its database through the same
 * phase.
 *
 * It lives apart from the commands in `db.ts` because it loads the migration
 * layer and TypeORM: a database without legacy entities loads neither.
 *
 * `db:push` computes and applies its plan while holding the database's schema
 * lock, so two instances pushing at boot run one after the other and the
 * second sees an up-to-date schema instead of racing the DDL. Then it runs the
 * config module's `dataMigrations`, on the legacy data source.
 */

import type { QueryRunner } from 'typeorm';

import { type Operation } from '../../migrations/operations.js';
import type { SchemaPlan } from '../../migrations/reconciler.js';
import { executeSchemaPlan, PartialSchemaPlanError } from '../../migrations/schema-executor.js';
import { withSchemaLock } from '../../migrations/schema-lock.js';
import { previewSchemaOperations } from '../../migrations/sql-preview.js';
import {
  createDataMigrationRegistry,
  orderDataMigrations,
  type LegacyDataMigration,
} from '../../migrations/data.js';
import { MigrationError } from '../../migrations/schema-types.js';

import { isRecord } from '../../json/shape.js';
import { LegacyDataSource } from '../../database/legacy/legacy-data-source.js';
import type { LegacyHost } from '../../database/legacy/legacy-host.js';
import { planLegacySchema } from '../../database/legacy/legacy-schema-state.js';
import { transactionScopes, type TransactionScope } from '../../database/transaction-scope.js';
import { importFile } from '../../support/project-paths.server.js';
import { legacyDataMigrations } from './legacy-entities.js';

// ---------------------------------------------------------------------------
// Format operations for human-readable output
// ---------------------------------------------------------------------------

/**
 * Render a single operation as a human-readable line. Only table/column/index
 * identifiers already present in the operation are included; no driver-specific
 * type or definition details are surfaced.
 */
export function formatOperation(op: Operation): string {
  switch (op.kind) {
    case 'create_table':
      return `create_table ${op.table.name}`;
    case 'drop_table':
      return `drop_table ${op.table.name}`;
    case 'add_column':
      return `add_column ${op.table}.${op.column.name}`;
    case 'drop_column':
      return `drop_column ${op.table}.${op.column.name}`;
    case 'rename_column':
      return `rename_column ${op.table}.${op.from} -> ${op.to}`;
    case 'rename_table':
      return `rename_table ${op.from} -> ${op.to}`;
    case 'alter_column':
      return `alter_column ${op.table}.${op.column.name}`;
    case 'copy_column':
      return `copy_column ${op.table}.${op.from} -> ${op.to}`;
    case 'alter_inheritance':
      return `alter_inheritance ${op.table}`;
    case 'alter_polymorphic':
      return `alter_polymorphic ${op.table}`;
    case 'add_index':
      return `add_index ${op.table} ${op.index.name}`;
    case 'drop_index':
      return `drop_index ${op.table} ${op.index.name}`;
    case 'add_unique':
      return `add_unique ${op.table} ${op.unique.name}`;
    case 'drop_unique':
      return `drop_unique ${op.table} ${op.unique.name}`;
    case 'add_fk':
      return `add_fk ${op.table} ${op.foreignKey.name}`;
    case 'drop_fk':
      return `drop_fk ${op.table} ${op.foreignKey.name}`;
    case 'add_check':
      return `add_check ${op.table} ${op.check.name}`;
    case 'drop_check':
      return `drop_check ${op.table} ${op.check.name}`;
  }
}

/** Render a {@link SchemaPlan} as an ordered array of lines for printing. */
export function formatSchemaPlan(plan: SchemaPlan): string[] {
  const lines: string[] = [];
  for (const op of plan.operations) {
    lines.push(formatOperation(op));
  }
  if (plan.upToDate) {
    lines.push('The tables of package entities are up to date.');
  } else {
    const destructiveFlag = plan.destructive ? ' (destructive)' : '';
    lines.push(`${plan.operations.length} operation(s)${destructiveFlag}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The phase
// ---------------------------------------------------------------------------

/** Where the phase writes. */
export interface LegacyPhaseOutput {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** Options for {@link pushLegacySchema}. */
export interface LegacyPushOptions {
  /** Apply a plan with destructive operations. */
  readonly allowDestructive: boolean;
  /** Apply only a plan the previous release survives. */
  readonly release: boolean;
  /** The database config module, whose `dataMigrations` run after the plan. */
  readonly configPath: string;
}

/** Options for {@link diffLegacySchema}. */
export interface LegacyDiffOptions {
  /** Print driver-specific SQL instead of the operation summary. */
  readonly sql: boolean;
}

/** Run `body` on an initialized legacy data source, destroyed afterwards. */
async function withLegacyDataSource<R>(
  host: LegacyHost,
  entities: readonly Function[],
  body: (dataSource: LegacyDataSource) => Promise<R>,
): Promise<R> {
  const dataSource = new LegacyDataSource(host, entities);
  await dataSource.initialize();
  try {
    return await body(dataSource);
  } finally {
    await dataSource.destroy();
  }
}

/**
 * Load the `dataMigrations` named export from the config module, if present.
 *
 * The config module keeps its default export for the schema config; data
 * migrations ride a separate named export. Returns a validated registry keyed
 * by name in **declaration order** (object key order), or an empty map when
 * the module exports none.
 */
async function loadDataMigrationRegistry(
  configPath: string,
): Promise<ReadonlyMap<string, LegacyDataMigration>> {
  const raw = legacyDataMigrations(await importFile(configPath));
  if (raw === undefined) {
    return new Map();
  }
  if (!isRecord(raw)) {
    throw new MigrationError(
      'invalid_config',
      'the "dataMigrations" export must be an object of LegacyDataMigration values',
    );
  }
  // `createDataMigrationRegistry` validates names/functions; the returned Map
  // preserves insertion (declaration) order, which is the execution order.
  return createDataMigrationRegistry(raw as Record<string, LegacyDataMigration>);
}

/** Structural contract a data migration needs from a data source. */
export interface DataMigrationDataSource {
  createQueryRunner(): QueryRunner;
}

/**
 * Run `up` with the migration's open transaction registered as the ambient
 * `transaction()` scope for `dataSource`, as if `up` were a `transaction()`
 * body. Active Record calls, the data source's own manager and query runners,
 * and nested `transaction()` calls then join the migration's transaction on
 * every driver. On `sqljs` this is what keeps them from queuing behind the
 * migration's own hold on the connection, which would never be released.
 * The scope closes when `up` settles, before the commit, so a promise `up`
 * left running does not join a transaction that is about to end.
 */
async function runInMigrationScope(
  dataSource: DataMigrationDataSource,
  scope: TransactionScope,
  up: () => Promise<void>,
): Promise<void> {
  const scopes = new Map(transactionScopes.getStore() ?? []);
  scopes.set(dataSource, scope);
  try {
    await transactionScopes.run(scopes, up);
  } finally {
    scope.active = false;
  }
}

/**
 * Run the config's data migrations in dependency order against an initialized
 * data source. Each migration runs in its own transaction by default; a failure
 * rolls back that migration only. No ledger: every migration's `up` runs on
 * every call, so each must be idempotent. Returns the names run, in order.
 *
 * A transactional migration's `up` runs as the ambient transaction scope of
 * `dataSource` (see {@link runInMigrationScope}): model calls and nested
 * `transaction()` calls join it, and `afterCommit` / `afterRollback`
 * callbacks registered by nested calls run once the migration commits or
 * rolls back, with the same semantics as `transaction()`. A
 * `transactional: false` migration runs outside any scope.
 *
 * The query runner is connected for the batch and released in a `finally`; a
 * migration that throws surfaces unwrapped and stops the sequence (later
 * migrations are not run).
 */
export async function runDataMigrations(
  dataSource: DataMigrationDataSource,
  migrations: ReadonlyMap<string, LegacyDataMigration>,
): Promise<readonly string[]> {
  const ran: string[] = [];
  const ordered = orderDataMigrations(migrations);
  if (ordered.size === 0) {
    return ran;
  }
  const queryRunner = dataSource.createQueryRunner();
  let primaryError: unknown;
  let connected = false;
  try {
    await queryRunner.connect();
    connected = true;
    for (const migration of ordered.values()) {
      if (migration.transactional === false) {
        await migration.up({ queryRunner });
        if (queryRunner.isTransactionActive) {
          throw new MigrationError(
            'invalid_data_migration',
            `data migration "${migration.name}" left an active transaction; ` +
              'commit or roll it back before returning',
          );
        }
        ran.push(migration.name);
        continue;
      }
      if (queryRunner.isTransactionActive) {
        throw new MigrationError(
          'invalid_data_migration',
          `data migration "${migration.name}" is transactional but the query runner already ` +
            'has an active transaction; set transactional: false',
        );
      }
      const scope: TransactionScope = {
        txManager: queryRunner.manager,
        active: true,
        afterCommitCallbacks: [],
        afterRollbackCallbacks: [],
      };
      await queryRunner.startTransaction();
      try {
        await runInMigrationScope(dataSource, scope, () => migration.up({ queryRunner }));
        await queryRunner.commitTransaction();
      } catch (error) {
        try {
          await queryRunner.rollbackTransaction();
        } catch {
          // Rollback failure is secondary; surface the migration error.
        }
        // Post-mortem cleanup must not mask the migration error.
        for (const callback of scope.afterRollbackCallbacks) {
          try {
            await callback();
          } catch {
            // swallowed, as in transaction()
          }
        }
        throw error;
      }
      // Committed: a throwing afterCommit callback stops the sequence, but the
      // migration's writes are durable.
      for (const callback of scope.afterCommitCallbacks) {
        await callback();
      }
      ran.push(migration.name);
    }
  } catch (error) {
    // A failed self-managed migration may have left a transaction open; the
    // runner is ours, so roll it back rather than releasing a dirty session.
    if (queryRunner.isTransactionActive) {
      try {
        await queryRunner.rollbackTransaction();
      } catch {
        // Rollback failure is secondary; surface the primary migration error.
      }
    }
    primaryError = error;
  }
  if (connected) {
    try {
      await queryRunner.release();
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
    }
  }
  if (primaryError !== undefined) {
    throw primaryError;
  }
  return ran;
}

/**
 * Report what a MySQL/MariaDB plan committed before it failed. Those
 * operations stay applied, so the operator needs the list and the knowledge
 * that a re-run computes a fresh plan from the live schema.
 */
function reportPartialPlan(error: PartialSchemaPlanError, output: LegacyPhaseOutput): void {
  output.stderr(
    `Schema plan stopped at ${formatOperation(error.failed)}; ` +
      `${error.applied.length} operation(s) were applied before the failure:`,
  );
  for (const op of error.applied) {
    output.stderr(`  ${formatOperation(op)}`);
  }
  output.stderr(
    'Fix the cause and re-run db:push to resume: the next plan covers only what is left.',
  );
}

/**
 * The operations of a plan that the previous release may not survive: all but
 * the creation of tables, what belongs to one the plan creates, columns an
 * insert may leave out, and indexes that are not unique. The phase has no
 * phases of its own, so `--release` applies a plan without any or not at all.
 */
function beyondRelease(operations: readonly Operation[]): readonly Operation[] {
  const created = new Set(
    operations.filter((op) => op.kind === 'create_table').map((op) => op.table.name),
  );
  return operations.filter((op) => {
    switch (op.kind) {
      case 'create_table':
      case 'alter_inheritance':
      case 'alter_polymorphic':
        return false;
      case 'add_column':
        return !created.has(op.table) && !op.column.nullable && op.column.default === undefined;
      case 'add_index':
        return !created.has(op.table) && op.index.unique;
      case 'add_unique':
      case 'add_fk':
      case 'add_check':
        return !created.has(op.table);
      default:
        return true;
    }
  });
}

/**
 * Bring the tables of `entities` up to date, then run the config's data
 * migrations. Resolves `false`, changing nothing, for a plan with destructive
 * operations that were not allowed, or, in a release push, with any the
 * previous release may not survive: it lists them.
 *
 * Data migrations run on **every** push, including when the schema is already
 * up to date: they carry no ledger, so a data-only change must remain runnable
 * without a schema diff.
 *
 * Reconcile, apply, and data migrations all run inside {@link withSchemaLock};
 * the plan is computed after the lock is held, never before, or a waiting
 * process would apply a plan that the holder already applied.
 */
export async function pushLegacySchema(
  host: LegacyHost,
  entities: readonly Function[],
  options: LegacyPushOptions,
  output: LegacyPhaseOutput,
): Promise<boolean> {
  return withLegacyDataSource(host, entities, (dataSource) =>
    withSchemaLock(dataSource, async () => {
      const plan = await planLegacySchema(dataSource);
      const held = options.release ? beyondRelease(plan.operations) : [];
      if (held.length > 0) {
        output.stdout(
          'The plan for package entities changes what the previous release may still use. Stop that release and push without --release:',
        );
        for (const op of held) output.stdout(`  ${formatOperation(op)}`);
        return false;
      }
      if (plan.destructive && !options.allowDestructive) {
        output.stdout(
          'The plan for package entities contains destructive operations. Review them and re-run with --allow-destructive:',
        );
        for (const op of plan.operations) output.stdout(`  ${formatOperation(op)}`);
        return false;
      }
      if (plan.upToDate) {
        output.stdout('The tables of package entities are up to date.');
      } else {
        try {
          await executeSchemaPlan(dataSource, plan.operations);
        } catch (error) {
          if (error instanceof PartialSchemaPlanError) reportPartialPlan(error, output);
          throw error;
        }
        for (const op of plan.operations) output.stdout(`Applied ${formatOperation(op)}`);
      }
      const migrations = await loadDataMigrationRegistry(options.configPath);
      for (const name of await runDataMigrations(dataSource, migrations)) {
        output.stdout(`Ran data migration ${name}`);
      }
      return true;
    }),
  );
}

/**
 * Print the plan {@link pushLegacySchema} would apply, changing nothing; with
 * `sql`, as driver-specific SQL from a non-connecting preview runner.
 */
export async function diffLegacySchema(
  host: LegacyHost,
  entities: readonly Function[],
  options: LegacyDiffOptions,
  output: LegacyPhaseOutput,
): Promise<void> {
  await withLegacyDataSource(host, entities, async (dataSource) => {
    const plan = await planLegacySchema(dataSource);
    if (!options.sql) {
      for (const line of formatSchemaPlan(plan)) output.stdout(line);
      return;
    }
    if (plan.upToDate) {
      output.stdout('The tables of package entities are up to date.');
      return;
    }
    for (const entry of await previewSchemaOperations(plan.operations, dataSource.jsailsDriver)) {
      output.stdout(`-- ${formatOperation(entry.operation)}`);
      if (entry.note !== undefined) {
        output.stdout(`-- ${entry.note}`);
      } else if (entry.statements.length === 0) {
        output.stdout('-- (no SQL; metadata-only)');
      } else {
        for (const statement of entry.statements) output.stdout(`${statement};`);
      }
    }
  });
}
