/**
 * Database-backed {@link FeatureStore} on the app's data layer.
 *
 * {@link createDatabaseFlagStore} reads and writes the `jsails_feature_flag`
 * table through the data source it is given, so its statements join the
 * ambient transaction (and roll back with a test's), which the service learns
 * about through `enclosingTransaction`. A write is one upsert
 * on the unique `(scope, key)`, so concurrent first writes of a flag
 * converge on one row. The table is created by `db:push`, never here.
 */

import {
  dataHandle,
  enclosingTransaction,
  type DataHandle,
  type JsailsDataSource,
} from '@jsails/database';

import { assertFlagKey, assertFlagScope, assertFlagValue, type FeatureStore } from '../flags.js';
import { flagsModels, JsailsFeatureFlag } from './models.js';

/**
 * Options for {@link createDatabaseFlagStore}.
 *
 * @public
 */
export interface DatabaseFlagStoreOptions {
  /**
   * The data source that binds {@link flagsModels}, or a function that
   * resolves it. A plugin passes `() => services.get(databaseToken).get()`:
   * it runs with the store's first call, so declaring the store opens
   * nothing.
   */
  readonly dataSource: JsailsDataSource | (() => JsailsDataSource | Promise<JsailsDataSource>);
  /** Clock stamping `updatedAt` on every write. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
}

/** The column value for the global scope: the empty string, never `null`. */
function scopeColumn(scope: string | undefined): string {
  return scope ?? '';
}

/**
 * Create a database-backed {@link FeatureStore}. See the module doc for the
 * exact contract.
 *
 * @public
 */
export function createDatabaseFlagStore(options: DatabaseFlagStoreOptions): FeatureStore {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createDatabaseFlagStore requires an options object');
  }
  const { dataSource } = options;
  if (dataSource === null || (typeof dataSource !== 'object' && typeof dataSource !== 'function')) {
    throw new TypeError('dataSource must be a data source or a function that returns one');
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new TypeError('now must be a function');
  }
  const now = options.now ?? (() => new Date());

  async function open(): Promise<DataHandle> {
    const source = typeof dataSource === 'function' ? await dataSource() : dataSource;
    return dataHandle(source, { models: flagsModels });
  }

  async function get(key: string, scope?: string): Promise<boolean | null> {
    assertFlagKey(key);
    assertFlagScope(scope);
    const handle = await open();
    const [value] = await handle
      .query(JsailsFeatureFlag)
      .where({ scope: scopeColumn(scope), key })
      .pluck('value');
    return value ?? null;
  }

  async function set(key: string, value: boolean, scope?: string): Promise<void> {
    assertFlagKey(key);
    assertFlagScope(scope);
    assertFlagValue(value);
    const handle = await open();
    await handle.insertAll<JsailsFeatureFlag>(
      JsailsFeatureFlag,
      [{ key, scope: scopeColumn(scope), value, updatedAt: now() }],
      { onConflict: { target: ['scope', 'key'], update: ['value', 'updatedAt'] } },
    );
  }

  async function remove(key: string, scope?: string): Promise<void> {
    assertFlagKey(key);
    assertFlagScope(scope);
    const handle = await open();
    await handle
      .query(JsailsFeatureFlag)
      .where({ scope: scopeColumn(scope), key })
      .deleteAll();
  }

  async function all(scope?: string): Promise<Record<string, boolean>> {
    assertFlagScope(scope);
    const handle = await open();
    const rows = await handle
      .query(JsailsFeatureFlag)
      .where({ scope: scopeColumn(scope) })
      .pluck('key', 'value');
    return Object.fromEntries(rows);
  }

  return {
    get,
    set,
    delete: remove,
    all,
    enclosingTransaction: () => enclosingTransaction(JsailsFeatureFlag),
  };
}
