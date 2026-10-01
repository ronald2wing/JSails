/**
 * Value conversion between TypeORM and the data layer's engine, which binds
 * and returns plain values only: a `Date` is bound as its UTC text, and a
 * date or JSON column, which comes back as the server's text, is read as the
 * value TypeORM's own driver modules would have produced.
 */

import { QueryResult } from 'typeorm';
import type { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata.js';

import { LegacyErrors } from './legacy-errors.js';
import type { LegacyDialect, LegacyResult, LegacyValue } from './legacy-host.js';

/** `2024-05-01 10:20:30.123`, in UTC. */
function utcText(date: Date, dialect: LegacyDialect): string {
  if (Number.isNaN(date.getTime())) {
    throw new LegacyErrors.Error('unsupported', { operation: 'a value of this type' });
  }
  const text = date.toISOString().replace('T', ' ').slice(0, 23);
  // `timestamptz` reads an unmarked literal in the session's zone.
  return dialect === 'postgres' ? `${text}+00` : text;
}

/** One parameter as the engine binds it. */
function boundValue(value: unknown, dialect: LegacyDialect): LegacyValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return utcText(value, dialect);
  if (value instanceof Uint8Array) return value;
  switch (typeof value) {
    case 'string':
    case 'bigint':
    case 'number':
      return value;
    case 'boolean':
      return dialect === 'postgres' ? value : value ? 1 : 0;
    default:
      throw new LegacyErrors.Error('unsupported', { operation: 'a value of this type' });
  }
}

/** A statement's parameters as the engine binds them. */
export function boundValues(parameters: unknown, dialect: LegacyDialect): readonly LegacyValue[] {
  if (parameters === undefined || parameters === null) return [];
  if (!Array.isArray(parameters)) {
    throw new LegacyErrors.Error('unsupported', { operation: 'named parameters' });
  }
  return parameters.map((value) => boundValue(value, dialect));
}

const TIMESTAMP_TYPES: ReadonlySet<unknown> = new Set([
  Date,
  'datetime',
  'timestamp',
  'timestamptz',
  'timestamp with time zone',
  'timestamp without time zone',
]);
const JSON_TYPES: ReadonlySet<unknown> = new Set(['json', 'jsonb']);
const TIMESTAMP_TEXT =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00(?::?00)?)?$/;

/** The instant of a server's timestamp text, which the engine's sessions write in UTC. */
function timestampOf(text: string): Date | undefined {
  const match = TIMESTAMP_TEXT.exec(text);
  if (match === null) return undefined;
  const [, date, time, fraction = ''] = match;
  return new Date(`${String(date)}T${String(time)}.${fraction.slice(0, 3).padEnd(3, '0')}Z`);
}

/** A stored value, before TypeORM hydrates it, as its native driver module would return it. */
export function storedValue(value: unknown, column: ColumnMetadata): unknown {
  if (typeof value !== 'string') return value;
  if (TIMESTAMP_TYPES.has(column.type)) return timestampOf(value) ?? value;
  return value;
}

/** Whether TypeORM leaves decoding this column's text to the driver module. */
export function isDriverDecodedJson(column: ColumnMetadata, dialect: LegacyDialect): boolean {
  return dialect === 'postgres' && JSON_TYPES.has(column.type) && column.isArray !== true;
}

/** Statements whose result is rows: a read, or a write with a `RETURNING` clause. */
const WRITE = /^\s*(?:insert|update|delete|replace)\b/i;
const RETURNING = /\breturning\b/i;

/**
 * `result` in the shape TypeORM's query runner of `dialect` gives its callers:
 * `raw` is the driver module's own result there, which TypeORM and some
 * callers read.
 */
export function queryResult(
  sql: string,
  result: LegacyResult,
  dialect: LegacyDialect,
): QueryResult {
  const shaped = new QueryResult();
  const rows = result.rows.map((row) => ({ ...row }));
  const insertId = result.insertId === undefined ? undefined : Number(result.insertId);
  const isWrite = WRITE.test(sql);
  const returnsRows = rows.length > 0 || !isWrite || RETURNING.test(sql);
  shaped.affected = result.affected;
  shaped.records = rows;
  if (dialect === 'postgres') {
    const isUpdate = /^\s*(?:update|delete)\b/i.test(sql);
    shaped.raw = isUpdate ? [rows, result.affected] : rows;
  } else if (dialect === 'mariadb') {
    shaped.raw = returnsRows ? rows : { affectedRows: result.affected, insertId: insertId ?? 0 };
  } else {
    shaped.raw = returnsRows && !(isWrite && rows.length === 0) ? rows : (insertId ?? 0);
  }
  return shaped;
}
