/**
 * What a query reads, as plain facts: for code that keeps a query and runs
 * narrower forms of it (the live layer probes a publication's rows by key),
 * and must know that the query's rows follow from their own columns alone.
 */

import type { Predicate } from '../engine/statement.js';
import type { ModelTarget } from '../model/model-spec.js';

/**
 * The shape of a query.
 *
 * @public
 */
export interface QueryShape {
  /** The model the query reads. */
  readonly model: ModelTarget;
  /** It takes at most a number of rows (`limit`). */
  readonly limited: boolean;
  /** It skips rows (`offset`). */
  readonly skipping: boolean;
  /** It locks the rows it reads (`lock`). */
  readonly locking: boolean;
  /** It reads some columns only (`select`), or is a granted read of a data handle. */
  readonly plainRows: boolean;
  /** It loads relations with its rows (`includes`). */
  readonly loadsRelations: boolean;
  /** Its conditions read another table (`whereHas`, `has`). */
  readonly filtersRelations: boolean;
}

/** Whether `predicate` holds a subquery at any depth. */
export function readsSubquery(predicate: Predicate): boolean {
  switch (predicate.op) {
    case 'exists':
    case 'in-select':
      return true;
    case 'and':
    case 'or':
      return predicate.items.some(readsSubquery);
    case 'not':
      return readsSubquery(predicate.item);
    default:
      return false;
  }
}
