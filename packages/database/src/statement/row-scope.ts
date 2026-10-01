/**
 * The row scope compiler: a policy's `RowScope` (`jsails/security`) lowered
 * to the predicate of a query on one model, through the same compiler, codecs
 * and refusals as a `Where`.
 *
 * The scope is also decided in memory, which is what authorizes a row, so a
 * scope that the two could read differently is refused here instead of
 * compiled: a value that is not the form its column reads back (an upper-case
 * UUID, `1.5` for a decimal of scale 2) and an order on a decimal, whose values are
 * strings in memory. What is left means the same in both: the engine's
 * columns are binary-collated, and both readings use three-valued logic.
 *
 * The tenant policy is not part of the scope: the guarded compile adds it to
 * the statement the predicate ends up in.
 */

import { isRowScope, type RowScope, type RowScopeNode, type RowScopeValue } from 'jsails/security';

import type { Predicate } from '../engine/statement.js';
import { reportedName } from '../codec/codec-errors.js';
import type { ModelCodecs } from '../codec/model-codecs.js';
import { StatementErrors } from './statement-errors.js';
import { compileWhere, Q, type WhereInput } from './where.js';

type Condition = WhereInput<Record<string, unknown>>;

/** The value a model's column holds: a stored instant is a `Date` there. */
function columnValue(value: RowScopeValue): unknown {
  return typeof value === 'object' ? new Date(value.instant) : value;
}

/** Whether `stored`, read back from a column, is the value that was compared. */
function sameColumnValue(value: unknown, stored: unknown): boolean {
  return value instanceof Date && stored instanceof Date
    ? value.getTime() === stored.getTime()
    : value === stored;
}

/** Lowers one scope for one model. */
class ScopeCompiler {
  constructor(private readonly codecs: ModelCodecs) {}

  refuse(field: string, problem: 'non_canonical_value' | 'unordered_column'): never {
    throw new StatementErrors.Error('invalid_scope', {
      model: this.codecs.spec.name,
      field: reportedName(field),
      problem,
    });
  }

  /** `values` as `field` holds them; an unknown or unqueryable column is `compileWhere`'s refusal. */
  values(field: string, values: readonly RowScopeValue[]): readonly unknown[] {
    const column = this.codecs.property(field);
    const held = values.map(columnValue);
    if (column === undefined || column.codec.queryable === 'none') return held;
    for (const value of held) {
      if (!sameColumnValue(value, column.codec.decode(column.codec.encode(value)))) {
        this.refuse(field, 'non_canonical_value');
      }
    }
    return held;
  }

  condition(node: RowScopeNode): Condition {
    switch (node.op) {
      case 'and':
        return Q.and(...node.items.map((item) => this.condition(item)));
      case 'or':
        return Q.or(...node.items.map((item) => this.condition(item)));
      case 'not':
        return Q.not(this.condition(node.item));
      case 'isNull':
        return { [node.field]: { isNull: true } };
      case 'in':
        return { [node.field]: { in: this.values(node.field, node.values) } };
      default: {
        const ordered = node.op !== 'eq' && node.op !== 'ne';
        if (ordered && this.codecs.property(node.field)?.resolved.type.kind === 'decimal') {
          this.refuse(node.field, 'unordered_column');
        }
        return { [node.field]: { [node.op]: this.values(node.field, [node.value])[0] } };
      }
    }
  }
}

/**
 * The predicate of `scope` on `codecs`' model, its columns qualified by
 * `qualifier` when given.
 *
 * @throws `statement.invalid_scope` for a value `rowScope` did not build and
 *   for a comparison the database could answer differently from memory, and
 *   whatever `compileWhere` throws for the columns and values.
 *
 * @public
 */
export function compileRowScope<R>(
  codecs: ModelCodecs,
  scope: RowScope<R>,
  qualifier?: string,
): Predicate {
  if (!isRowScope(scope)) {
    throw new StatementErrors.Error('invalid_scope', {
      model: codecs.spec.name,
      field: 'scope',
      problem: 'not_a_scope',
    });
  }
  return compileWhere<Record<string, unknown>>(
    codecs,
    new ScopeCompiler(codecs).condition(scope),
    qualifier,
  );
}
