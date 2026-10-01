/** The rows of a TypeORM-backed query (`jsails/database`). */

import { tenantScopeColumn, type ModelQuery } from 'jsails/database';
import { assertPublicationShape, PublicationShapeError, type PublicationModel } from 'jsails/live';

import type { RowSource, ViewRefusal } from './publication-view.js';

/**
 * Whether the query reads a `tenantScoped` model, as its main table or a join.
 *
 * Changes are routed by collection alone and the fan-out key carries no
 * tenant, so one tenant's write would reach another tenant's subscriber of the
 * same publication. Until delivery is tenant-aware such a publication is
 * refused outright rather than filtered after the fact.
 */
function readsTenantScopedModel(query: ModelQuery<object>): boolean {
  if (tenantScopeColumn(query.entity) !== undefined) return true;
  return query.builder.expressionMap.aliases.some(
    (alias) =>
      alias.hasMetadata &&
      typeof alias.metadata.target === 'function' &&
      tenantScopeColumn(alias.metadata.target) !== undefined,
  );
}

function hasSupportedShape(query: ModelQuery<object>): boolean {
  try {
    assertPublicationShape(query);
    return true;
  } catch (error) {
    if (error instanceof PublicationShapeError) return false;
    throw error;
  }
}

/** The rows of `query`, which must read `model`. */
export function openEntityView(
  query: ModelQuery<object>,
  model: PublicationModel,
): RowSource | ViewRefusal {
  if (query.entity !== model) return 'publication_model_mismatch';
  if (!hasSupportedShape(query)) return 'unsupported_publication_shape';
  if (readsTenantScopedModel(query)) return 'unsupported_tenant_scope';
  const { metadata } = query.entity.getRepository();
  const primaryKey = metadata.primaryColumns.map((column) => column.propertyName);
  // Every read clones this builder, so a probe never inherits a load's cap.
  const base = query.builder.clone();
  return {
    table: metadata.tableName,
    primaryKey,
    columns: new Set(
      metadata.columns
        .filter((column) => column.relationMetadata === undefined)
        .map((column) => column.propertyName),
    ),
    load(limit) {
      // The shape guard has run, so the cap cannot trip it; the query itself
      // runs, with the relations it includes.
      query.builder.take(limit);
      return query.getMany();
    },
    probe(keys) {
      const ids = keys.map((key): unknown =>
        primaryKey.length === 1
          ? key[0]
          : Object.fromEntries(primaryKey.map((property, index) => [property, key[index]])),
      );
      return base.clone().andWhereInIds(ids).getMany();
    },
  };
}
