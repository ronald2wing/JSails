/** The rows of an app model's query (`@jsails/database`). */

import { Q, type ModelQuery, type WhereInput } from '@jsails/database';
import { modelDefinition, type NormalizedSpec } from '@jsails/database/model';
import type { JsonScalar, PublicationModel } from 'jsails/live';

import type { RowSource, ViewRefusal } from './publication-view.js';

/** The value of primary-key `property` a change's key scalar stands for. */
function keyValue(spec: NormalizedSpec, property: string, scalar: JsonScalar): unknown {
  const column = spec.columns.find((candidate) => candidate.property === property);
  if (typeof scalar !== 'string') return scalar;
  switch (column?.type.kind) {
    case 'bigint':
      return BigInt(scalar);
    case 'timestamp':
      return new Date(scalar);
    case 'binary':
      return new Uint8Array(Buffer.from(scalar, 'base64'));
    default:
      return scalar;
  }
}

/** The condition that a row's primary key is one of `keys`. */
function amongKeys(
  spec: NormalizedSpec,
  keys: readonly (readonly JsonScalar[])[],
): WhereInput<object> {
  const { primaryKey } = spec;
  const rows = keys.map((key) =>
    Object.fromEntries(
      primaryKey.map((property, index) => [property, keyValue(spec, property, key[index] ?? null)]),
    ),
  );
  const [single] = primaryKey;
  const condition: unknown =
    primaryKey.length === 1 && single !== undefined
      ? { [single]: rows.map((row) => row[single]) }
      : Q.or(...rows);
  return condition as WhereInput<object>;
}

/** The rows of `query`, which must read `model` and nothing else. */
export function openModelView(
  query: ModelQuery<object>,
  model: PublicationModel,
): RowSource | ViewRefusal {
  const { shape } = query;
  const spec = modelDefinition(shape.model)?.spec;
  if (spec === undefined || shape.model !== model) return 'publication_model_mismatch';
  if (
    shape.limited ||
    shape.skipping ||
    shape.locking ||
    shape.plainRows ||
    shape.loadsRelations ||
    shape.filtersRelations
  ) {
    return 'unsupported_publication_shape';
  }
  // Changes are routed by collection alone and the fan-out key carries no
  // tenant, so one tenant's write would reach another's subscriber.
  if (spec.tenant !== undefined) return 'unsupported_tenant_scope';
  return {
    table: spec.table,
    primaryKey: spec.primaryKey,
    columns: new Set(spec.columns.map((column) => column.property)),
    load: (limit) => query.limit(limit).getMany(),
    probe: (keys) => query.where(amongKeys(spec, keys)).getMany(),
  };
}
