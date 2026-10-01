/**
 * The upsert clause of `insertAll`: which upserts mean the same on every
 * driver, lowered to the statement's conflict clause.
 *
 * MariaDB's `ON DUPLICATE KEY UPDATE` names no target: a conflict on any
 * unique key updates the row it hit. So the target must be the model's
 * primary key or a declared unique index, and no other unique key of the
 * model may be able to conflict; on the other drivers such a conflict would
 * be a unique violation, on MariaDB a write of the wrong row. Two given rows
 * with the same target are refused as well: PostgreSQL fails them, the other
 * drivers let the last one win. A model with optimistic locking is refused,
 * since an upsert neither checks nor moves the version.
 *
 * The rules are checked on every driver, before any statement.
 */

import type { ModelCodecs } from '../codec/model-codecs.js';
import type { SqlValue } from '../engine/contract.js';
import type { OnConflict } from '../engine/statement.js';
import { QueryErrors } from '../query/query-errors.js';
import type { EncodedRows } from '../statement/model-values.js';
import type { ColumnKey } from '../statement/where.js';

/**
 * The upsert of an `insertAll`.
 *
 * @public
 */
export interface UpsertClause<T> {
  /** The properties of the primary key or of a declared unique index. */
  readonly target: readonly ColumnKey<T>[];
  /** The properties a stored row takes from the given one. */
  readonly update: readonly ColumnKey<T>[];
}

type Refusal =
  'target' | 'other_unique_key' | 'lock_version' | 'update' | 'duplicate_rows' | 'parent_key';

type UpdateConflict = Extract<OnConflict, { readonly action: 'update' }>;

function sameColumns(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((column) => b.includes(column));
}

function valueKey(value: SqlValue): string {
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
  return `${typeof value}:${String(value)}`;
}

/**
 * The conflict clause of `clause` for `rows` of `codecs`' model.
 *
 * @throws `query.invalid_argument` for a malformed clause or a property the
 *   model does not have, and `query.unsupported_upsert` (see the module
 *   documentation).
 */
export function compileUpsert<T>(
  codecs: ModelCodecs,
  clause: UpsertClause<T>,
  rows: EncodedRows,
): UpdateConflict {
  const { spec } = codecs;
  const refuse = (reason: Refusal): never => {
    throw new QueryErrors.Error('unsupported_upsert', { model: spec.name, reason });
  };
  const invalid = (): never => {
    throw new QueryErrors.Error('invalid_argument', {
      model: spec.name,
      method: 'insertAll',
      argument: 'onConflict',
    });
  };
  const given: unknown = clause;
  if (given === null || typeof given !== 'object') return invalid();
  if (Object.keys(given).some((key) => key !== 'target' && key !== 'update')) return invalid();
  const columnsOf = (properties: unknown): readonly string[] => {
    if (!Array.isArray(properties) || properties.length === 0) return invalid();
    const columns = (properties as readonly unknown[]).map((property) => {
      const column = typeof property === 'string' ? codecs.property(property) : undefined;
      return column === undefined ? invalid() : column.column;
    });
    return new Set(columns).size === columns.length ? columns : invalid();
  };
  const target = columnsOf(clause.target);
  const updated = columnsOf(clause.update);
  if (spec.lockVersion) refuse('lock_version');
  const stored = (properties: readonly string[]): readonly string[] =>
    properties.map((property) => codecs.property(property)?.column ?? property);
  const primaryKey = stored(spec.primaryKey);
  const uniqueKeys = [
    // A key the database generates cannot be taken.
    ...(primaryKey.some((column) => rows.columns.includes(column)) ||
    sameColumns(primaryKey, target)
      ? [primaryKey]
      : []),
    ...spec.indexes.filter((index) => index.unique).map((index) => stored(index.columns)),
  ];
  if (!uniqueKeys.some((key) => sameColumns(key, target))) refuse('target');
  if (uniqueKeys.some((key) => !sameColumns(key, target))) refuse('other_unique_key');
  const tenant = spec.tenant === undefined ? undefined : codecs.property(spec.tenant)?.column;
  // The tenant policy stamps the tenant column of a row that leaves it out.
  if (target.some((column) => column !== tenant && !rows.columns.includes(column))) {
    refuse('target');
  }
  if (updated.some((column) => target.includes(column) || !rows.columns.includes(column))) {
    refuse('update');
  }
  const positions = target.flatMap((column) => {
    const position = rows.columns.indexOf(column);
    return position === -1 ? [] : [position];
  });
  const seen = new Set<string>();
  for (const row of rows.rows) {
    const values = positions.map((position) => row[position] ?? null);
    // NULL equals no key, so it never conflicts.
    if (values.includes(null)) continue;
    const key = JSON.stringify(values.map(valueKey));
    if (seen.has(key)) refuse('duplicate_rows');
    seen.add(key);
  }
  return Object.freeze({
    target: Object.freeze(target),
    action: 'update',
    update: Object.freeze(updated),
  });
}
