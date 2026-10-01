/**
 * The planner: compares the declared tables of every owner a push manages
 * with the live schema and the ownership ledger, and produces the ordered,
 * classified and phased operations that bring the database to the
 * declaration.
 *
 * Ownership decides what may be touched. A declared table that does not
 * exist is created and owned by the owner that declares it. One that owner
 * owns is reconciled column by column. One nobody owns is adopted first (safe
 * when it already matches, blocking otherwise, and every change to it waits
 * for the adoption). One another owner owns is refused
 * (`schema.owned_by_another`). A live table a declared owner owns that it no
 * longer declares is dropped (destructive). When the input lists every owner
 * the application declares (`complete`), a live table whose owner is none of
 * them, and is not a managed plugin's, is orphaned: an explicit drop that
 * waits for its digest like any destructive operation, never an implicit
 * one. A live table nobody owns and nothing declares is unmanaged: reported,
 * never altered or dropped. An ownership record whose table is gone is
 * forgotten.
 *
 * Every operation gets a digest: the first 16 hex digits of the SHA-256 of
 * the operation and the introspected state of its table. Approving a digest
 * approves exactly that change to exactly that state; if the table changes
 * before the push, the digest no longer matches anything and the approval is
 * stale. A push that itself changes the table and leaves an operation
 * waiting reports that operation's digest afresh (`push-schema.ts`).
 *
 * Phases (`phases/operation-phase.ts`) let the new code serve before
 * anything the old code needs is removed. Where one declared change has a
 * loosening and a tightening half, the planner splits it: a NOT NULL column
 * without a default added to an existing table is added nullable (expand)
 * and made NOT NULL later (contract), with the data migrations backfilling it
 * in between; a column change whose only tightening is NOT NULL does the
 * rest first. A server column the plan drops that is NOT NULL without a
 * default is relaxed in expand, so the new code, which no longer writes it,
 * can insert while the drop waits; a push that applies the drop skips the
 * relax (`supersededBy`). On SQLite, where every such change copies the
 * table, a rebuild that both loosens and removes or tightens is two: one in
 * expand into a table both releases can use (`loosened-table.ts`), and one in
 * contract from it to the declaration. An operation runs no earlier than the
 * operations it depends on.
 *
 * Some operations only make sense together, so they form a unit that
 * applies whole or not at all: a foreign key redefined under its name with
 * its redefinition, and a foreign key dropped so a column it uses can change
 * type, with that change and the key's re-addition. A unit runs in the phase
 * of its latest member that is not a drop making way for the others. Whether
 * a push may apply a unit is decided for the whole unit before anything
 * applies (`planDeferrals`): otherwise a safe or approved drop would commit
 * while its replacement waits, leaving the table without the constraint. An
 * index replaced under its name is one operation that swaps it in place
 * (see `emit.ts`), and an index renamed with the same columns is dropped only
 * after its successor exists.
 *
 * Order: by phase, then ledger-only operations, foreign-key drops, table
 * creation, column additions, relaxes and changes, primary keys, SQLite
 * rebuilds, index creation, removed index drops (after creation, so a
 * MariaDB foreign key always has an index to lean on), foreign-key additions
 * and validations, NOT NULL, then column and table drops.
 */

import type { Dialect } from '../engine/contract.js';
import type { ColumnState, ForeignKeyState, IndexState, TableState } from '../model/index.js';
import { canonicalDigest } from './canonical-json.js';
import { columnChanges, liveColumnOf, worst } from './column-change.js';
import { declaredDigest } from './declared-tables.js';
import { emit } from './emit.js';
import { loosenedTable } from './loosened-table.js';
import {
  laterPhase,
  operationPhase,
  PHASE_ORDER,
  rebuildLoosens,
  removesOrTightens,
} from './phases/operation-phase.js';
import { SchemaErrors } from './schema-errors.js';
import { LEDGER_TABLE_NAMES } from './schema-ledger.js';
import type { Classification, SchemaOperation, SchemaPhase } from './schema-operation.js';
import type {
  LiveColumn,
  LiveForeignKey,
  LiveIndex,
  LiveTable,
  SchemaState,
} from './schema-state.js';

export { isWidening } from './column-change.js';

/** One operation of a plan. */
export interface PlannedOperation {
  /** 16 hex digits naming this operation on the introspected state of its table. */
  readonly digest: string;
  /** The owner whose table the operation changes (an orphaned table's former owner). */
  readonly owner: string;
  readonly operation: SchemaOperation;
  readonly classification: Classification;
  /** When a push runs it. */
  readonly phase: SchemaPhase;
  /** One line for people: `drop column posts.legacy`. */
  readonly summary: string;
  /** The statements `emit` produces for it. */
  readonly statements: readonly string[];
  /** Digests of the operations that must apply before this one can. */
  readonly dependsOn: readonly string[];
  /**
   * Digests of the operations this one applies together with, or not at all:
   * the other members of its unit (see the module header). Empty for most.
   */
  readonly appliesWith: readonly string[];
  /** A relax's drop: when a push applies that drop, the relax is skipped. */
  readonly supersededBy?: string;
}

/** Why a push defers an operation. */
export type DeferralReason =
  /** Blocking or destructive, and not approved. */
  | 'approval'
  /** Applicable, but it depends on, or applies together with, a deferred operation. */
  | 'dependency'
  /** Contract work in a release push, which runs only expand, online and data. */
  | 'phase'
  /** Destructive, on a path that never applies destructive work (a managed plugin's schema). */
  | 'not_permitted'
  /** MariaDB refused the online form, and the locking form was not approved. */
  | 'online_unsupported';

/**
 * One declared owner of a plan, and the digest of what it declares.
 * @public
 */
export interface OwnerPlan {
  readonly owner: string;
  /** The digest of its declared tables, which a push records once they are in place. */
  readonly declaredDigest: string;
}

/**
 * A table whose owner no declared schema names.
 * @public
 */
export interface OrphanedTable {
  readonly table: string;
  readonly owner: string;
}

/** What a push would do. */
export interface SchemaPlan {
  readonly dialect: Dialect;
  /** Every declared owner, in input order. */
  readonly owners: readonly OwnerPlan[];
  readonly operations: readonly PlannedOperation[];
  /** Live tables no owner has and no model declares; never touched. */
  readonly unmanaged: readonly string[];
  /** Live tables whose owner is not declared; each has a `drop_orphaned_table` operation. */
  readonly orphaned: readonly OrphanedTable[];
}

/**
 * One owner's declared tables.
 * @public
 */
export interface DeclaredOwner {
  readonly owner: string;
  readonly tables: readonly TableState[];
}

/** The planner's input. */
export interface PlanInput {
  readonly dialect: Dialect;
  /** The owners the push manages, the primary one first. */
  readonly owners: readonly DeclaredOwner[];
  readonly live: SchemaState;
  /** Table name to owner, from `jsails_schema_objects`. */
  readonly ownership: ReadonlyMap<string, string>;
  /**
   * Whether `owners` lists every owner the application declares: then a
   * table of any other owner is orphaned. Default `false`, where other
   * owners' tables are left alone.
   */
  readonly complete?: boolean;
  /** Owners whose schema a managed plugin applied at runtime; never orphaned. */
  readonly managed?: ReadonlySet<string>;
  /**
   * Refuse to adopt an unowned live table (`schema.table_exists`): a managed
   * plugin may only create tables of its own.
   */
  readonly refuseAdoption?: boolean;
}

interface Draft {
  readonly operation: SchemaOperation;
  readonly classification: Classification;
  readonly table: string;
  owner: string;
  /** Columns the operation adds or changes, for dependency edges. */
  readonly columns?: readonly string[];
  /** Drafts this one applies together with; the relation is symmetric and transitive. */
  appliesWith?: readonly Draft[];
  /** Drafts that must apply before this one. */
  readonly requires?: readonly Draft[];
  /** The drop that makes this relax unnecessary when it applies in the same push. */
  readonly supersededBy?: Draft;
  readonly rank: number;
}

const RANK = {
  adopt_table: 0,
  forget_table: 1,
  drop_foreign_key: 2,
  create_table: 3,
  add_column: 4,
  relax_column: 5,
  alter_column: 6,
  set_primary_key: 7,
  rebuild_table: 8,
  create_index: 9,
  drop_index: 10,
  add_foreign_key: 11,
  validate_foreign_key: 12,
  set_not_null: 13,
  drop_column: 14,
  drop_table: 15,
  drop_orphaned_table: 16,
} as const satisfies Record<SchemaOperation['kind'], number>;

function sameList(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function foreignKeySignature(foreignKey: {
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly referencedColumns: readonly string[];
  readonly onDelete: string;
}): string {
  return `${foreignKey.columns.join(',')}>${foreignKey.referencedTable}(${foreignKey.referencedColumns.join(',')})/${foreignKey.onDelete}`;
}

function sameIndex(declared: IndexState, live: LiveIndex): boolean {
  return (
    live.valid &&
    !live.partial &&
    declared.unique === live.unique &&
    sameList(declared.columns, live.columns)
  );
}

/** MariaDB's own index for a foreign key no other index leads with, named after it. */
function implicitForeignKeyIndex(live: LiveTable, index: LiveIndex): boolean {
  return live.foreignKeys.some(
    (foreignKey) => foreignKey.name === index.name && sameList(foreignKey.columns, index.columns),
  );
}

/** A column SQLite can add with `ALTER TABLE ... ADD COLUMN`. */
function sqliteAddable(column: ColumnState): boolean {
  return (
    !column.identity &&
    column.default?.kind !== 'now' &&
    (column.nullable || column.default !== undefined)
  );
}

/** A NOT NULL column with no value for existing rows: added nullable first, then tightened. */
function needsBackfill(column: ColumnState): boolean {
  return !column.identity && !column.nullable && column.default === undefined;
}

function draft(fields: Omit<Draft, 'owner'>): Draft {
  return { ...fields, owner: '' };
}

/**
 * The index work of one existing table. A declared index whose live
 * namesake differs (or is invalid) replaces it in one operation. A live
 * index nothing declares is dropped in contract, after every creation (a
 * MariaDB foreign key always keeps an index to lean on); when a declared
 * index with its columns and uniqueness is being created under another name
 * (a rename), the drop waits for that creation, so the table is never left
 * without the constraint.
 */
function indexChanges(dialect: Dialect, declared: TableState, live: LiveTable): Draft[] {
  const table = declared.name;
  const online = dialect !== 'sqlite';
  const drafts: Draft[] = [];
  const creations: { readonly index: IndexState; readonly draft: Draft }[] = [];
  const liveIndexes = new Map(live.indexes.map((index) => [index.name, index]));
  const declaredIndexes = new Set(declared.indexes.map((index) => index.name));
  for (const index of declared.indexes) {
    const current = liveIndexes.get(index.name);
    if (current !== undefined && sameIndex(index, current)) continue;
    const creation = draft({
      operation: {
        kind: 'create_index',
        table,
        index,
        online,
        ...(current === undefined ? {} : { replaces: current }),
      },
      // A unique build fails on duplicate rows; any other build only takes time.
      classification: index.unique ? 'blocking' : 'safe',
      table,
      columns: index.columns,
      rank: RANK.create_index,
    });
    creations.push({ index, draft: creation });
    drafts.push(creation);
  }
  for (const index of live.indexes) {
    if (declaredIndexes.has(index.name)) continue;
    if (dialect === 'mariadb' && implicitForeignKeyIndex(live, index)) continue;
    const successors = creations
      .filter(
        (creation) =>
          creation.index.unique === index.unique && sameList(creation.index.columns, index.columns),
      )
      .map((creation) => creation.draft);
    drafts.push(
      draft({
        operation: { kind: 'drop_index', table, index, online },
        classification: 'safe',
        table,
        requires: successors,
        rank: RANK.drop_index,
      }),
    );
  }
  return drafts;
}

/**
 * The work for one declared column whose live counterpart differs, on a
 * server: one `alter_column`, or, when its only tightening is NOT NULL, the
 * rest first and a `set_not_null` after.
 */
function serverColumnChange(
  table: string,
  column: ColumnState,
  current: LiveColumn,
  dialect: Dialect,
): Draft[] {
  const changes = columnChanges(column, current, dialect);
  if (changes.length === 0) return [];
  const tightening = changes.filter((change) => change.tightening);
  const onlyNotNull =
    tightening.length > 0 && tightening.every((change) => change.property === 'nullable');
  if (!onlyNotNull) {
    return [
      draft({
        operation: { kind: 'alter_column', table, column, from: current },
        classification: worst(...changes.map((change) => change.classification)),
        table,
        columns: [column.name],
        rank: RANK.alter_column,
      }),
    ];
  }
  const drafts: Draft[] = [];
  const rest = changes.filter((change) => change.property !== 'nullable');
  if (rest.length > 0) {
    drafts.push(
      draft({
        operation: {
          kind: 'alter_column',
          table,
          column: { ...column, nullable: current.nullable },
          from: current,
        },
        classification: worst(...rest.map((change) => change.classification)),
        table,
        columns: [column.name],
        rank: RANK.alter_column,
      }),
    );
  }
  drafts.push(
    draft({
      operation: { kind: 'set_not_null', table, column },
      classification: 'blocking',
      table,
      requires: drafts.slice(),
      rank: RANK.set_not_null,
    }),
  );
  return drafts;
}

function serverTableChanges(declared: TableState, live: LiveTable, dialect: Dialect): Draft[] {
  const drafts: Draft[] = [];
  const table = declared.name;
  const liveColumns = new Map(live.columns.map((column) => [column.name, column]));
  const declaredNames = new Set(declared.columns.map((column) => column.name));
  for (const column of declared.columns) {
    const current = liveColumns.get(column.name);
    if (current !== undefined) {
      drafts.push(...serverColumnChange(table, column, current, dialect));
      continue;
    }
    if (needsBackfill(column)) {
      const addition = draft({
        operation: { kind: 'add_column', table, column: { ...column, nullable: true } },
        classification: 'safe',
        table,
        columns: [column.name],
        rank: RANK.add_column,
      });
      drafts.push(
        addition,
        draft({
          operation: { kind: 'set_not_null', table, column },
          classification: 'blocking',
          table,
          requires: [addition],
          rank: RANK.set_not_null,
        }),
      );
      continue;
    }
    drafts.push(
      draft({
        operation: { kind: 'add_column', table, column },
        classification: column.identity ? 'blocking' : 'safe',
        table,
        columns: [column.name],
        rank: RANK.add_column,
      }),
    );
  }
  for (const column of live.columns) {
    if (declaredNames.has(column.name)) continue;
    const drop = draft({
      operation: { kind: 'drop_column', table, column: column.name },
      classification: 'destructive',
      table,
      rank: RANK.drop_column,
    });
    drafts.push(drop);
    if (
      !column.nullable &&
      column.default === undefined &&
      !column.identity &&
      !live.primaryKey.includes(column.name)
    ) {
      drafts.push(
        draft({
          operation: { kind: 'relax_column', table, column },
          classification: 'safe',
          table,
          supersededBy: drop,
          rank: RANK.relax_column,
        }),
      );
    }
  }
  if (!sameList(declared.primaryKey, live.primaryKey)) {
    drafts.push(
      draft({
        operation: {
          kind: 'set_primary_key',
          table,
          columns: declared.primaryKey,
          hadKey: live.primaryKey.length > 0,
          ...(live.primaryKeyName === undefined ? {} : { from: live.primaryKeyName }),
        },
        classification: 'blocking',
        table,
        columns: declared.primaryKey,
        rank: RANK.set_primary_key,
      }),
    );
  }
  drafts.push(...indexChanges(dialect, declared, live));
  // A key redefined under its name (another action or target) is dropped and
  // added back as one unit, so it is never simply gone.
  const liveKeys = new Map(live.foreignKeys.map((key) => [foreignKeySignature(key), key]));
  const declaredKeys = new Set(declared.foreignKeys.map(foreignKeySignature));
  const additions = new Map<string, Draft>();
  for (const foreignKey of declared.foreignKeys) {
    const current = liveKeys.get(foreignKeySignature(foreignKey));
    if (current !== undefined) {
      if (!current.valid) {
        drafts.push(
          draft({
            operation: { kind: 'validate_foreign_key', table, foreignKey: current.name },
            classification: 'blocking',
            table,
            rank: RANK.validate_foreign_key,
          }),
        );
      }
      continue;
    }
    const addition = foreignKeyAddition(table, foreignKey, 'blocking', true);
    additions.set(foreignKey.name, addition);
    drafts.push(addition);
  }
  for (const foreignKey of live.foreignKeys) {
    if (declaredKeys.has(foreignKeySignature(foreignKey))) continue;
    const replacement = additions.get(foreignKey.name);
    drafts.push(foreignKeyDrop(table, foreignKey, replacement === undefined ? [] : [replacement]));
  }
  return drafts;
}

function foreignKeyAddition(
  table: string,
  foreignKey: ForeignKeyState,
  classification: Classification,
  online: boolean,
): Draft {
  return draft({
    operation: { kind: 'add_foreign_key', table, foreignKey, online },
    classification,
    table,
    rank: RANK.add_foreign_key,
  });
}

function foreignKeyDrop(
  table: string,
  foreignKey: LiveForeignKey,
  appliesWith: readonly Draft[],
): Draft {
  return draft({
    operation: { kind: 'drop_foreign_key', table, foreignKey: foreignKey.name },
    classification: 'safe',
    table,
    appliesWith,
    rank: RANK.drop_foreign_key,
  });
}

/**
 * The work for one existing SQLite table. Anything beyond an added column or
 * an index is a rebuild. When the rebuild would only remove or tighten (a
 * NOT NULL backfill included), the columns SQLite can add are added first in
 * expand, nullable where they need a backfill, with the declared indexes, and
 * the rebuild waits for contract. One that only adds or loosens runs in
 * expand. One that does both is split in two where it can be
 * ({@link loosenedTable}); where it cannot, it stays one expand rebuild, which
 * a release push holds back (`removesOrTightens`).
 */
function sqliteTableChanges(declared: TableState, live: LiveTable): Draft[] {
  const table = declared.name;
  const liveColumns = new Map(live.columns.map((column) => [column.name, column]));
  const declaredNames = new Set(declared.columns.map((column) => column.name));
  const additions: ColumnState[] = [];
  const backfills: ColumnState[] = [];
  const rebuild: Classification[] = [];
  for (const column of declared.columns) {
    const current = liveColumns.get(column.name);
    if (current === undefined) {
      if (sqliteAddable(column)) additions.push(column);
      else if (needsBackfill(column)) {
        backfills.push(column);
        rebuild.push('blocking');
      } else rebuild.push('blocking');
      continue;
    }
    const changes = columnChanges(column, current, 'sqlite');
    if (changes.length > 0) {
      rebuild.push(worst('blocking', ...changes.map((change) => change.classification)));
    }
  }
  if (live.columns.some((column) => !declaredNames.has(column.name))) rebuild.push('destructive');
  if (!sameList(declared.primaryKey, live.primaryKey)) rebuild.push('blocking');
  const liveKeys = new Set(live.foreignKeys.map(foreignKeySignature));
  const declaredKeys = new Set(declared.foreignKeys.map(foreignKeySignature));
  if (
    liveKeys.size !== declaredKeys.size ||
    [...declaredKeys].some((signature) => !liveKeys.has(signature))
  ) {
    rebuild.push('blocking');
  }
  const addition = (column: ColumnState): Draft =>
    draft({
      operation: { kind: 'add_column', table, column },
      classification: 'safe',
      table,
      columns: [column.name],
      rank: RANK.add_column,
    });
  if (rebuild.length === 0)
    return [...additions.map(addition), ...indexChanges('sqlite', declared, live)];

  const expanded: LiveTable = {
    ...live,
    columns: [
      ...live.columns,
      ...additions.map((column) => liveColumnOf(column)),
      ...backfills.map((column) => liveColumnOf(column, true)),
    ],
  };
  const contractOnly =
    operationPhase({ kind: 'rebuild_table', table: declared, from: expanded }, 'sqlite') ===
    'contract';
  if (!contractOnly) {
    const split = sqliteSplitRebuild(declared, live);
    if (split !== undefined) return split;
    return [
      draft({
        operation: { kind: 'rebuild_table', table: declared, from: live },
        classification: worst(...rebuild),
        table,
        columns: declared.columns.map((column) => column.name),
        rank: RANK.rebuild_table,
      }),
    ];
  }
  // A new index the expanded table can hold is built before the rebuild,
  // so the code it serves has it while the rebuild waits; the rebuild
  // recreates every declared index, so a replaced or dropped one is left to
  // it, and it provides only the columns the expanded table lacks.
  const present = new Set(expanded.columns.map((column) => column.name));
  const steps = [
    ...additions.map(addition),
    ...backfills.map((column) => addition({ ...column, nullable: true })),
    ...indexChanges('sqlite', declared, live).filter(
      (step) =>
        step.operation.kind === 'create_index' &&
        step.operation.replaces === undefined &&
        step.operation.index.columns.every((name) => present.has(name)),
    ),
  ];
  return [
    ...steps,
    draft({
      operation: { kind: 'rebuild_table', table: declared, from: expanded },
      classification: worst(...rebuild),
      table,
      columns: declared.columns.map((column) => column.name).filter((name) => !present.has(name)),
      requires: steps,
      rank: RANK.rebuild_table,
    }),
  ];
}

/**
 * The two rebuilds of a SQLite table that both loosens and removes or
 * tightens something, with the index drops that wait beside the second;
 * `undefined` when it only loosens, or nothing lies between the two tables.
 */
function sqliteSplitRebuild(declared: TableState, live: LiveTable): Draft[] | undefined {
  if (!removesOrTightens({ kind: 'rebuild_table', table: declared, from: live })) return undefined;
  const between = loosenedTable(declared, live);
  if (between === undefined || rebuildLoosens(declared, between.live)) return undefined;
  const expand = draft({
    operation: { kind: 'rebuild_table', table: between.table, from: live },
    classification: 'blocking',
    table: declared.name,
    columns: between.table.columns.map((column) => column.name),
    rank: RANK.rebuild_table,
  });
  // Nothing is left to add to the table between, so what remains is contract work.
  const rest = sqliteTableChanges(declared, between.live);
  return [expand, ...rest.map((step) => ({ ...step, requires: [expand] }))];
}

/**
 * Foreign keys that stay but involve a column whose type changes: MariaDB
 * refuses to retype a column a foreign key uses, so the key is dropped
 * before the change and added back after it. The drop, the type changes it
 * makes way for and the re-addition are one unit: the drop alone would leave
 * the key off until someone approves the rest.
 */
function reattachedForeignKeys(
  drafts: readonly Draft[],
  declared: ReadonlyMap<string, TableState>,
  live: ReadonlyMap<string, LiveTable>,
): Draft[] {
  const retyped = new Map<string, Draft>();
  for (const step of drafts) {
    const op = step.operation;
    if (op.kind === 'alter_column' && op.from.type !== op.column.type) {
      retyped.set(`${op.table}.${op.column.name}`, step);
    }
  }
  if (retyped.size === 0) return [];
  const extra: Draft[] = [];
  for (const [name, table] of declared) {
    const current = live.get(name);
    if (current === undefined) continue;
    const kept = new Set(table.foreignKeys.map(foreignKeySignature));
    for (const foreignKey of current.foreignKeys) {
      const signature = foreignKeySignature(foreignKey);
      if (!kept.has(signature)) continue;
      const alters = [
        ...foreignKey.columns.map((column) => retyped.get(`${name}.${column}`)),
        ...foreignKey.referencedColumns.map((column) =>
          retyped.get(`${foreignKey.referencedTable}.${column}`),
        ),
      ].filter((step) => step !== undefined);
      if (alters.length === 0) continue;
      const declaredKey = table.foreignKeys.find((key) => foreignKeySignature(key) === signature);
      if (declaredKey === undefined) continue;
      const addition = foreignKeyAddition(name, declaredKey, 'blocking', true);
      extra.push(foreignKeyDrop(name, foreignKey, [addition, ...alters]), addition);
    }
  }
  return extra;
}

function describe(op: SchemaOperation, dialect: Dialect): string {
  switch (op.kind) {
    case 'create_table':
      return `create table ${op.table.name}`;
    case 'drop_table':
      return `drop table ${op.table}`;
    case 'drop_orphaned_table':
      return `drop orphaned table ${op.table} (its owner ${op.owner} is no longer declared)`;
    case 'adopt_table':
      return `adopt table ${op.table}`;
    case 'forget_table':
      return `forget table ${op.table} (it no longer exists)`;
    case 'add_column':
      return `add column ${op.table}.${op.column.name} ${op.column.type}${op.column.nullable ? '' : ' not null'}`;
    case 'drop_column':
      return `drop column ${op.table}.${op.column}`;
    case 'relax_column':
      return `drop not null on ${op.table}.${op.column.name} (the column is dropped later)`;
    case 'set_not_null':
      return `set not null on ${op.table}.${op.column.name}`;
    case 'alter_column':
      return `alter column ${op.table}.${op.column.name}: ${columnChanges(
        op.column,
        op.from,
        dialect,
      )
        .map((change) => change.note)
        .join(', ')}`;
    case 'create_index': {
      const action = op.replaces === undefined ? 'create' : 'replace';
      return `${action} ${op.index.unique ? 'unique ' : ''}index ${op.index.name} on ${op.table} (${op.index.columns.join(', ')})`;
    }
    case 'drop_index':
      return `drop index ${op.index.name} on ${op.table}`;
    case 'add_foreign_key':
      return `add foreign key ${op.foreignKey.name} on ${op.table} (${op.foreignKey.columns.join(', ')}) -> ${op.foreignKey.referencedTable} (${op.foreignKey.referencedColumns.join(', ')})`;
    case 'validate_foreign_key':
      return `validate foreign key ${op.foreignKey} on ${op.table}`;
    case 'drop_foreign_key':
      return `drop foreign key ${op.foreignKey} on ${op.table}`;
    case 'set_primary_key':
      return `set primary key of ${op.table} to (${op.columns.join(', ')})`;
    case 'rebuild_table':
      return `rebuild table ${op.table.name}`;
  }
}

/** The unit of each draft: drafts joined through `appliesWith`, directly or not, share one. */
function unitsOf(drafts: readonly Draft[]): number[] {
  const position = new Map(drafts.map((step, index) => [step, index]));
  const parent = drafts.map((_step, index) => index);
  const root = (index: number): number => {
    let current = index;
    while (parent[current] !== current) current = parent[current] as number;
    return current;
  };
  drafts.forEach((step, index) => {
    for (const other of step.appliesWith ?? []) {
      const otherIndex = position.get(other);
      if (otherIndex !== undefined) parent[root(otherIndex)] = root(index);
    }
  });
  return drafts.map((_step, index) => root(index));
}

/**
 * Which operations of a plan a push defers, and why, given which digests
 * are approved and which are held back from the start (`held`: contract work
 * in a release push, destructive work on a managed plugin's path). An
 * unapproved blocking or destructive operation waits for approval; any
 * other operation that depends on a deferred one, or applies together with
 * one, waits with it. Decided for the whole plan before anything applies,
 * because a unit's first member applies before its last is reached in plan
 * order.
 */
export function planDeferrals(
  operations: readonly PlannedOperation[],
  approved: (digest: string) => boolean,
  held: (op: PlannedOperation) => DeferralReason | undefined = () => undefined,
): Map<string, DeferralReason> {
  const deferred = new Map<string, DeferralReason>();
  for (const op of operations) {
    const reason = held(op);
    if (reason !== undefined) deferred.set(op.digest, reason);
    else if (op.classification !== 'safe' && !approved(op.digest)) {
      deferred.set(op.digest, 'approval');
    }
  }
  propagateDeferrals(operations, deferred);
  return deferred;
}

/** Defer every operation that depends on, or applies together with, a deferred one. */
export function propagateDeferrals(
  operations: readonly PlannedOperation[],
  deferred: Map<string, DeferralReason>,
): void {
  let grew = deferred.size > 0;
  while (grew) {
    grew = false;
    for (const op of operations) {
      if (deferred.has(op.digest)) continue;
      if ([...op.dependsOn, ...op.appliesWith].some((digest) => deferred.has(digest))) {
        deferred.set(op.digest, 'dependency');
        grew = true;
      }
    }
  }
}

/** The drafts each draft depends on, by position. */
function dependenciesOf(drafts: readonly Draft[]): Set<number>[] {
  const position = new Map(drafts.map((step, index) => [step, index]));
  return drafts.map((step, index) => {
    const dependsOn = new Set<number>();
    const adopt = drafts.findIndex(
      (other) =>
        other.operation.kind === 'adopt_table' && other.table === step.table && other !== step,
    );
    if (adopt !== -1) dependsOn.add(adopt);
    for (const required of step.requires ?? []) {
      const at = position.get(required);
      if (at !== undefined) dependsOn.add(at);
    }
    const needs: { table: string; columns: readonly string[] }[] = [];
    const op = step.operation;
    if (op.kind === 'add_foreign_key') {
      needs.push(
        { table: op.table, columns: op.foreignKey.columns },
        { table: op.foreignKey.referencedTable, columns: op.foreignKey.referencedColumns },
      );
    } else if (op.kind === 'create_index') {
      needs.push({ table: op.table, columns: op.index.columns });
    }
    for (const need of needs) {
      drafts.forEach((other, at) => {
        if (at === index || other.table !== need.table || other.rank >= step.rank) return;
        if (other.columns?.some((column) => need.columns.includes(column)) === true) {
          dependsOn.add(at);
        }
      });
    }
    return dependsOn;
  });
}

/** Whether a draft only makes way for the rest of its unit. */
function makesWay(step: Draft): boolean {
  return step.operation.kind === 'drop_foreign_key' || step.operation.kind === 'drop_index';
}

/**
 * Each draft's phase: its own, lifted to the phase of anything it depends
 * on, and shared by its unit (the latest phase of the unit's members that do
 * not merely make way for the others).
 */
function phasesOf(
  drafts: readonly Draft[],
  dependencies: readonly Set<number>[],
  units: readonly number[],
  dialect: Dialect,
): SchemaPhase[] {
  const phases = drafts.map((step) => operationPhase(step.operation, dialect));
  const unitPhase = new Map<number, SchemaPhase>();
  drafts.forEach((step, index) => {
    const unit = units[index] as number;
    const members = drafts.filter((_other, at) => units[at] === unit);
    const deciding = members.some((member) => !makesWay(member))
      ? members.filter((member) => !makesWay(member))
      : members;
    if (!deciding.includes(step)) return;
    unitPhase.set(unit, laterPhase(unitPhase.get(unit) ?? 'expand', phases[index] as SchemaPhase));
  });
  drafts.forEach((_step, index) => {
    phases[index] = unitPhase.get(units[index] as number) ?? (phases[index] as SchemaPhase);
  });
  let changed = true;
  while (changed) {
    changed = false;
    drafts.forEach((_step, index) => {
      let phase = phases[index] as SchemaPhase;
      for (const dependency of dependencies[index] ?? []) {
        phase = laterPhase(phase, phases[dependency] as SchemaPhase);
      }
      const unit = units[index] as number;
      drafts.forEach((_other, at) => {
        if (units[at] === unit) phase = laterPhase(phase, phases[at] as SchemaPhase);
      });
      if (phase !== phases[index]) {
        phases[index] = phase;
        changed = true;
      }
    });
  }
  return phases;
}

function checkOwners(input: PlanInput): Map<string, { owner: string; table: TableState }> {
  if (!Array.isArray(input.owners) || input.owners.length === 0) {
    throw new SchemaErrors.Error('invalid_source', { field: 'owners' });
  }
  const seen = new Set<string>();
  const declared = new Map<string, { owner: string; table: TableState }>();
  for (const { owner, tables } of input.owners) {
    if (seen.has(owner)) throw new SchemaErrors.Error('invalid_source', { field: 'owners' });
    seen.add(owner);
    for (const table of tables) {
      if (declared.has(table.name)) {
        throw new SchemaErrors.Error('duplicate_table', { table: table.name });
      }
      declared.set(table.name, { owner, table });
    }
  }
  return declared;
}

/**
 * Plan the push of every owner of `input`. Throws `schema.owned_by_another`
 * when a declared table belongs to an owner that does not declare it,
 * `schema.duplicate_table` when two owners declare one table, and, with
 * `refuseAdoption`, `schema.table_exists` for a declared table that exists
 * unowned.
 */
export function planSchema(input: PlanInput): SchemaPlan {
  const { dialect, ownership } = input;
  const declared = checkOwners(input);
  const owners = new Set(input.owners.map((entry) => entry.owner));
  const managed = input.managed ?? new Set<string>();
  const live = new Map(input.live.tables.map((table) => [table.name, table]));
  const drafts: Draft[] = [];
  const unmanaged: string[] = [];
  const orphaned: OrphanedTable[] = [];
  const own = (owner: string, steps: readonly Draft[]): void => {
    for (const step of steps) {
      step.owner = owner;
      drafts.push(step);
    }
  };

  for (const [name, { owner, table }] of declared) {
    const tableOwner = ownership.get(name);
    if (tableOwner !== undefined && tableOwner !== owner) {
      throw new SchemaErrors.Error('owned_by_another', { table: name, owner: tableOwner });
    }
    const current = live.get(name);
    if (current === undefined) {
      const steps = [
        draft({
          operation: { kind: 'create_table', table },
          classification: 'safe',
          table: name,
          columns: table.columns.map((column) => column.name),
          rank: RANK.create_table,
        }),
      ];
      if (dialect !== 'sqlite') {
        for (const foreignKey of table.foreignKeys) {
          steps.push(foreignKeyAddition(name, foreignKey, 'safe', false));
        }
      }
      own(owner, steps);
      continue;
    }
    if (tableOwner === undefined && input.refuseAdoption === true) {
      throw new SchemaErrors.Error('table_exists', { table: name });
    }
    const changes =
      dialect === 'sqlite'
        ? sqliteTableChanges(table, current)
        : serverTableChanges(table, current, dialect);
    if (tableOwner === undefined) {
      own(owner, [
        draft({
          operation: { kind: 'adopt_table', table: name },
          classification: changes.length === 0 ? 'safe' : 'blocking',
          table: name,
          rank: RANK.adopt_table,
        }),
      ]);
    }
    own(owner, changes);
  }
  if (dialect !== 'sqlite') {
    const tables = new Map([...declared].map(([name, entry]) => [name, entry.table]));
    for (const step of reattachedForeignKeys(drafts, tables, live)) {
      own(declared.get(step.table)?.owner ?? '', [step]);
    }
  }

  for (const table of input.live.tables) {
    if (declared.has(table.name) || LEDGER_TABLE_NAMES.has(table.name)) continue;
    const tableOwner = ownership.get(table.name);
    if (tableOwner === undefined) {
      unmanaged.push(table.name);
    } else if (owners.has(tableOwner)) {
      own(tableOwner, [
        draft({
          operation: { kind: 'drop_table', table: table.name },
          classification: 'destructive',
          table: table.name,
          rank: RANK.drop_table,
        }),
      ]);
    } else if (input.complete === true && !managed.has(tableOwner)) {
      orphaned.push({ table: table.name, owner: tableOwner });
      own(tableOwner, [
        draft({
          operation: { kind: 'drop_orphaned_table', table: table.name, owner: tableOwner },
          classification: 'destructive',
          table: table.name,
          rank: RANK.drop_orphaned_table,
        }),
      ]);
    }
  }
  for (const [table, tableOwner] of ownership) {
    if (live.has(table) || declared.has(table)) continue;
    const forgets = owners.has(tableOwner) || (input.complete === true && !managed.has(tableOwner));
    if (!forgets) continue;
    own(tableOwner, [
      draft({
        operation: { kind: 'forget_table', table },
        classification: 'safe',
        table,
        rank: RANK.forget_table,
      }),
    ]);
  }

  const dependencies = dependenciesOf(drafts);
  const units = unitsOf(drafts);
  const phases = phasesOf(drafts, dependencies, units, dialect);
  const digests = drafts.map((step) =>
    canonicalDigest({ operation: step.operation, target: live.get(step.table) ?? null }).slice(
      0,
      16,
    ),
  );
  const position = new Map(drafts.map((step, index) => [step, index]));
  const operations = drafts.map((step, index): PlannedOperation => {
    const unit = units[index] as number;
    const superseding =
      step.supersededBy === undefined ? undefined : position.get(step.supersededBy);
    return Object.freeze({
      digest: digests[index] as string,
      owner: step.owner,
      operation: step.operation,
      classification: step.classification,
      phase: phases[index] as SchemaPhase,
      summary: describe(step.operation, dialect),
      statements: Object.freeze(emit(step.operation, dialect)),
      dependsOn: Object.freeze([...(dependencies[index] ?? [])].map((at) => digests[at] as string)),
      appliesWith: Object.freeze(
        digests.filter((_digest, at) => at !== index && units[at] === unit),
      ),
      ...(superseding === undefined ? {} : { supersededBy: digests[superseding] }),
    });
  });
  const order = operations
    .map((op, index) => ({ op, step: drafts[index] as Draft }))
    .sort(
      (a, b) =>
        PHASE_ORDER[a.op.phase] - PHASE_ORDER[b.op.phase] ||
        a.step.rank - b.step.rank ||
        (a.step.table < b.step.table ? -1 : a.step.table > b.step.table ? 1 : 0),
    )
    .map(({ op }) => op);

  return Object.freeze({
    dialect,
    owners: Object.freeze(
      input.owners.map(({ owner, tables }) =>
        Object.freeze({ owner, declaredDigest: declaredDigest(tables, dialect) }),
      ),
    ),
    operations: Object.freeze(order),
    unmanaged: Object.freeze(unmanaged.sort()),
    orphaned: Object.freeze(
      orphaned.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0)),
    ),
  });
}
