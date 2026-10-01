/**
 * The encrypted columns of a set of models, each with its location
 * (`<table>.<column>`, the key of its ledger records) and the additional
 * authenticated data its values are sealed under.
 */

import { modelDefinition } from '../model/define-model.js';
import type { ModelTarget, NormalizedSpec, ResolvedColumn } from '../model/model-spec.js';

/** One encrypted column of a model. */
export interface EncryptedColumn {
  readonly model: ModelTarget;
  readonly spec: NormalizedSpec;
  readonly column: ResolvedColumn;
  /** `<table>.<column>`. */
  readonly location: string;
  /** The AAD its values are sealed under: the pinned `aad`, or the location. */
  readonly aad: string;
}

/** Every encrypted column of `models`, in model and table order. */
export function encryptedColumns(models: readonly ModelTarget[]): EncryptedColumn[] {
  const result: EncryptedColumn[] = [];
  for (const model of models) {
    const spec = modelDefinition(model)?.spec;
    if (spec === undefined) continue;
    for (const column of spec.columns) {
      if (column.encrypted === undefined) continue;
      const location = `${spec.table}.${column.column}`;
      result.push(
        Object.freeze({
          model,
          spec,
          column,
          location,
          aad: column.encrypted.aad ?? location,
        }),
      );
    }
  }
  return result;
}
