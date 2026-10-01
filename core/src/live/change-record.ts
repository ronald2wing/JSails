/**
 * The live layer's change record: which row of which collection a committed
 * write touched, and nothing else.
 *
 * A {@link LiveChange} carries no column value, no sequence and no timestamp.
 * Whoever needs the row reads it again under its own access rules, so nothing
 * a subscriber may not see ever travels through the feed, and a record that
 * arrives twice, late, or after a newer one costs one more read and changes
 * nothing.
 */

/**
 * A JSON scalar: what a primary-key value is in a {@link LiveChange}.
 *
 * @public
 */
export type JsonScalar = string | number | boolean | null;

/** A complete projected row, as a subscriber receives it. */
export type LiveRow = Readonly<Record<string, unknown>>;

/**
 * What a change says about its collection: a keyed row was written
 * (`upsert`) or deleted (`delete`), or some rows changed and the write cannot
 * say which (`invalidate`).
 *
 * The operation is informative. Batches of different processes reach the feed
 * in an order that need not be their commit order, so a consumer reads the
 * row's present state for either keyed operation.
 *
 * @public
 */
export type LiveChangeOp = 'upsert' | 'delete' | 'invalidate';

/** One committed change, keys only. */
export interface LiveChange {
  /** The table the rows belong to. */
  readonly collection: string;
  readonly op: LiveChangeOp;
  /**
   * The primary key in column order, present unless `op` is `invalidate`. A
   * `bigint` is its decimal string, a `Date` its ISO string, and bytes are
   * base64, as {@link keyScalars} writes them.
   */
  readonly key?: readonly JsonScalar[];
}

/**
 * An `invalidate` of `collection`.
 *
 * @public
 */
export function invalidation(collection: string): LiveChange {
  return Object.freeze({ collection, op: 'invalidate' });
}

/**
 * The JSON form of a primary-key value, or `undefined` for a value that has
 * none (an object, a symbol, a number that is not finite).
 */
export function keyScalar(value: unknown): JsonScalar | undefined {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : undefined;
    case 'bigint':
      return String(value);
    case 'object':
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
      }
      if (value instanceof Uint8Array) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
      }
      return undefined;
    default:
      return undefined;
  }
}

/**
 * The JSON form of a primary key, or `undefined` when a value has none.
 *
 * @public
 */
export function keyScalars(values: readonly unknown[]): readonly JsonScalar[] | undefined {
  const key: JsonScalar[] = [];
  for (const value of values) {
    const scalar = keyScalar(value);
    if (scalar === undefined) {
      return undefined;
    }
    key.push(scalar);
  }
  return key.length === 0 ? undefined : Object.freeze(key);
}

function isJsonScalar(value: unknown): value is JsonScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Whether `value` is a well-formed {@link LiveChange}: what a reader of a
 * shared feed checks before it trusts an entry another process wrote.
 */
export function isLiveChange(value: unknown): value is LiveChange {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { collection, op, key } = value as Record<string, unknown>;
  if (typeof collection !== 'string' || collection.length === 0) {
    return false;
  }
  if (op === 'invalidate') {
    return key === undefined;
  }
  return (
    (op === 'upsert' || op === 'delete') &&
    Array.isArray(key) &&
    key.length > 0 &&
    key.every(isJsonScalar)
  );
}
