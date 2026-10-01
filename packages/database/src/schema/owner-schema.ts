/**
 * A managed plugin's own schema, changed at runtime: the entry points the
 * managed plugin source calls once the site owner approved an install or an
 * update, and the separate, confirmed removal of a plugin's data.
 *
 * Only managed mode may do this, so every changing call takes the kernel's
 * `SchemaAuthority` (`jsails/kernel`) and checks it at runtime before
 * anything else: the kernel mints one only when the mode sealed in code
 * config is managed, so in locked mode none exists and the call throws
 * `schema.locked_mode`. A locked app changes a plugin's schema through
 * `jsails db:push`, declaring the plugin in its schema config.
 *
 * - {@link applyOwnerSchema} runs a push for one `plugin:<name>` owner with
 *   expand and online only, under the same schema lock as `db:push`. It
 *   creates and extends that owner's tables and indexes and never emits a
 *   destructive or contract operation (they wait, `not_permitted` or
 *   `phase`), never adopts a live table nobody owns (`schema.table_exists`),
 *   never touches another owner's table (`schema.owned_by_another`), and runs
 *   no data migrations. It records `digest:`/`expanded:<owner>` and marks the
 *   owner managed, so a locked `db:push` never reports its tables orphaned.
 * - {@link removeOwnerSchema} drops that owner's tables, each only when its
 *   digest from {@link planOwnerRemoval} is approved, and forgets the owner
 *   once no table of it is left.
 *
 * The declaration is model targets (models and `defineTable` tables): a
 * plugin bundle's static schema is turned into `defineTable` specs by the
 * data layer, which checks every type, never handed over as table states,
 * whose type text would reach the DDL as written. The target is the
 * database configuration: the push opens its own migration connection
 * (`DATABASE_MIGRATION_URL` when set), never the application's pool, which
 * may sit behind a transaction pooler.
 */

import type { SchemaAuthority } from 'jsails/kernel';

import type { DatabaseConfig } from '../engine/config.js';
import type { ModelTarget } from '../model/index.js';
import { pushSettings, runPush, type PushReport } from './push-schema.js';
import { SchemaErrors } from './schema-errors.js';
import type { SchemaPlan } from './schema-plan.js';
import {
  checkOwner,
  checkSource,
  openSchemaEngine,
  planOnConnection,
  type SchemaSource,
} from './schema-source.js';

/**
 * Where a managed plugin's schema lives: the application's database configuration.
 * @public
 */
export interface OwnerSchemaTarget {
  readonly config: DatabaseConfig;
}

/**
 * Lock options of the changing calls.
 * @public
 */
export interface OwnerSchemaLockOptions {
  /** How long to wait for another push's lock, in seconds. Default 60. */
  readonly waitLockSeconds?: number;
  /** How long a DDL statement may wait for a table lock, in milliseconds. Default 5000. */
  readonly lockTimeoutMs?: number;
  /** How many times a step that hit the lock timeout is retried. Default 3. */
  readonly lockRetries?: number;
}

/**
 * What {@link applyOwnerSchema} applies.
 * @public
 */
export interface OwnerSchemaInput extends OwnerSchemaLockOptions {
  /** `plugin:<name>`. */
  readonly owner: string;
  readonly models: readonly ModelTarget[];
  /** The blocking operations the site owner approved, by digest from {@link planOwnerSchema}. */
  readonly approve?: readonly string[];
}

/**
 * What {@link removeOwnerSchema} removes.
 * @public
 */
export interface OwnerRemovalInput extends OwnerSchemaLockOptions {
  /** `plugin:<name>`. */
  readonly owner: string;
  /** The drops the site owner confirmed, by digest from {@link planOwnerRemoval}. */
  readonly approve: readonly string[];
}

/**
 * Throw `schema.locked_mode` unless `authority` is one the kernel minted. The
 * kernel is loaded here, on the managed path alone, so the schema commands
 * never load it.
 */
async function assertAuthority(authority: unknown): Promise<void> {
  const { isSchemaAuthority } = await import('jsails/kernel');
  if (!isSchemaAuthority(authority)) throw new SchemaErrors.Error('locked_mode');
}

const PLUGIN_OWNER = /^plugin:[A-Za-z0-9_@]/;

function pluginOwner(owner: unknown): string {
  const checked = checkOwner(owner);
  if (owner === undefined || !PLUGIN_OWNER.test(checked)) {
    throw new SchemaErrors.Error('invalid_options', { field: 'owner' });
  }
  return checked;
}

function targetConfig(target: OwnerSchemaTarget): DatabaseConfig {
  if (target === null || typeof target !== 'object') {
    throw new SchemaErrors.Error('invalid_source', { field: 'target' });
  }
  return target.config;
}

function approvals(approve: unknown): readonly string[] {
  if (approve === undefined) return [];
  if (!Array.isArray(approve))
    throw new SchemaErrors.Error('invalid_options', { field: 'approve' });
  return approve as readonly string[];
}

async function plan(
  source: SchemaSource,
  owner: string,
  refuseAdoption: boolean,
): Promise<SchemaPlan> {
  const { config, owners } = checkSource(source, owner);
  const engine = await openSchemaEngine(config);
  try {
    const conn = await engine.lease();
    try {
      return await planOnConnection(conn, engine.dialect, owners, false, refuseAdoption);
    } finally {
      await conn.release();
    }
  } finally {
    await engine.close();
  }
}

/**
 * The plan {@link applyOwnerSchema} would apply for `owner`, changing
 * nothing: what the site owner reviews, with the digests of the blocking
 * operations to approve. Its destructive and contract operations are listed
 * but never applied on this path.
 * @public
 */
export async function planOwnerSchema(
  target: OwnerSchemaTarget,
  input: { readonly owner: string; readonly models: readonly ModelTarget[] },
): Promise<SchemaPlan> {
  if (input === null || typeof input !== 'object') {
    throw new SchemaErrors.Error('invalid_options', { field: 'input' });
  }
  const owner = pluginOwner(input.owner);
  return await plan({ config: targetConfig(target), models: input.models }, owner, true);
}

/**
 * Create and extend a managed plugin's own tables, expand and online only.
 * Throws `schema.locked_mode` without the kernel's authority, before
 * anything else. See the module header.
 * @public
 */
export async function applyOwnerSchema(
  target: OwnerSchemaTarget,
  input: OwnerSchemaInput,
  authority: SchemaAuthority,
): Promise<PushReport> {
  await assertAuthority(authority);
  if (input === null || typeof input !== 'object') {
    throw new SchemaErrors.Error('invalid_options', { field: 'input' });
  }
  const owner = pluginOwner(input.owner);
  const settings = pushSettings({
    owner,
    approve: approvals(input.approve),
    ...(input.waitLockSeconds === undefined ? {} : { waitLockSeconds: input.waitLockSeconds }),
    ...(input.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: input.lockTimeoutMs }),
    ...(input.lockRetries === undefined ? {} : { lockRetries: input.lockRetries }),
  });
  return await runPush(
    { config: targetConfig(target), models: input.models },
    Object.freeze({ ...settings, managed: Object.freeze({ mode: 'apply' as const }) }),
  );
}

/**
 * The plan {@link removeOwnerSchema} would apply: a destructive drop of each
 * table `owner` owns, with the digest the site owner confirms.
 * @public
 */
export async function planOwnerRemoval(
  target: OwnerSchemaTarget,
  owner: string,
): Promise<SchemaPlan> {
  return await plan({ config: targetConfig(target), models: [] }, pluginOwner(owner), false);
}

/**
 * Drop a managed plugin's tables, each only when its digest is approved, and
 * forget the owner once none is left. Throws `schema.locked_mode` without
 * the kernel's authority, before anything else.
 * @public
 */
export async function removeOwnerSchema(
  target: OwnerSchemaTarget,
  input: OwnerRemovalInput,
  authority: SchemaAuthority,
): Promise<PushReport> {
  await assertAuthority(authority);
  if (input === null || typeof input !== 'object') {
    throw new SchemaErrors.Error('invalid_options', { field: 'input' });
  }
  const owner = pluginOwner(input.owner);
  const settings = pushSettings({
    owner,
    approve: approvals(input.approve),
    ...(input.waitLockSeconds === undefined ? {} : { waitLockSeconds: input.waitLockSeconds }),
    ...(input.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: input.lockTimeoutMs }),
    ...(input.lockRetries === undefined ? {} : { lockRetries: input.lockRetries }),
  });
  return await runPush(
    { config: targetConfig(target), models: [] },
    Object.freeze({ ...settings, managed: Object.freeze({ mode: 'remove' as const }) }),
  );
}
