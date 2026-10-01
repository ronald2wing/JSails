/**
 * Schema-plan executor: applies a list of DDL operations to a data source
 * with the correct per-driver transaction discipline.
 *
 * The declarative reconciler produces an ordered plan; this module applies it,
 * with no tracking table, no history, and no rollback — only the
 * connect/preflight/apply/release lifecycle.
 *
 * - Postgres/SQLite: the entire batch runs in a single transaction so a
 *   mid-plan failure leaves the database unchanged.
 * - MySQL/MariaDB: DDL auto-commits — there is no transaction boundary.
 *   A failure at the Nth operation leaves the first N-1 durably applied; the
 *   executor then throws a {@link PartialSchemaPlanError} naming what was
 *   applied, so recovery is a re-run (the next plan is computed from the
 *   live schema and contains only the rest) rather than manual inspection.
 *   Callers should review the plan via a dry run before applying.
 *
 * Concurrent pushes are serialized by the caller through `withSchemaLock`
 * (`schema-lock.ts`), which must also cover computing the plan.
 */

import type { QueryRunner } from 'typeorm';
import { executeSchemaOperation, preflightSchemaOperations } from './schema-editor.js';
import type { SchemaEditorDriver } from './schema-editor.js';
import { type Operation } from './operations.js';
import { MigrationError } from './schema-types.js';

/**
 * A MySQL/MariaDB plan failed part-way. The operations in `applied` were
 * committed; the failing one and everything after it were not. The cause is
 * the driver's error.
 */
export class PartialSchemaPlanError extends MigrationError {
  readonly applied: readonly Operation[];
  readonly failed: Operation;

  constructor(applied: readonly Operation[], failed: Operation, total: number, cause: unknown) {
    super(
      'partially_applied',
      `schema plan failed at operation ${applied.length + 1} of ${total} (${failed.kind}); ` +
        `${applied.length} earlier operation(s) were applied and remain. ` +
        'Fix the cause and re-run the push: the next plan covers only what is left.',
      { cause },
    );
    this.applied = Object.freeze([...applied]);
    this.failed = failed;
  }
}

/** Structural contract the executor needs from a data source. */
interface SchemaExecutorDataSource {
  readonly isInitialized: boolean;
  readonly jsailsDriver: SchemaEditorDriver;
  createQueryRunner(): QueryRunner;
  initialize(): Promise<unknown>;
}

function assertInitialized(dataSource: SchemaExecutorDataSource): void {
  if (!dataSource.isInitialized) {
    throw new MigrationError(
      'not_initialized',
      'data source must be initialized before executing a schema plan',
    );
  }
}

/**
 * Run `fn` against a connected query runner, always releasing it, never
 * obscuring the primary error.
 */
async function withQueryRunner<T>(
  dataSource: SchemaExecutorDataSource,
  fn: (queryRunner: QueryRunner) => Promise<T>,
): Promise<T> {
  const queryRunner = dataSource.createQueryRunner();
  let primaryError: unknown;
  let result: T | undefined;
  let connected = false;
  try {
    await queryRunner.connect();
    connected = true;
    result = await fn(queryRunner);
  } catch (error) {
    primaryError = error;
  }
  if (connected) {
    try {
      await queryRunner.release();
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return result as T;
}

async function applyInTransaction(
  queryRunner: QueryRunner,
  operations: readonly Operation[],
  driver: SchemaEditorDriver,
): Promise<void> {
  await queryRunner.startTransaction();
  try {
    for (const op of operations) {
      await executeSchemaOperation(queryRunner, op, driver);
    }
    await queryRunner.commitTransaction();
  } catch (error) {
    try {
      await queryRunner.rollbackTransaction();
    } catch {
      // Rollback failure is secondary; surface the operation's error.
    }
    throw error;
  }
}

/**
 * Apply a plan of schema operations to an initialized data source.
 *
 * Every operation is preflighted against the driver before any DDL runs,
 * so a malformed plan is refused before the database is touched.
 *
 * Postgres/SQLite wrap the entire batch in a transaction — a mid-plan
 * failure leaves the database unchanged. MySQL/MariaDB DDL auto-commits
 * so there is no transaction boundary (inherent to non-transactional DDL
 * engines).
 */
export async function executeSchemaPlan(
  dataSource: SchemaExecutorDataSource,
  operations: readonly Operation[],
): Promise<void> {
  assertInitialized(dataSource);

  // Preflight rejects a malformed plan before any database work.
  const driver = dataSource.jsailsDriver;
  const validated = preflightSchemaOperations(operations as Operation[], driver);
  if (validated.length === 0) {
    return;
  }

  await withQueryRunner(dataSource, async (queryRunner) => {
    const isPostgresOrSqlite = driver === 'postgres' || driver === 'sqlite';
    if (isPostgresOrSqlite) {
      // Turns SQLite's foreign key enforcement off, which only works outside a
      // transaction: a table rebuild drops the old table, and with enforcement
      // on that deletes the rows referencing it. PostgreSQL's does nothing.
      await queryRunner.beforeMigration();
      try {
        await applyInTransaction(queryRunner, validated, driver);
      } finally {
        await queryRunner.afterMigration();
      }
      return;
    }

    // MySQL/MariaDB: DDL auto-commits — see module doc note above.
    const applied: Operation[] = [];
    for (const op of validated) {
      try {
        await executeSchemaOperation(queryRunner, op, driver);
      } catch (error) {
        throw new PartialSchemaPlanError(applied, op, validated.length, error);
      }
      applied.push(op);
    }
  });
}
