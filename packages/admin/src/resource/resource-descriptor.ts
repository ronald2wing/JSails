/**
 * Admin resource descriptors: the `Resource`/`ResourceDefinition` types and
 * `defineResource`.
 *
 * `defineResource(spec)` validates a resource specification — a slug, a label,
 * the list-table columns, the form fields, the optional header/row/bulk
 * actions, and the trusted `list`/`get`/`save` callbacks — and returns a deeply
 * frozen {@link Resource} descriptor. The descriptor is inert: it carries the
 * callbacks by identity plus a strict Zod object schema derived from the
 * fields, and is only consumed by {@link adminPlugin}, which mounts the actual
 * HTTP surface.
 *
 * Column validation lives in `columns.ts`, field validation in
 * `field-validation.ts`, and the schema derivation in `field-schemas.ts`. The
 * module performs no I/O.
 */

import type { UserPrincipal } from 'jsails/security';
import type { Disk } from 'jsails/filesystem';
import { isRecord } from 'jsails/plugin-sdk';
import type { z } from 'zod';

import type { AdminAction } from '../actions.js';
import {
  ACTION_SHAPE,
  hasShape,
  RELATION_MANAGER_SHAPE,
  RESOURCE_SHAPE,
} from '../descriptor-shape.js';
import { AdminDefinitionError } from '../errors.js';
import type { RelationManager } from '../relation-manager.js';
import { assertAdminSlug } from '../slug.js';
import {
  freezeColumns,
  freezeInfolist,
  validateColumns,
  validateInfolist,
  type ResourceColumn,
  type ResourceInfolist,
} from './columns.js';
import { buildSchema } from './field-schemas.js';
import { freezeFields, type ResourceField } from './field-types.js';
import { validateResourceFields } from './field-validation.js';

/**
 * Actions a resource's `authorize` callback may gate. `action` gates running a
 * header, row, or bulk action (named by `actionName`); it is checked on the
 * confirm page and again on the run, on top of `list` (and, for row and bulk
 * actions, each record's `update`). `delete` gates removing a record through a
 * relation manager that names this resource as its `related` one.
 */
export type AdminResourceAction = 'list' | 'view' | 'create' | 'update' | 'delete' | 'action';

/** Authorization context passed to a resource's `authorize` callback. */
export interface AdminResourceAuthorizeContext {
  readonly actor: UserPrincipal;
  readonly action: AdminResourceAction;
  /** Present for detail actions (`view`, `update`, `delete`, a row `action`); absent otherwise. */
  readonly recordId?: string;
  /** The action name; present only when `action` is `'action'`. */
  readonly actionName?: string;
}

/**
 * Per-resource authorization, default-deny: a resource without it is reachable
 * by no one (the panel gate admits an actor to the panel, not to every
 * resource in it), and with it a request is allowed only when the callback
 * resolves to exactly `true` — a truthy non-boolean, a throw, or a rejection
 * all deny.
 */
export type AdminResourceAuthorize = (
  context: AdminResourceAuthorizeContext,
) => boolean | Promise<boolean>;

/** Context handed to a resource's `list` callback. */
export interface ResourceListContext {
  readonly actor: UserPrincipal;
  readonly page: number;
  readonly pageSize: number;
  /** Sort column name (a allowlisted `sortable` column), when requested. */
  readonly sort?: string;
  /** Sort direction; only meaningful alongside `sort`. */
  readonly direction?: 'asc' | 'desc';
  /** Clamped search term; only present when a column is `searchable`. */
  readonly search?: string;
  /** Allowlisted `f_<name>` select-filter values, keyed by column name. */
  readonly filters?: Readonly<Record<string, string>>;
}

/** Result of a resource's `list` callback. */
export interface ResourceListResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly total: number;
}

/** Context handed to a resource's `get` callback. */
export interface ResourceGetContext {
  readonly actor: UserPrincipal;
  readonly id: string;
}

/** Context handed to a resource's `save` callback. */
export interface ResourceSaveContext {
  readonly actor: UserPrincipal;
  /** `null` for a create, the record id for an update. */
  readonly id: string | null;
  /** Schema-validated, type-coerced field values. */
  readonly values: Record<string, unknown>;
}

/** Context handed to a resource's `resolveFileDisk` callback. */
export interface ResourceFileDiskContext {
  /** The signed-in user the panel authorized. */
  readonly actor: UserPrincipal;
  /** The file field name being uploaded. */
  readonly fieldName: string;
}

/** Resolve the {@link Disk} that stores a file field's upload, or `null` to skip. */
export type ResourceFileDiskResolver = (
  context: ResourceFileDiskContext,
) => Disk | null | Promise<Disk | null>;

/** Header, row, and bulk actions declared on a resource. */
export interface ResourceActions {
  /** Collection-level actions (run against an empty record set). */
  readonly header?: readonly AdminAction[];
  /** Per-row actions (run against a single record). */
  readonly row?: readonly AdminAction[];
  /** Bulk actions (run against the selected records). */
  readonly bulk?: readonly AdminAction[];
}

/** Specification passed to {@link defineResource}. */
export interface ResourceDefinition {
  /** URL identifier under the panel path; an identifier with no slashes. */
  readonly slug: string;
  /** Human label used in the dashboard and page headings. */
  readonly label: string;
  /** List-table columns. */
  readonly columns: readonly ResourceColumn[];
  /** Form fields. */
  readonly fields: readonly ResourceField[];
  /** Optional per-resource default-deny authorization. */
  readonly authorize?: AdminResourceAuthorize;
  /** Optional header/row/bulk actions. */
  readonly actions?: ResourceActions;
  /** Optional read-only detail section shown on the edit page. */
  readonly infolist?: ResourceInfolist;
  /** Optional resolver for the disk that stores `file` field uploads. */
  readonly resolveFileDisk?: ResourceFileDiskResolver;
  /** Required: produce one page of rows plus the total count. */
  readonly list: (context: ResourceListContext) => Promise<ResourceListResult>;
  /** Optional: fetch one record for the edit form. */
  readonly get?: (context: ResourceGetContext) => Promise<Record<string, unknown> | null>;
  /** Optional: persist a create (`id: null`) or update. Absent means read-only. */
  readonly save?: (context: ResourceSaveContext) => Promise<void>;
  /** Optional: relation managers for inline related CRUD. */
  readonly relationManagers?: readonly RelationManager[];
}

/** A frozen, validated resource descriptor consumed by {@link adminPlugin}. */
export interface Resource {
  readonly slug: string;
  readonly label: string;
  readonly columns: readonly ResourceColumn[];
  readonly fields: readonly ResourceField[];
  readonly authorize?: AdminResourceAuthorize;
  readonly actions?: ResourceActions;
  readonly infolist?: ResourceInfolist;
  readonly resolveFileDisk?: ResourceFileDiskResolver;
  readonly list: (context: ResourceListContext) => Promise<ResourceListResult>;
  readonly get?: (context: ResourceGetContext) => Promise<Record<string, unknown> | null>;
  readonly save?: (context: ResourceSaveContext) => Promise<void>;
  /** Optional: relation managers for inline related CRUD. */
  readonly relationManagers?: readonly RelationManager[];
  /** Strict Zod object schema derived from `fields` (coerced, required, unknown-rejecting). */
  readonly schema: z.ZodType<Record<string, unknown>>;
}

/** Raise the resource's value-free definition error. */
function invalid(message: string): AdminDefinitionError {
  return new AdminDefinitionError('invalid_resource', message);
}

/**
 * Slugs that would collide with a surface mounted by an admin plugin rather
 * than a resource. `plugins` is reserved for the marketplace's plugin manager
 * page, so a resource (whose CRUD routes share the panel path namespace) must
 * never claim it.
 */
const RESERVED_SLUGS = new Set(['plugins']);

/**
 * Validate a resource spec and return a deeply frozen descriptor. The derived
 * Zod schema is built from the validated fields; the descriptor object and every
 * author-supplied collection are frozen.
 */
export function defineResource(spec: ResourceDefinition): Resource {
  validateSpec(spec);
  const schema = buildSchema(spec.fields);
  const resource: Resource = {
    slug: spec.slug,
    label: spec.label,
    columns: freezeColumns(spec.columns),
    fields: freezeFields(spec.fields),
    ...(spec.authorize === undefined ? {} : { authorize: spec.authorize }),
    ...(spec.actions === undefined ? {} : { actions: freezeActions(spec.actions) }),
    ...(spec.infolist === undefined ? {} : { infolist: freezeInfolist(spec.infolist) }),
    ...(spec.resolveFileDisk === undefined ? {} : { resolveFileDisk: spec.resolveFileDisk }),
    ...(spec.relationManagers === undefined
      ? {}
      : { relationManagers: freezeRelationManagers(spec.relationManagers) }),
    list: spec.list,
    ...(spec.get === undefined ? {} : { get: spec.get }),
    ...(spec.save === undefined ? {} : { save: spec.save }),
    schema,
  };
  return Object.freeze(resource);
}

/** Validate the spec structure, throwing value-free definition errors. */
function validateSpec(spec: ResourceDefinition): void {
  if (!isRecord(spec)) {
    throw invalid('defineResource requires a spec object');
  }
  validateSlug(spec.slug);
  if (typeof spec.label !== 'string' || spec.label.trim() === '') {
    throw invalid('resource label must be a non-empty string');
  }
  if (typeof spec.list !== 'function') {
    throw invalid('resource must define a list function');
  }
  if (spec.get !== undefined && typeof spec.get !== 'function') {
    throw invalid('resource get must be a function when present');
  }
  if (spec.save !== undefined && typeof spec.save !== 'function') {
    throw invalid('resource save must be a function when present');
  }
  if (spec.authorize !== undefined && typeof spec.authorize !== 'function') {
    throw invalid('resource authorize must be a function when present');
  }
  if (spec.resolveFileDisk !== undefined && typeof spec.resolveFileDisk !== 'function') {
    throw invalid('resource resolveFileDisk must be a function when present');
  }
  validateColumns(spec.columns);
  validateResourceFields(spec.fields);
  if (spec.infolist !== undefined) {
    validateInfolist(spec.infolist);
  }
  if (spec.actions !== undefined) {
    validateActions(spec.actions);
  }
  if (spec.relationManagers !== undefined) {
    validateRelationManagers(spec.relationManagers);
  }
}

/** Validate the slug as a bare identifier with no slashes or reserved values. */
function validateSlug(value: unknown): void {
  const slug = assertAdminSlug(value, { code: 'invalid_resource', label: 'resource slug' });
  if (RESERVED_SLUGS.has(slug)) {
    throw new AdminDefinitionError('reserved_slug', 'resource slug is reserved');
  }
}

/** Validate the actions: each kind is a non-empty array of action descriptors. */
function validateActions(actions: ResourceActions): void {
  if (!isRecord(actions)) {
    throw invalid('resource actions must be an object');
  }
  const seenNames = new Set<string>();
  for (const kind of ['header', 'row', 'bulk'] as const) {
    const list = actions[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw invalid('resource actions entries must be arrays');
    }
    for (const action of list as readonly unknown[]) {
      if (!hasShape(action, ACTION_SHAPE)) {
        throw invalid('resource actions must be action descriptors');
      }
      const name = (action as AdminAction).name;
      if (seenNames.has(name)) {
        throw new AdminDefinitionError('duplicate_name', 'resource action names must be unique');
      }
      seenNames.add(name);
    }
  }
}

/** Deep-freeze a defensive copy of the actions (each descriptor stays frozen). */
function freezeActions(actions: ResourceActions): ResourceActions {
  return Object.freeze({
    ...(actions.header === undefined ? {} : { header: Object.freeze([...actions.header]) }),
    ...(actions.row === undefined ? {} : { row: Object.freeze([...actions.row]) }),
    ...(actions.bulk === undefined ? {} : { bulk: Object.freeze([...actions.bulk]) }),
  });
}

/** Freeze a defensive copy of the relation managers array. */
function freezeRelationManagers(managers: readonly RelationManager[]): readonly RelationManager[] {
  return Object.freeze([...managers]);
}

/** Validate the relation managers, requiring unique names and Resource-shaped `related`. */
function validateRelationManagers(managers: readonly RelationManager[]): void {
  if (!Array.isArray(managers)) {
    throw invalid('resource relationManagers must be an array');
  }
  const seen = new Set<string>();
  for (const manager of managers as readonly unknown[]) {
    if (!hasShape(manager, RELATION_MANAGER_SHAPE)) {
      throw invalid('relation manager must be a RelationManager descriptor');
    }
    const { name, related } = manager as RelationManager;
    if (seen.has(name)) {
      throw new AdminDefinitionError('duplicate_name', 'relation manager names must be unique');
    }
    seen.add(name);
    if (!hasShape(related, RESOURCE_SHAPE)) {
      throw invalid('relation manager related must be a Resource descriptor');
    }
  }
}
