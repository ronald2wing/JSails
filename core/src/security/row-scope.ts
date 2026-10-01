/**
 * Row scope: which rows an actor may reach, as one declarative value that a
 * database and the process can both decide.
 *
 * A {@link RowScope} is a closed, frozen tree over a row's own columns,
 * built with {@link rowScope} (`rowScope.eq('authorId', actor.id)`). The data
 * package compiles it into a query's predicate, and
 * {@link evaluateRowScope} decides it for one record in memory: a record
 * already loaded, a change event, a row about to be written. Both readings
 * use SQL's three-valued logic, so they agree under `null` and negation, and
 * a row is in scope only when the answer is exactly true. A comparison with
 * `null`, with a column the record does not carry, or with a value of another
 * type is unknown, and unknown hides the row whether or not it is negated.
 *
 * The tree holds no callbacks, column-to-column comparisons, patterns or
 * relations: what it cannot say belongs in a policy's record rule.
 * {@link canonicalRowScope} is its text: two scopes with the same text select
 * the same rows, so subscriptions and caches can be shared by it.
 *
 * Browser-safe: the error registry is its one runtime import.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';

/**
 * A column value a scope can compare.
 *
 * @public
 */
export type RowScopeScalar = string | number | bigint | boolean | Date;

/**
 * A compared value as the tree stores it: a `Date` is its epoch milliseconds,
 * so the tree stays immutable.
 *
 * @public
 */
export type RowScopeValue = string | number | bigint | boolean | { readonly instant: number };

/**
 * A comparison operator of a scope.
 *
 * @public
 */
export type RowScopeComparison = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';

/**
 * A scope's tree, as the code compiling or evaluating it reads it.
 *
 * @public
 */
export type RowScopeNode =
  | {
      readonly op: RowScopeComparison;
      readonly field: string;
      readonly value: RowScopeValue;
    }
  | { readonly op: 'in'; readonly field: string; readonly values: readonly RowScopeValue[] }
  | { readonly op: 'isNull'; readonly field: string }
  | { readonly op: 'and' | 'or'; readonly items: readonly RowScopeNode[] }
  | { readonly op: 'not'; readonly item: RowScopeNode };

declare const scopedRow: unique symbol;

/**
 * The rows of `R` an actor may reach. Build it with {@link rowScope}.
 *
 * @public
 */
export type RowScope<R> = RowScopeNode & { readonly [scopedRow]?: (row: R) => void };

type Present<V> = Exclude<V, null | undefined>;

/**
 * The columns of `R` a scope can name: those holding a {@link RowScopeScalar}
 * or `null`.
 *
 * @public
 */
export type RowScopeField<R> = {
  [K in keyof R]-?: K extends string
    ? [Present<R[K]>] extends [never]
      ? never
      : [Present<R[K]>] extends [RowScopeScalar]
        ? K
        : never
    : never;
}[keyof R];

/**
 * The columns of `R` a scope can order: those not holding a boolean.
 *
 * @public
 */
export type RowScopeOrderedField<R> = {
  [K in RowScopeField<R>]: [Present<R[K]>] extends [Exclude<RowScopeScalar, boolean>] ? K : never;
}[RowScopeField<R>];

const ROW_SCOPE_ERRORS = {
  invalid_scope: {
    kind: 'invalid',
    message: 'a row scope is invalid: {problem}',
    context: {
      problem: [
        'invalid_field',
        'invalid_value',
        'invalid_list',
        'empty_and',
        'too_deep',
        'not_a_scope',
      ],
    },
    suggestion:
      'build a scope with rowScope: a column name, a string, finite number, bigint, boolean or Date to compare it with, and at least one scope in and()',
  },
} as const;

/**
 * The row scope codes, `row_scope.*`: a scope that cannot be built or is not
 * one {@link rowScope} built.
 *
 * @public
 */
export const RowScopeErrors: ErrorRegistry<'row_scope', typeof ROW_SCOPE_ERRORS> = defineErrors(
  'row_scope',
  ROW_SCOPE_ERRORS,
);

type Problem = (typeof ROW_SCOPE_ERRORS.invalid_scope.context.problem)[number];

function invalid(problem: Problem): never {
  throw new RowScopeErrors.Error('invalid_scope', { problem });
}

/** How deep a scope may nest. */
const MAX_DEPTH = 32;

const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A column's name; every record inherits `Object.prototype`'s, so those are none. */
function isFieldName(field: string): boolean {
  return FIELD.test(field) && !(field in Object.prototype);
}

/** A surrogate that is not half of a pair: text no database stores. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Every scope node this module built, with its depth. */
const depths = new WeakMap<object, number>();

/** `node` frozen and recorded as `depth` deep. */
function built<R>(node: RowScopeNode, depth: number): RowScope<R> {
  if (depth > MAX_DEPTH) return invalid('too_deep');
  depths.set(node, depth);
  return Object.freeze(node);
}

function depthOf(value: unknown): number {
  return isRowScope(value) ? (depths.get(value) as number) : invalid('not_a_scope');
}

/**
 * Whether `value` is a scope {@link rowScope} built: an object of the same
 * shape is not one.
 *
 * @public
 */
export function isRowScope(value: unknown): value is RowScope<unknown> {
  return typeof value === 'object' && value !== null && depths.has(value);
}

function checkedField(field: unknown): string {
  return typeof field === 'string' && isFieldName(field) ? field : invalid('invalid_field');
}

function checkedValue(value: unknown): RowScopeValue {
  switch (typeof value) {
    case 'string':
      return LONE_SURROGATE.test(value) ? invalid('invalid_value') : value;
    case 'number':
      // `-0` and `0` are one value in every database.
      return Number.isFinite(value) ? value + 0 : invalid('invalid_value');
    case 'bigint':
    case 'boolean':
      return value;
    default: {
      const instant = instantOf(value);
      return instant === undefined ? invalid('invalid_value') : Object.freeze({ instant });
    }
  }
}

/** The epoch milliseconds of a valid `Date`; `undefined` for anything else. */
function instantOf(value: unknown): number | undefined {
  if (!(value instanceof Date)) return undefined;
  const instant = value.getTime();
  return Number.isNaN(instant) ? undefined : instant;
}

function comparison<R>(op: RowScopeComparison, field: unknown, value: unknown): RowScope<R> {
  const checked = checkedValue(value);
  if (op !== 'eq' && op !== 'ne' && typeof checked === 'boolean') return invalid('invalid_value');
  return built<R>({ op, field: checkedField(field), value: checked }, 1);
}

function combination<R>(op: 'and' | 'or', items: readonly RowScope<R>[]): RowScope<R> {
  const depth = 1 + Math.max(0, ...items.map(depthOf));
  return built<R>({ op, items: Object.freeze([...items]) }, depth);
}

/**
 * The operators a scope is built with.
 *
 * - `eq`, `ne`, `lt`, `lte`, `gt`, `gte` compare a column with a value;
 *   `null` is never a value, and a null column matches none of them (`ne`
 *   included);
 * - `in` matches any of a list, and no row for an empty one;
 * - `isNull` matches a null column;
 * - `and` needs at least one scope, since `and()` of none would be every row;
 *   `or` of none is no row;
 * - `not` negates, leaving unknown unknown.
 *
 * Each throws `row_scope.invalid_scope` for a malformed argument.
 *
 * @public
 */
export interface RowScopeOperators {
  eq<R, K extends RowScopeField<R>>(field: K, value: Exclude<R[K], null | undefined>): RowScope<R>;
  ne<R, K extends RowScopeField<R>>(field: K, value: Exclude<R[K], null | undefined>): RowScope<R>;
  lt<R, K extends RowScopeOrderedField<R>>(
    field: K,
    value: Exclude<R[K], null | undefined>,
  ): RowScope<R>;
  lte<R, K extends RowScopeOrderedField<R>>(
    field: K,
    value: Exclude<R[K], null | undefined>,
  ): RowScope<R>;
  gt<R, K extends RowScopeOrderedField<R>>(
    field: K,
    value: Exclude<R[K], null | undefined>,
  ): RowScope<R>;
  gte<R, K extends RowScopeOrderedField<R>>(
    field: K,
    value: Exclude<R[K], null | undefined>,
  ): RowScope<R>;
  in<R, K extends RowScopeField<R>>(
    field: K,
    values: readonly Exclude<R[K], null | undefined>[],
  ): RowScope<R>;
  isNull<R>(field: RowScopeField<R>): RowScope<R>;
  and<R>(...items: readonly [RowScope<R>, ...RowScope<R>[]]): RowScope<R>;
  or<R>(...items: readonly RowScope<R>[]): RowScope<R>;
  not<R>(item: RowScope<R>): RowScope<R>;
}

/**
 * Builds {@link RowScope}s.
 *
 * @public
 */
export const rowScope: RowScopeOperators = Object.freeze<RowScopeOperators>({
  eq: (field, value) => comparison('eq', field, value),
  ne: (field, value) => comparison('ne', field, value),
  lt: (field, value) => comparison('lt', field, value),
  lte: (field, value) => comparison('lte', field, value),
  gt: (field, value) => comparison('gt', field, value),
  gte: (field, value) => comparison('gte', field, value),
  in: (field, values) => {
    if (!Array.isArray(values)) return invalid('invalid_list');
    // `Array.from` visits a sparse list's holes, which are not values.
    const checked = Array.from(values as readonly unknown[], checkedValue);
    return built({ op: 'in', field: checkedField(field), values: Object.freeze(checked) }, 1);
  },
  isNull: (field) => built({ op: 'isNull', field: checkedField(field) }, 1),
  and: (...items) => (items.length === 0 ? invalid('empty_and') : combination('and', items)),
  or: (...items) => combination('or', items),
  not: (item) => built({ op: 'not', item }, 1 + depthOf(item)),
});

/** What a condition is for a row: true, false, or `undefined` for unknown. */
type Truth = boolean | undefined;

/** The order of a UTF-16 unit among code points: surrogates sort above the rest. */
function unitRank(unit: number): number {
  if (unit < 0xd800) return unit;
  return unit < 0xe000 ? unit + 0x2000 : unit - 0x800;
}

/** Compare by code point; JavaScript's `<` orders by UTF-16 unit. */
function compareText(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.charCodeAt(index);
    const right = b.charCodeAt(index);
    if (left !== right) return unitRank(left) - unitRank(right);
  }
  return a.length - b.length;
}

/** How `actual` orders against `value`; `undefined` when they are not comparable. */
function compareScalars(actual: unknown, value: RowScopeValue): number | undefined {
  if (typeof value === 'string') {
    return typeof actual === 'string' ? compareText(actual, value) : undefined;
  }
  if (typeof value === 'boolean') {
    return typeof actual === 'boolean' ? Number(actual) - Number(value) : undefined;
  }
  if (typeof value === 'object') {
    const instant = instantOf(actual);
    return instant === undefined ? undefined : instant - value.instant;
  }
  if (typeof actual === 'bigint' || (typeof actual === 'number' && !Number.isNaN(actual))) {
    return actual < value ? -1 : actual > value ? 1 : 0;
  }
  return undefined;
}

function compareTruth(op: RowScopeComparison, actual: unknown, value: RowScopeValue): Truth {
  const order = compareScalars(actual, value);
  if (order === undefined) return undefined;
  switch (op) {
    case 'eq':
      return order === 0;
    case 'ne':
      return order !== 0;
    case 'lt':
      return order < 0;
    case 'lte':
      return order <= 0;
    case 'gt':
      return order > 0;
    case 'gte':
      return order >= 0;
  }
}

/** Any of `truths`: true beats unknown beats false. */
function anyOf(truths: Iterable<Truth>): Truth {
  let result: Truth = false;
  for (const truth of truths) {
    if (truth === true) return true;
    if (truth === undefined) result = undefined;
  }
  return result;
}

function negated(truth: Truth): Truth {
  return truth === undefined ? undefined : !truth;
}

function truthOf(node: RowScopeNode, row: Readonly<Record<string, unknown>>): Truth {
  switch (node.op) {
    case 'in': {
      const actual = row[node.field];
      return anyOf(node.values.map((value) => compareTruth('eq', actual, value)));
    }
    case 'isNull': {
      const actual = row[node.field];
      return actual === undefined ? undefined : actual === null;
    }
    case 'and':
      return negated(anyOf(node.items.map((item) => negated(truthOf(item, row)))));
    case 'or':
      return anyOf(node.items.map((item) => truthOf(item, row)));
    case 'not':
      return negated(truthOf(node.item, row));
    default:
      return compareTruth(node.op, row[node.field], node.value);
  }
}

/**
 * Whether `record` is in `scope`: exactly true, never unknown. A record
 * that is not an object is in no scope.
 *
 * @throws `row_scope.invalid_scope` when `scope` is not one {@link rowScope}
 *   built.
 * @public
 */
export function evaluateRowScope<R>(scope: RowScope<R>, record: R): boolean {
  depthOf(scope);
  if (typeof record !== 'object' || record === null) return false;
  return truthOf(scope, record as Readonly<Record<string, unknown>>) === true;
}

function valueText(value: RowScopeValue): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'object':
      return `d${value.instant}`;
    case 'bigint':
      return `i${value}`;
    case 'number':
      return `n${value}`;
    case 'boolean':
      return String(value);
  }
}

function nodeText(node: RowScopeNode): string {
  switch (node.op) {
    case 'in': {
      const values = [...new Set(node.values.map(valueText))].sort();
      return values.length === 1
        ? `eq(${node.field},${values[0] as string})`
        : `in(${[node.field, ...values].join(',')})`;
    }
    case 'isNull':
      return `isNull(${node.field})`;
    case 'and':
    case 'or': {
      const texts = [...new Set(flattened(node.op, node.items).map(nodeText))].sort();
      return texts.length === 1 ? (texts[0] as string) : `${node.op}(${texts.join(',')})`;
    }
    case 'not':
      return node.item.op === 'not' ? nodeText(node.item.item) : `not(${nodeText(node.item)})`;
    default:
      return `${node.op}(${node.field},${valueText(node.value)})`;
  }
}

/** `items` with nested `op` nodes replaced by their own items. */
function flattened(op: 'and' | 'or', items: readonly RowScopeNode[]): RowScopeNode[] {
  return items.flatMap((item) =>
    (item.op === 'and' || item.op === 'or') && item.op === op ? flattened(op, item.items) : [item],
  );
}

/**
 * The text of `scope`. Two scopes with one text select the same rows; the
 * order and repetition of `and`, `or` and `in` items do not change it. It
 * holds the compared values, so it is a key, never something to log.
 *
 * @throws `row_scope.invalid_scope` when `scope` is not one {@link rowScope}
 *   built.
 * @public
 */
export function canonicalRowScope(scope: RowScope<never>): string {
  depthOf(scope);
  return nodeText(scope);
}
