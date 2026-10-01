/**
 * How the live service reads a publication, whichever data stack its query
 * belongs to: an app model's `ModelQuery` (`@jsails/database`) or the
 * TypeORM-backed one of `jsails/database`, which the plugins not ported yet
 * publish. {@link openPublicationView} picks the adapter and refuses a query
 * the live layer cannot follow.
 *
 * Membership is decided from the row itself, so a query whose rows or
 * contents depend on anything else (a limit, another table, a relation) is
 * refused: no change of this collection would say that they moved.
 */

import { ModelQuery } from '@jsails/database';
import { ModelQuery as EntityQuery } from 'jsails/database';
import {
  keyScalars,
  PublicationDefinitionError,
  type ErasedPublication,
  type JsonScalar,
  type LiveRow,
} from 'jsails/live';
import { serializePrimaryKey } from 'jsails/plugin-sdk';

import { openEntityView } from './entity-view.js';
import { openModelView } from './model-view.js';

/** The rows of one query, as either data stack reads them. */
export interface RowSource {
  /** The table, which is the collection of its changes. */
  readonly table: string;
  /** The primary key's properties, in column order. */
  readonly primaryKey: readonly string[];
  /** The properties that are columns of the table. */
  readonly columns: ReadonlySet<string>;
  /** The query's rows, at most `limit` of them. */
  load(limit: number): Promise<readonly object[]>;
  /** The query's rows among `keys`. */
  probe(keys: readonly (readonly JsonScalar[])[]): Promise<readonly object[]>;
}

/** Why a publication's query is refused, as a subscriber is told. */
export type ViewRefusal =
  | 'unsupported_publication_query'
  | 'unsupported_publication_shape'
  | 'unsupported_tenant_scope'
  | 'publication_model_mismatch'
  | 'invalid_publication_fields';

/** A publication's rows and what a subscriber receives of them. */
export interface PublicationView extends RowSource {
  /** The client-visible collection. */
  readonly collection: string;
  /** A row's id on the wire: its serialized primary key. */
  idOf(row: object): string;
  /** What a subscriber receives of a row. */
  project(row: object): LiveRow;
}

/** The wire id of a primary key. */
export function wireId(key: readonly JsonScalar[]): string {
  return serializePrimaryKey(key);
}

function rowId(source: RowSource, row: object): string {
  const values = source.primaryKey.map((property) => (row as Record<string, unknown>)[property]);
  return serializePrimaryKey(keyScalars(values) ?? values);
}

/**
 * A column value as the wire carries it. JSON has no form for a `bigint`
 * (`JSON.stringify` throws) and none worth having for bytes (an object of
 * numbered properties), so they take the forms a key takes: the decimal
 * string and base64. A `Date` becomes its ISO string in JSON itself.
 */
function wireValue(value: unknown): unknown {
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  }
  return value;
}

/**
 * What a subscriber receives for each row: the publication's own `project`,
 * or a copy of exactly its `fields`, each value in its wire form. A
 * definition with neither, which only a hand-built object bypassing
 * `definePublication` can be, is refused rather than falling back to every
 * column.
 *
 * The client keys snapshot rows by the row's `id` and change messages by the
 * serialized primary key, so the two must agree or a change would land beside
 * the row it updates. `fields` therefore requires a primary key of the single
 * `id` column, and every row `project` returns is checked against its primary
 * key; a mismatch throws instead of reaching the wire.
 */
function projectionOf(
  source: RowSource,
  definition: ErasedPublication,
): ((row: object) => LiveRow) | undefined {
  const { fields, project } = definition;
  if (project !== undefined) {
    return (row) => {
      const projected = project(row);
      const id = projected['id'];
      if ((typeof id !== 'string' && typeof id !== 'number') || String(id) !== rowId(source, row)) {
        throw new PublicationDefinitionError(
          'invalid_projection',
          'a projected row id must equal its primary key',
        );
      }
      return projected;
    };
  }
  if (fields === undefined || source.primaryKey.length !== 1 || source.primaryKey[0] !== 'id') {
    return undefined;
  }
  if (!fields.every((field) => source.columns.has(field))) return undefined;
  return (row) => {
    const record = row as Readonly<Record<string, unknown>>;
    return Object.freeze(
      Object.fromEntries(fields.map((field) => [field, wireValue(record[field])])),
    );
  };
}

/** The view of `definition`'s `query`, or why the live layer refuses it. */
export function openPublicationView(
  definition: ErasedPublication,
  query: unknown,
): PublicationView | ViewRefusal {
  const source =
    query instanceof ModelQuery
      ? openModelView(query as ModelQuery<object>, definition.model)
      : query instanceof EntityQuery
        ? openEntityView(query as EntityQuery<object>, definition.model)
        : 'unsupported_publication_query';
  if (typeof source === 'string') return source;
  const project = projectionOf(source, definition);
  if (project === undefined) return 'invalid_publication_fields';
  return Object.freeze({
    ...source,
    collection: definition.collection,
    idOf: (row: object) => rowId(source, row),
    project,
  });
}
