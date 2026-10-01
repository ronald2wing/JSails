/**
 * The first half of a SQLite rebuild that both loosens a table and removes or
 * tightens something in it. SQLite changes a table by copying it, so nothing
 * keeps the two halves apart by themselves as the servers' separate `ALTER`s
 * do; {@link loosenedTable} gives the table in between, which serves the old
 * code and the new one. The planner rebuilds into it in expand, and from it
 * into the declared table in contract.
 *
 * It holds every declared column, loosened but not tightened (a new required
 * one nullable, until the data migrations filled it), and every live column
 * nothing declares any more, nullable when an insert could not leave it out;
 * the live primary key where there is one; and the declared foreign keys and
 * indexes beside the live ones under other names.
 */

import type {
  ColumnDefaultState,
  ColumnState,
  ForeignKeyState,
  IndexState,
  TableState,
} from '../model/index.js';
import { columnChanges, liveColumnOf } from './column-change.js';
import type {
  LiveColumn,
  LiveDefault,
  LiveForeignKey,
  LiveIndex,
  LiveTable,
} from './schema-state.js';

/** The table between the live and the declared one. */
export interface LoosenedTable {
  /** What the expand rebuild creates. */
  readonly table: TableState;
  /** What introspection reads once it has. */
  readonly live: LiveTable;
}

const HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * A live default as one a column is declared with, so it can be written
 * again; `null` when it has no such form (an expression).
 */
function carriedDefault(type: string, current: LiveDefault): ColumnDefaultState | null {
  if (current.kind === 'now') return { kind: 'now' };
  if (current.kind === 'expression') return null;
  const { text } = current;
  if (type.includes('blob')) {
    return HEX.test(text)
      ? { kind: 'value', value: Uint8Array.from(Buffer.from(text, 'hex')) }
      : null;
  }
  // In a numeric column the keywords are 1 and 0. Any other literal's text
  // takes the column's affinity when a row stores it.
  if (!/char|clob|text/.test(type) && (text === 'true' || text === 'false')) {
    return { kind: 'value', value: text === 'true' ? 1 : 0 };
  }
  return { kind: 'value', value: text };
}

/** A live column nothing declares, kept as it is but for `nullable`. */
function keptColumn(current: LiveColumn, nullable: boolean): ColumnState | undefined {
  const value =
    current.default === undefined ? undefined : carriedDefault(current.type, current.default);
  if (value === null) return undefined;
  return {
    name: current.name,
    property: current.name,
    // No model says what the column holds, and the DDL is written from `type`.
    portable: { kind: 'text' },
    type: current.type,
    nullable,
    identity: current.identity,
    ...(value === undefined ? {} : { default: value }),
  };
}

/** A declared column on its live counterpart, with only what loosens it. */
function loosenedColumn(column: ColumnState, current: LiveColumn): ColumnState | undefined {
  const tightened = new Set(
    columnChanges(column, current, 'sqlite')
      .filter((change) => change.tightening)
      .map((change) => change.property),
  );
  if (tightened.size === 0) return column;
  if (tightened.has('identity')) return undefined;
  const { default: declared, encrypted, ...rest } = column;
  const retyped = tightened.has('type');
  const type = retyped ? current.type : column.type;
  let value: ColumnDefaultState | null | undefined = declared;
  if (tightened.has('default') && current.default !== undefined) {
    value = carriedDefault(type, current.default);
  }
  if (value === null) return undefined;
  return {
    ...rest,
    // A column waiting for its type to turn encrypted still holds plaintext.
    ...(retyped || encrypted === undefined ? {} : { encrypted }),
    type,
    nullable: column.nullable || current.nullable,
    ...(value === undefined ? {} : { default: value }),
  };
}

function keptForeignKey(key: LiveForeignKey): ForeignKeyState | undefined {
  const { name, columns, referencedTable, referencedColumns, onDelete } = key;
  return onDelete === 'set default'
    ? undefined
    : { name, columns, referencedTable, referencedColumns, onDelete, indexed: false };
}

function keptIndex(index: LiveIndex): IndexState | undefined {
  const columns = index.columns.filter((name) => name !== null);
  return index.partial || columns.length < index.columns.length
    ? undefined
    : { name: index.name, columns, unique: index.unique, origin: 'declared' };
}

/** Every element that is not `undefined`, or `undefined` when one is. */
function whole<T>(values: readonly (T | undefined)[]): readonly T[] | undefined {
  const present = values.filter((value) => value !== undefined);
  return present.length === values.length ? present : undefined;
}

/**
 * The table between `live` and `declared`, or `undefined` when there is
 * none: something to keep cannot be written again (a default that is an
 * expression, a partial index), or an identity needs a primary key that only
 * the declared table has.
 */
export function loosenedTable(declared: TableState, live: LiveTable): LoosenedTable | undefined {
  const liveColumns = new Map(live.columns.map((column) => [column.name, column]));
  const declaredColumns = new Set(declared.columns.map((column) => column.name));
  const primaryKey = live.primaryKey.length === 0 ? declared.primaryKey : live.primaryKey;
  const columns = whole([
    ...declared.columns.map((column): ColumnState | undefined => {
      const current = liveColumns.get(column.name);
      if (current !== undefined) return loosenedColumn(column, current);
      return column.default === undefined && !column.identity
        ? { ...column, nullable: true }
        : column;
    }),
    ...live.columns
      .filter((column) => !declaredColumns.has(column.name))
      .map((column) =>
        keptColumn(
          column,
          column.nullable ||
            (column.default === undefined && !column.identity && !primaryKey.includes(column.name)),
        ),
      ),
  ]);
  const declaredKeys = new Set(declared.foreignKeys.map((key) => key.columns.join()));
  const foreignKeys = whole(
    live.foreignKeys
      .filter((key) => !declaredKeys.has(key.columns.join()))
      .map((key) => keptForeignKey(key)),
  );
  const declaredIndexes = new Set(declared.indexes.map((index) => index.name));
  const indexes = whole(
    live.indexes
      .filter((index) => !declaredIndexes.has(index.name))
      .map((index) => keptIndex(index)),
  );
  if (columns === undefined || foreignKeys === undefined || indexes === undefined) return undefined;
  const soleKey = primaryKey.length === 1 ? primaryKey[0] : undefined;
  if (columns.some((column) => column.identity && column.name !== soleKey)) return undefined;
  const table: TableState = {
    ...declared,
    columns,
    primaryKey,
    foreignKeys: [...declared.foreignKeys, ...foreignKeys],
    indexes: [...declared.indexes, ...indexes],
  };
  return {
    table,
    live: {
      name: table.name,
      columns: columns.map((column) => liveColumnOf(column)),
      primaryKey,
      indexes: table.indexes.map(({ name, columns: indexed, unique }) => ({
        name,
        columns: indexed,
        unique,
        valid: true,
        partial: false,
        constraint: false,
      })),
      foreignKeys: table.foreignKeys.map(
        ({ name, columns: keyed, referencedTable, referencedColumns, onDelete }) => ({
          name,
          columns: keyed,
          referencedTable,
          referencedColumns,
          onDelete,
          valid: true,
        }),
      ),
    },
  };
}
