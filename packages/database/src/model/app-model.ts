/**
 * `defineAppModel(Class, inferred)`: the call the generated model registry
 * makes for each model of an application. `inferred` is the spec the build
 * read from the class's `declare` fields; the class's own `static model`
 * ({@link ModelOptions}) is merged over it and the result goes to
 * `defineModel`, whose rules all apply.
 *
 * The merge, by part:
 *
 * - `table` and `name`, `primaryKey`, `indexes`, `tenant`, `lockVersion`,
 *   `attachments`: the options' value.
 * - A column: the options' column, with its field's nullability (whether or not
 *   a column is inferred from the field's type) and the inferred column's `enum`
 *   (when both are strings) unless it states its own.
 * - A relation: an option with a `kind` is the whole relation; any other
 *   extends the inferred one.
 * - A key property a relation owns (`authorId` beside `author`, the two of a
 *   polymorphic relation) or the options generate (`lockVersion`) is declared
 *   on the class so records have its type; its inferred column is dropped, and
 *   a `belongsTo` whose key field is nullable is nullable. A key column the
 *   options declare stays, and is the relation's column.
 */

import type { RecordBehavior } from '../record/hooks.js';
import type { RelationKey } from '../relation/relation-types.js';
import type { ColumnKey } from '../statement/where.js';
import { defineModel, type ModelClass } from './define-model.js';
import { ModelSpecError } from './model-error.js';
import type {
  AttachmentSpec,
  BelongsToSpec,
  ColumnSpec,
  HasManySpec,
  IndexSpec,
  ModelSpec,
  ModelTarget,
  RelationSpec,
} from './model-spec.js';

/** Options that extend an inferred relation; a whole {@link RelationSpec} replaces it. */
export type RelationOptions =
  | RelationSpec
  | (Partial<Omit<BelongsToSpec, 'kind' | 'target'>> & { readonly kind?: undefined })
  | (Partial<Omit<HasManySpec, 'kind' | 'target'>> & { readonly kind?: undefined });

/**
 * What a model class may state beside its fields, as `static readonly model`
 * (`satisfies ModelOptions<Post>` checks the names against the class).
 */
export interface ModelOptions<T = Readonly<Record<string, unknown>>> extends RecordBehavior<T> {
  /** The table; the class name in snake_case when unset. */
  readonly table?: string;
  /** The model's name; the class name when unset. */
  readonly name?: string;
  /** Columns the fields' types do not say: their portable type, options, encryption. */
  readonly columns?: { readonly [K in ColumnKey<T>]?: ColumnSpec };
  readonly primaryKey?: ColumnKey<T> | readonly ColumnKey<T>[];
  readonly relations?: { readonly [K in RelationKey<T>]?: RelationOptions };
  readonly indexes?: readonly (Omit<IndexSpec, 'columns'> & {
    readonly columns: readonly ColumnKey<T>[];
  })[];
  /** The tenant property: every statement on this model is scoped by it. */
  readonly tenant?: ColumnKey<T>;
  /** Adds a `lockVersion` integer column for optimistic locking. */
  readonly lockVersion?: true;
  readonly attachments?: Readonly<Record<string, AttachmentSpec>>;
}

/** An inferred relation; a self-referential `hasMany` leaves its inverse to the options. */
export interface InferredRelation {
  readonly kind: 'belongsTo' | 'hasMany';
  readonly target: () => ModelTarget;
  readonly nullable?: boolean;
  readonly inverse?: string;
}

/** What the build reads from a class's fields. */
export interface InferredModel {
  readonly table: string;
  readonly columns: Readonly<Record<string, ColumnSpec>>;
  readonly relations: Readonly<Record<string, InferredRelation>>;
  /** Fields that take `null` and whose type no column is inferred from. */
  readonly nullable?: readonly string[];
}

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'table',
  'name',
  'columns',
  'primaryKey',
  'relations',
  'indexes',
  'tenant',
  'lockVersion',
  'attachments',
  'hooks',
  'validate',
]);

type Entries = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Entries {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The own `static model` of `Class`, checked for shape; `{}` when it has none. */
function optionsOf(Class: { readonly name: string }): Entries {
  if (!Object.hasOwn(Class, 'model')) return {};
  const options: unknown = (Class as { readonly model?: unknown }).model;
  if (!isRecord(options)) {
    throw new ModelSpecError('invalid_spec', { model: Class.name, field: 'model' });
  }
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) {
      throw new ModelSpecError('invalid_spec', { model: Class.name, field: `model.${key}` });
    }
  }
  for (const key of ['columns', 'relations']) {
    if (options[key] !== undefined && !isRecord(options[key])) {
      throw new ModelSpecError('invalid_spec', { model: Class.name, field: `model.${key}` });
    }
  }
  return options;
}

function mergeColumn(
  inferred: Pick<ColumnSpec, 'nullable' | 'enum'> | undefined,
  option: ColumnSpec,
): ColumnSpec {
  if (inferred === undefined || !isRecord(option)) return option;
  const isString = (column: ColumnSpec): boolean => column.type?.kind === 'string';
  return {
    ...(inferred.nullable === undefined ? {} : { nullable: inferred.nullable }),
    ...(inferred.enum !== undefined && isString(option) ? { enum: inferred.enum } : {}),
    ...option,
  };
}

function mergeColumns(
  { columns, nullable = [] }: InferredModel,
  options: unknown,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...columns };
  if (!isRecord(options)) return merged;
  for (const [property, option] of Object.entries(options)) {
    if (option !== undefined) {
      const inferred =
        columns[property] ?? (nullable.includes(property) ? { nullable: true } : undefined);
      merged[property] = mergeColumn(inferred, option as ColumnSpec);
    }
  }
  return merged;
}

function mergeRelations(
  inferred: InferredModel['relations'],
  options: unknown,
): Record<string, Entries> {
  const merged: Record<string, Entries> = { ...(inferred as Readonly<Record<string, never>>) };
  if (!isRecord(options)) return merged;
  for (const [property, option] of Object.entries(options)) {
    if (option === undefined) continue;
    merged[property] =
      isRecord(option) && option.kind === undefined
        ? { ...inferred[property], ...option }
        : (option as Entries);
  }
  return merged;
}

/**
 * The spec of a model whose fields gave `inferred` and whose class states
 * `options`.
 */
export function mergeModelSpec(inferred: InferredModel, options: Entries): ModelSpec {
  const columns = mergeColumns(inferred, options.columns);
  const relations = mergeRelations(inferred.relations, options.relations);
  const stated = isRecord(options.columns) ? options.columns : {};
  /** Drop the inferred column of a derived property; whether its field was nullable. */
  const derived = (property: string): boolean => {
    if (stated[property] !== undefined || !Object.hasOwn(columns, property)) return false;
    const nullable = (columns[property] as ColumnSpec).nullable === true;
    delete columns[property];
    return nullable;
  };
  for (const [name, relation] of Object.entries(relations)) {
    if (relation.kind !== 'belongsTo') continue;
    if (relation.polymorphic === true) {
      derived(`${name}Type`);
      derived(`${name}Id`);
      continue;
    }
    const key = typeof relation.foreignKey === 'string' ? relation.foreignKey : `${name}Id`;
    if (stated[key] !== undefined) {
      // A declared key column carries the nullability, so the inferred one
      // moves to it; `defineModel` refuses a relation that states its own.
      const inferredNullable = inferred.relations[name]?.nullable === true;
      const option = isRecord(options.relations) ? options.relations[name] : undefined;
      if (inferredNullable && (!isRecord(option) || option.nullable === undefined)) {
        const { nullable: _moved, ...rest } = relation;
        relations[name] = rest;
        columns[key] = { nullable: true, ...(columns[key] as ColumnSpec) };
      }
    } else if (derived(key) && relation.nullable === undefined) {
      relations[name] = { ...relation, nullable: true };
    }
  }
  if (options.lockVersion === true) derived('lockVersion');
  return {
    table: options.table ?? inferred.table,
    ...(options.name === undefined ? {} : { name: options.name }),
    columns,
    ...(options.primaryKey === undefined ? {} : { primaryKey: options.primaryKey }),
    relations,
    ...(options.indexes === undefined ? {} : { indexes: options.indexes }),
    ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
    ...(options.lockVersion === undefined ? {} : { lockVersion: options.lockVersion }),
    ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
  } as Entries as unknown as ModelSpec;
}

/**
 * Define `Class` as the model its fields (`inferred`) and its `static model`
 * declare. The generated registry calls it; an application states
 * `static model` or calls `defineModel`.
 */
export function defineAppModel<T extends abstract new (...args: never[]) => object>(
  Class: T,
  inferred: InferredModel,
): ModelClass<T> {
  if (typeof Class !== 'function') throw new ModelSpecError('invalid_spec', { field: 'class' });
  const options = optionsOf(Class);
  const behavior: Record<string, unknown> = {};
  if (options.hooks !== undefined) behavior.hooks = options.hooks;
  if (options.validate !== undefined) behavior.validate = options.validate;
  return defineModel(
    Class,
    mergeModelSpec(inferred, options),
    Object.keys(behavior).length === 0 ? undefined : (behavior as RecordBehavior<InstanceType<T>>),
  );
}
