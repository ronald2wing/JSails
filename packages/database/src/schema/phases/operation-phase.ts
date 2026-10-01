/**
 * The phase of one schema operation, decided from the operation alone, so a
 * plan read back from `db:diff` says exactly when a push runs each step.
 *
 * - `expand`: what makes the database accept the new code without breaking
 *   the old: creating, adopting and forgetting tables, adding columns, the
 *   loosening parts of a column change (wider type, dropped NOT NULL, a set
 *   default, an identity, a collation, a dropped check), relaxing a column
 *   the plan drops later, a primary key on a table that has none, an index
 *   on SQLite, and a SQLite rebuild that adds or loosens anything (the planner
 *   splits off what it also removes or tightens).
 * - `online`: index builds and foreign keys on existing server tables, which
 *   run outside any transaction without blocking writers (PostgreSQL
 *   `CONCURRENTLY` and `NOT VALID`/`VALIDATE`, MariaDB `LOCK=NONE`).
 * - `contract`: what only the old code needs gone or only the new code can
 *   live with: every drop, the tightening parts of a column change (narrower
 *   type, NOT NULL, a check, a dropped identity, a NOT NULL column's dropped
 *   default), a replaced primary key, and a SQLite rebuild that only removes
 *   or tightens.
 *
 * A column whose type changes to one that holds none of its values (text
 * turned encrypted) is contract work, after the data migrations, that the new
 * code cannot live without either ({@link blocksServing}).
 *
 * The planner then lifts an operation to the phase of what it depends on,
 * and gives a unit the phase of its latest member that is not a drop making
 * way for it (see `schema-plan.ts`).
 */

import type { Dialect } from '../../engine/contract.js';
import type { TableState } from '../../model/index.js';
import { columnChanges, isIncompatibleType } from '../column-change.js';
import type { SchemaOperation, SchemaPhase } from '../schema-operation.js';
import type { LiveTable } from '../schema-state.js';

/** The phases in the order a push runs them. */
export const PHASE_ORDER: Readonly<Record<SchemaPhase, number>> = {
  expand: 0,
  online: 1,
  contract: 2,
};

/** The later of two phases. */
export function laterPhase(a: SchemaPhase, b: SchemaPhase): SchemaPhase {
  return PHASE_ORDER[b] > PHASE_ORDER[a] ? b : a;
}

function signature(foreignKey: {
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly referencedColumns: readonly string[];
  readonly onDelete: string;
}): string {
  return `${foreignKey.columns.join(',')}>${foreignKey.referencedTable}(${foreignKey.referencedColumns.join(',')})/${foreignKey.onDelete}`;
}

/**
 * Whether a SQLite rebuild of `from` into `table` adds or loosens anything:
 * a column, a loosening column change, a primary key where there was none,
 * or a foreign key. A rebuild that only removes or tightens is contract work.
 */
export function rebuildLoosens(table: TableState, from: LiveTable): boolean {
  const live = new Map(from.columns.map((column) => [column.name, column]));
  for (const column of table.columns) {
    const current = live.get(column.name);
    if (current === undefined) return true;
    if (columnChanges(column, current, 'sqlite').some((change) => !change.tightening)) return true;
  }
  if (from.primaryKey.length === 0 && table.primaryKey.length > 0) return true;
  const liveKeys = new Set(from.foreignKeys.map(signature));
  return table.foreignKeys.some((foreignKey) => !liveKeys.has(signature(foreignKey)));
}

/**
 * Whether `op` is a SQLite rebuild that takes away something the live table
 * offers its code, whatever else it does: a column, an index, a foreign key,
 * a tightened column, another primary key, or a new column every insert must
 * write. The planner splits such a rebuild from one that adds or loosens
 * where it can (`schema-plan.ts`); one it cannot split still runs in expand,
 * and a release push holds it back for this.
 */
export function removesOrTightens(op: SchemaOperation): boolean {
  if (op.kind !== 'rebuild_table') return false;
  const { table, from } = op;
  const declared = new Map(table.columns.map((column) => [column.name, column]));
  const live = new Set(from.columns.map((column) => column.name));
  return (
    from.columns.some((current) => {
      const column = declared.get(current.name);
      return (
        column === undefined ||
        columnChanges(column, current, 'sqlite').some((change) => change.tightening)
      );
    }) ||
    table.columns.some(
      (column) =>
        !live.has(column.name) &&
        !column.nullable &&
        !column.identity &&
        column.default === undefined,
    ) ||
    (from.primaryKey.length > 0 && from.primaryKey.join() !== table.primaryKey.join()) ||
    from.indexes.some((index) => !table.indexes.some((other) => other.name === index.name)) ||
    // A key redefined on the same columns replaces the live one.
    from.foreignKeys.some(
      (key) => !table.foreignKeys.some((other) => other.columns.join() === key.columns.join()),
    )
  );
}

/**
 * Whether the declared code cannot serve while `op` waits: expand and online
 * work, and contract work that gives a column a type neither the old one's
 * values fit nor the reverse, so only one of the two releases can use it.
 */
export function blocksServing(op: {
  readonly operation: SchemaOperation;
  readonly phase: SchemaPhase;
}): boolean {
  const { operation, phase } = op;
  if (phase !== 'contract') return true;
  switch (operation.kind) {
    case 'alter_column':
      return isIncompatibleType(operation.from.type, operation.column.type);
    case 'rebuild_table': {
      const live = new Map(operation.from.columns.map((column) => [column.name, column.type]));
      return operation.table.columns.some((column) => {
        const type = live.get(column.name);
        return type !== undefined && isIncompatibleType(type, column.type);
      });
    }
    default:
      return false;
  }
}

/** The phase `op` runs in on `dialect`, before the planner lifts it for its dependencies. */
export function operationPhase(op: SchemaOperation, dialect: Dialect): SchemaPhase {
  switch (op.kind) {
    case 'create_table':
    case 'adopt_table':
    case 'forget_table':
    case 'add_column':
    case 'relax_column':
      return 'expand';
    case 'alter_column':
      return columnChanges(op.column, op.from, dialect).some((change) => change.tightening)
        ? 'contract'
        : 'expand';
    case 'create_index':
    case 'add_foreign_key':
      return op.online ? 'online' : 'expand';
    case 'validate_foreign_key':
      return 'online';
    case 'set_primary_key':
      return op.hadKey ? 'contract' : 'expand';
    case 'rebuild_table':
      return rebuildLoosens(op.table, op.from) ? 'expand' : 'contract';
    case 'set_not_null':
    case 'drop_table':
    case 'drop_orphaned_table':
    case 'drop_column':
    case 'drop_index':
    case 'drop_foreign_key':
      return 'contract';
  }
}
