/**
 * Forward-only data migrations: `defineDataMigration({ name, dependencies?,
 * transactional?, up(ctx) })`, and the data step of a push that runs them.
 *
 * A data migration changes rows, never the schema: it backfills a column the
 * expand phase added before the contract phase makes it NOT NULL, splits or
 * merges values, rewrites a format. It runs once per database, identified by
 * its owner and name in `jsails_data_migrations`, after every expand and
 * online operation applied and before any contract operation. Its context is
 * plain SQL on the push's own connection (`ctx.sql`, a tagged template whose
 * interpolations are bound parameters, and `ctx.batches`, a keyset walk over
 * a table), never models: a migration must keep working after the models it
 * was written against have changed.
 *
 * - `transactional` (default `true`) runs `up` and its ledger row in one
 *   transaction, so it either ran and is recorded or neither. With `false`,
 *   each statement commits on its own (a long backfill in batches that must
 *   not hold one transaction) and the row is written after `up` returns, so
 *   `up` must be safe to run again after a failure. On SQLite the whole push
 *   is one transaction either way.
 * - `dependencies` name migrations of the same owner that must run first.
 *   Otherwise migrations run in the order they are declared; owners run in
 *   the push's owner order.
 * - Baseline: an owner whose schema this push creates fresh records every
 *   migration it declares as applied without running it, since there is no
 *   old data to change. Fresh means that it owns no table, no digest of its
 *   was ever recorded, and the plan adopts no table for it: a table that
 *   exists unowned (made before the ledger existed, or restored without it)
 *   holds rows its migrations must still change. The rows are written with
 *   the expand phase, before the owner's first table is created, so neither
 *   work that waits nor a push that stops part way can leave the new tables
 *   to the owner's whole history.
 * - A ledger row whose definition is gone is ignored; a migration is never
 *   undone.
 */

import type { Dialect, QueryResult, Row, SqlValue } from '../engine/contract.js';
import { quoteName } from './emit.js';
import type { SchemaSession } from './phases/index.js';
import { SchemaErrors } from './schema-errors.js';
import {
  appliedDataMigrations,
  digestKey,
  expandedKey,
  recordDataMigration,
} from './schema-ledger.js';
import type { SchemaPlan } from './schema-plan.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const DEFAULT_BATCH = 500;
const MAX_BATCH = 10_000;
const DATA_MIGRATION: unique symbol = Symbol('jsails.data-migration');

/**
 * A keyset walk over one table: `ctx.batches({ table, key, columns, size })`.
 * @public
 */
export interface DataMigrationBatches {
  /** The table to walk. */
  readonly table: string;
  /** A unique, non-null column the walk orders by and resumes after. */
  readonly key: string;
  /** The columns each row carries (the key is always among them). Default every column. */
  readonly columns?: readonly string[];
  /** Rows per batch, 1 to 10000. Default 500. */
  readonly size?: number;
}

/**
 * What a data migration's `up` receives.
 * @public
 */
export interface DataMigrationContext {
  /** The owner whose migration this is: `app` or `plugin:<name>`. */
  readonly owner: string;
  readonly name: string;
  readonly dialect: Dialect;
  /** Run one statement; every interpolation is a bound parameter. */
  sql(text: TemplateStringsArray, ...values: readonly SqlValue[]): Promise<QueryResult>;
  /** The table's rows in key order, a batch at a time; each batch is read after the last one was handled. */
  batches(options: DataMigrationBatches): AsyncIterable<readonly Row[]>;
}

/**
 * What {@link defineDataMigration} takes.
 * @public
 */
export interface DataMigrationSpec {
  /** Unique within its owner; letters, digits, `_`, `.` and `-`, at most 128. */
  readonly name: string;
  /** Names of migrations of the same owner that must run first. */
  readonly dependencies?: readonly string[];
  /** Whether `up` runs in one transaction with its ledger row. Default `true`. */
  readonly transactional?: boolean;
  up(ctx: DataMigrationContext): Promise<void> | void;
}

/**
 * A data migration as {@link defineDataMigration} checked and froze it.
 * @public
 */
export interface DataMigration {
  readonly name: string;
  readonly dependencies: readonly string[];
  readonly transactional: boolean;
  readonly up: (ctx: DataMigrationContext) => Promise<void> | void;
  readonly [DATA_MIGRATION]: true;
}

/**
 * A data migration of one owner, as the push reports it.
 * @public
 */
export interface DataMigrationRef {
  readonly owner: string;
  readonly name: string;
}

/**
 * A data migration a push ran.
 * @public
 */
export interface RanDataMigration extends DataMigrationRef {
  readonly durationMs: number;
}

/**
 * What a push's data step did.
 * @public
 */
export interface DataStepReport {
  readonly ran: readonly RanDataMigration[];
  /** Recorded without running, for an owner whose schema was created fresh. */
  readonly baselined: readonly DataMigrationRef[];
  /** Declared and not recorded: the data step did not run (expand or online work waits). */
  readonly pending: readonly DataMigrationRef[];
}

/** One owner's data migrations, in the order they run. */
export interface OwnerMigrations {
  readonly owner: string;
  readonly migrations: readonly DataMigration[];
}

/**
 * Define a forward-only data migration. See the module header.
 * @public
 */
export function defineDataMigration(spec: DataMigrationSpec): DataMigration {
  const invalid = (field: string): never => {
    throw new SchemaErrors.Error('invalid_data_migration', { field });
  };
  if (spec === null || typeof spec !== 'object') invalid('spec');
  if (typeof spec.name !== 'string' || !NAME.test(spec.name)) invalid('name');
  if (typeof spec.up !== 'function') invalid('up');
  if (spec.transactional !== undefined && typeof spec.transactional !== 'boolean') {
    invalid('transactional');
  }
  const dependencies = spec.dependencies ?? [];
  if (
    !Array.isArray(dependencies) ||
    !dependencies.every((name) => typeof name === 'string' && NAME.test(name))
  ) {
    invalid('dependencies');
  }
  const up = spec.up.bind(spec);
  return Object.freeze({
    name: spec.name,
    dependencies: Object.freeze([...dependencies]),
    transactional: spec.transactional ?? true,
    up,
    [DATA_MIGRATION]: true as const,
  });
}

/**
 * Whether `value` came from {@link defineDataMigration}.
 * @public
 */
export function isDataMigration(value: unknown): value is DataMigration {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { [DATA_MIGRATION]?: unknown })[DATA_MIGRATION] === true
  );
}

/**
 * Check one owner's migrations and put them in run order: every dependency
 * first, otherwise declaration order. Refuses a value that is not a data
 * migration, a repeated name, a dependency on an unknown name, and a cycle.
 */
export function orderDataMigrations(migrations: readonly unknown[]): DataMigration[] {
  if (!Array.isArray(migrations)) {
    throw new SchemaErrors.Error('invalid_data_migration', { field: 'dataMigrations' });
  }
  const byName = new Map<string, DataMigration>();
  for (const migration of migrations) {
    if (!isDataMigration(migration)) {
      throw new SchemaErrors.Error('invalid_data_migration', { field: 'dataMigrations' });
    }
    if (byName.has(migration.name)) {
      throw new SchemaErrors.Error('duplicate_data_migration', { name: migration.name });
    }
    byName.set(migration.name, migration);
  }
  for (const migration of byName.values()) {
    for (const dependency of migration.dependencies) {
      if (!byName.has(dependency)) {
        throw new SchemaErrors.Error('unknown_dependency', { name: migration.name });
      }
    }
  }
  const ordered: DataMigration[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (migration: DataMigration): void => {
    const seen = state.get(migration.name);
    if (seen === 'done') return;
    if (seen === 'visiting') {
      throw new SchemaErrors.Error('dependency_cycle', { name: migration.name });
    }
    state.set(migration.name, 'visiting');
    for (const dependency of migration.dependencies) visit(byName.get(dependency) as DataMigration);
    state.set(migration.name, 'done');
    ordered.push(migration);
  };
  for (const migration of byName.values()) visit(migration);
  return ordered;
}

function checkIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new SchemaErrors.Error('invalid_data_migration', { field });
  }
  return value;
}

function context(session: SchemaSession, owner: string, name: string): DataMigrationContext {
  const { dialect } = session;
  const placeholder = dialect === 'postgres' ? (index: number) => `$${index}` : () => '?';
  return Object.freeze({
    owner,
    name,
    dialect,
    async sql(text: TemplateStringsArray, ...values: readonly SqlValue[]): Promise<QueryResult> {
      let rendered = text[0] ?? '';
      for (let index = 1; index < text.length; index += 1) {
        rendered += `${placeholder(index)}${text[index] ?? ''}`;
      }
      return await session.run(rendered, values);
    },
    batches(options: DataMigrationBatches): AsyncIterable<readonly Row[]> {
      if (options === null || typeof options !== 'object') {
        throw new SchemaErrors.Error('invalid_data_migration', { field: 'batches' });
      }
      const table = quoteName(dialect, checkIdentifier(options.table, 'batches.table'));
      const keyName = checkIdentifier(options.key, 'batches.key');
      const key = quoteName(dialect, keyName);
      const size = options.size ?? DEFAULT_BATCH;
      if (!Number.isInteger(size) || size < 1 || size > MAX_BATCH) {
        throw new SchemaErrors.Error('invalid_data_migration', { field: 'batches.size' });
      }
      let columns = '*';
      if (options.columns !== undefined) {
        if (!Array.isArray(options.columns) || options.columns.length === 0) {
          throw new SchemaErrors.Error('invalid_data_migration', { field: 'batches.columns' });
        }
        const names = options.columns.map((column) => checkIdentifier(column, 'batches.columns'));
        if (!names.includes(keyName)) names.unshift(keyName);
        columns = names.map((column) => quoteName(dialect, column)).join(', ');
      }
      return {
        async *[Symbol.asyncIterator]() {
          let last: SqlValue | undefined;
          for (;;) {
            const after = last === undefined ? '' : ` WHERE ${key} > ${placeholder(1)}`;
            const sql = `SELECT ${columns} FROM ${table}${after} ORDER BY ${key} LIMIT ${size}`;
            const { rows } = await session.run(sql, last === undefined ? [] : [last]);
            if (rows.length === 0) return;
            yield rows;
            if (rows.length < size) return;
            const next = (rows[rows.length - 1] as Row)[keyName];
            if (next === undefined || next === null) {
              throw new SchemaErrors.Error('invalid_data_migration', { field: 'batches.key' });
            }
            last = next;
          }
        },
      };
    },
  });
}

async function runOne(
  session: SchemaSession,
  owner: string,
  migration: DataMigration,
): Promise<number> {
  const started = performance.now();
  const body = async (): Promise<number> => {
    await migration.up(context(session, owner, migration.name));
    const durationMs = performance.now() - started;
    await session.verify();
    await recordDataMigration(session.conn, session.dialect, {
      owner,
      name: migration.name,
      durationMs,
      baseline: false,
    });
    return durationMs;
  };
  try {
    return migration.transactional ? await session.transaction(body, owner) : await body();
  } catch (error) {
    if (SchemaErrors.is(error)) throw error;
    throw new SchemaErrors.Error(
      'data_migration_failed',
      { owner, name: migration.name },
      { cause: error },
    );
  }
}

function key(owner: string, name: string): string {
  return `${owner}\u0000${name}`;
}

async function recordedMigrations(session: SchemaSession): Promise<Set<string>> {
  await session.verify();
  const rows = await appliedDataMigrations(session.conn, session.dialect);
  return new Set(rows.map((row) => key(row.owner, row.name)));
}

/**
 * The owners of `plan` whose schema a push of it creates fresh (see the
 * module header). `ownership` is the ledger's, and `recorded` holds the
 * `digest:` and `expanded:` values of the plan's owners, as both were before
 * the push.
 */
export function freshOwners(
  plan: SchemaPlan,
  ownership: ReadonlyMap<string, string>,
  recorded: ReadonlyMap<string, string>,
): Set<string> {
  const known = new Set(ownership.values());
  for (const op of plan.operations) {
    if (op.operation.kind === 'adopt_table') known.add(op.owner);
  }
  return new Set(
    plan.owners
      .map(({ owner }) => owner)
      .filter(
        (owner) =>
          !known.has(owner) && !recorded.has(digestKey(owner)) && !recorded.has(expandedKey(owner)),
      ),
  );
}

/**
 * Record the migrations of every owner in `owners` as applied without
 * running them, skipping the ones already recorded; returns the ones it
 * recorded. `owners` are the fresh ones.
 */
export async function baselineMigrations(
  session: SchemaSession,
  owners: readonly OwnerMigrations[],
): Promise<readonly DataMigrationRef[]> {
  const baselined: DataMigrationRef[] = [];
  const recorded = await recordedMigrations(session);
  for (const { owner, migrations } of owners) {
    for (const migration of migrations) {
      if (recorded.has(key(owner, migration.name))) continue;
      await session.verify();
      await recordDataMigration(session.conn, session.dialect, {
        owner,
        name: migration.name,
        durationMs: 0,
        baseline: true,
      });
      baselined.push(Object.freeze({ owner, name: migration.name }));
    }
  }
  return Object.freeze(baselined);
}

/**
 * The data step: run each owner's migrations that are not recorded yet, in
 * order. With `run: false` (expand or online work was deferred) nothing
 * runs, and every unrecorded migration is reported pending.
 */
export async function runDataStep(
  session: SchemaSession,
  owners: readonly OwnerMigrations[],
  options: { readonly run: boolean },
): Promise<Pick<DataStepReport, 'ran' | 'pending'>> {
  const ran: RanDataMigration[] = [];
  const pending: DataMigrationRef[] = [];
  if (owners.some((entry) => entry.migrations.length > 0)) {
    const recorded = await recordedMigrations(session);
    for (const { owner, migrations } of owners) {
      for (const migration of migrations) {
        if (recorded.has(key(owner, migration.name))) continue;
        const ref = Object.freeze({ owner, name: migration.name });
        if (!options.run) {
          pending.push(ref);
          continue;
        }
        const durationMs = await runOne(session, owner, migration);
        ran.push(Object.freeze({ ...ref, durationMs: Math.round(durationMs) }));
      }
    }
  }
  return Object.freeze({ ran: Object.freeze(ran), pending: Object.freeze(pending) });
}
