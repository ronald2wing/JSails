/**
 * The schema side of encrypted columns: the rename rule a diff and a push
 * enforce on what they plan, and the records a push leaves behind.
 *
 * A sealed value authenticates only under the additional authenticated data
 * it was sealed with, `<table>.<column>` unless the spec pins one, so a
 * renamed table or column must keep its old AAD or every value fails to
 * decrypt. The planner has no rename operation (a renamed column is an add
 * and a drop, which moves no data), so sealed data can only reach a new name
 * out of band. For every declared encrypted column whose live column already
 * holds binary data:
 *
 * - a recorded AAD that differs from the column's own is refused;
 * - with no record, a column that does not pin its AAD and holds any
 *   non-null value is refused: those values were sealed somewhere else.
 *
 * Both are `column_encryption.aad_changed`, raised before anything is applied.
 *
 * The records of a column are written before the operation that makes it
 * encrypted, because on a server each operation commits on its own: a push
 * that fails later must not leave a sealed column without its records. A
 * column the operation creates records its AAD and a completion (`@created`:
 * it never held plaintext); one it converts from plaintext records its AAD
 * and loses any completion an earlier failed push left. A table the server
 * refused to create gives its records back. After a push, every live
 * encrypted column without a record (one that was adopted) records its AAD,
 * and the records of columns that are gone, or are no longer encrypted, are
 * removed. A column whose drop, or whose change back to plaintext, still
 * waits keeps its records: the previous release still reads and seals it, and
 * declaring it again must find them.
 */

import type { Conn, Dialect } from '../engine/contract.js';
import { compileStatement } from '../engine/render.js';
import type { ColumnState, TableState } from '../model/index.js';
import { introspect } from '../schema/introspect.js';
import { writeMeta } from '../schema/schema-ledger.js';
import type { SchemaOperation } from '../schema/schema-operation.js';
import type { LiveColumn, SchemaState } from '../schema/schema-state.js';
import {
  aadKey,
  columnRecords,
  CREATED_MARK,
  deleteRecords,
  doneKey,
  recordKeys,
  type EncryptionLedger,
} from './encryption-ledger.js';
import { EncryptionErrors } from './encryption-errors.js';

const ORIGIN = 'schema';
const BINARY_TYPE = /^(?:varbinary|binary|bytea|blob|tinyblob|mediumblob|longblob)\b/;

/** A declared encrypted column. */
interface SealedDeclaration {
  readonly table: string;
  readonly column: ColumnState;
  /** `<table>.<column>`. */
  readonly location: string;
  /** The AAD its values are sealed under. */
  readonly aad: string;
  readonly pinned: boolean;
}

function sealedDeclarations(declared: readonly TableState[]): SealedDeclaration[] {
  const result: SealedDeclaration[] = [];
  for (const table of declared) {
    for (const column of table.columns) {
      if (column.encrypted === undefined) continue;
      const location = `${table.name}.${column.name}`;
      result.push({
        table: table.name,
        column,
        location,
        aad: column.encrypted.aad ?? location,
        pinned: column.encrypted.aad !== undefined,
      });
    }
  }
  return result;
}

/** Whether a live column holds bytes (as a sealed column does), not text or numbers. */
function holdsBytes(column: LiveColumn | undefined): column is LiveColumn {
  return column !== undefined && BINARY_TYPE.test(column.type);
}

function liveColumn(live: SchemaState, table: string, column: string): LiveColumn | undefined {
  return live.tables
    .find((candidate) => candidate.name === table)
    ?.columns.find((candidate) => candidate.name === column);
}

async function holdsValues(
  conn: Conn,
  dialect: Dialect,
  table: string,
  column: string,
): Promise<boolean> {
  const { sql, params } = compileStatement(
    {
      kind: 'select',
      from: { table },
      columns: [{ column }],
      where: { op: 'null', column, negate: true },
      limit: 1,
    },
    dialect,
  );
  return (await conn.query(sql, params, { origin: ORIGIN })).rows.length > 0;
}

/**
 * Refuse a declaration under which sealed values of a live column would no
 * longer authenticate (see the module header).
 *
 * @throws `column_encryption.aad_changed`.
 */
export async function assertSealedContinuity(
  conn: Conn,
  dialect: Dialect,
  declared: readonly TableState[],
  live: SchemaState,
  ledger: EncryptionLedger,
): Promise<void> {
  for (const declaration of sealedDeclarations(declared)) {
    if (!holdsBytes(liveColumn(live, declaration.table, declaration.column.name))) continue;
    const names = { table: declaration.table, column: declaration.column.name };
    const recorded = columnRecords(ledger, declaration.location).aad;
    if (recorded !== undefined) {
      if (recorded !== declaration.aad) throw new EncryptionErrors.Error('aad_changed', names);
    } else if (
      !declaration.pinned &&
      (await holdsValues(conn, dialect, declaration.table, declaration.column.name))
    ) {
      throw new EncryptionErrors.Error('aad_changed', names);
    }
  }
}

/** The columns `operation` declares, each with the live column it replaces, if any. */
function changedColumns(
  operation: SchemaOperation,
): { readonly table: string; readonly column: ColumnState; readonly from?: LiveColumn }[] {
  switch (operation.kind) {
    case 'create_table':
      return operation.table.columns.map((column) => ({ table: operation.table.name, column }));
    case 'add_column':
      return [{ table: operation.table, column: operation.column }];
    case 'alter_column':
      return [{ table: operation.table, column: operation.column, from: operation.from }];
    case 'rebuild_table':
      return operation.table.columns.map((column) => {
        const from = operation.from.columns.find((live) => live.name === column.name);
        return {
          table: operation.table.name,
          column,
          ...(from === undefined ? {} : { from }),
        };
      });
    default:
      return [];
  }
}

/** What {@link recordBeforeApply} works from. */
export interface SealedOperation {
  readonly conn: Conn;
  readonly dialect: Dialect;
  readonly operation: SchemaOperation;
  /** The records before the push. */
  readonly ledger: EncryptionLedger;
  /** Proves the push still holds its lock; called before each write. */
  readonly verify: () => Promise<void>;
}

/**
 * Write the records of the encrypted columns `operation` creates or converts
 * from plaintext, before it applies (see the module header).
 */
export async function recordBeforeApply(push: SealedOperation): Promise<void> {
  const { conn, dialect } = push;
  for (const { table, column, from } of changedColumns(push.operation)) {
    if (column.encrypted === undefined || holdsBytes(from)) continue;
    const location = `${table}.${column.name}`;
    await push.verify();
    await writeMeta(conn, dialect, aadKey(location), column.encrypted.aad ?? location);
    await push.verify();
    if (from === undefined) {
      await writeMeta(conn, dialect, doneKey(location, CREATED_MARK), '1');
    } else {
      const { done } = columnRecords(push.ledger, location);
      await deleteRecords(
        conn,
        dialect,
        [...done].map((id) => doneKey(location, id)),
      );
    }
  }
}

/**
 * Take back what {@link recordBeforeApply} wrote for a table the server
 * refused to create: a table of that name is someone else's, and the records
 * would speak for its values.
 */
export async function withdrawRecords(push: SealedOperation): Promise<void> {
  if (push.operation.kind !== 'create_table') return;
  const keys: string[] = [];
  for (const { table, column } of changedColumns(push.operation)) {
    if (column.encrypted === undefined) continue;
    const location = `${table}.${column.name}`;
    const before = columnRecords(push.ledger, location);
    if (before.aad === undefined) keys.push(aadKey(location));
    if (!before.done.has(CREATED_MARK)) keys.push(doneKey(location, CREATED_MARK));
  }
  await push.verify();
  await deleteRecords(push.conn, push.dialect, keys);
}

/** What {@link recordSealedColumns} works from. */
export interface SealedPush {
  readonly conn: Conn;
  readonly dialect: Dialect;
  /** The declared tables of every owner of the push. */
  readonly declared: readonly TableState[];
  /** The records before the push. */
  readonly ledger: EncryptionLedger;
  /** Proves the push still holds its lock; called before each write. */
  readonly verify: () => Promise<void>;
}

/** Complete and prune the records of encrypted columns (see the module header). */
export async function recordSealedColumns(push: SealedPush): Promise<void> {
  const { conn, dialect, ledger } = push;
  const declarations = sealedDeclarations(push.declared);
  const declared = new Map(push.declared.map((table) => [table.name, table]));
  const recorded = [...ledger.keys()].map((location) => {
    const dot = location.indexOf('.');
    return { location, table: location.slice(0, dot), column: location.slice(dot + 1) };
  });
  const tables = new Set([
    ...declarations.map(({ table }) => table),
    ...recorded.map(({ table }) => table),
  ]);
  if (tables.size === 0) return;
  const after = await introspect(conn, dialect, [...tables]);
  const sealed = new Set<string>();
  for (const declaration of declarations) {
    const column = declaration.column.name;
    if (!holdsBytes(liveColumn(after, declaration.table, column))) continue;
    sealed.add(declaration.location);
    if (columnRecords(ledger, declaration.location).aad === undefined) {
      await push.verify();
      await writeMeta(conn, dialect, aadKey(declaration.location), declaration.aad);
    }
  }
  const present = new Set(after.tables.map((table) => table.name));
  const stale: string[] = [];
  for (const { location, table, column } of recorded) {
    if (sealed.has(location)) continue;
    if (present.has(table)) {
      const declaration = declared.get(table);
      // Another owner's table, or one this push no longer declares that still
      // waits for its drop: its sealed values are as readable as before.
      if (declaration === undefined) continue;
      const target = declaration.columns.find((candidate) => candidate.name === column);
      const waits = target === undefined || !BINARY_TYPE.test(target.type);
      if (waits && holdsBytes(liveColumn(after, table, column))) continue;
    }
    stale.push(...recordKeys(ledger, location));
  }
  if (stale.length > 0) {
    await push.verify();
    await deleteRecords(conn, dialect, stale);
  }
}
