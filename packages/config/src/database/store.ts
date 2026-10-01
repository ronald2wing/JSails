/**
 * Database-backed {@link ConfigStore} on the app's data layer: the
 * `jsails_config` table, read and written through the data source it is
 * given, so its statements join the ambient transaction, which the service
 * learns about through `enclosingTransaction`. `write` upserts
 * every given set atomically, so an import is all-or-nothing. `update` holds
 * the set's row locked from its read to the end of the transaction, so two
 * updates of one set never start from the same values. The table is
 * created by `db:push`, never here.
 */

import {
  dataHandle,
  enclosingTransaction,
  type DataHandle,
  type JsailsDataSource,
} from '@jsails/database';

import { ConfigError } from '../config-error.js';
import { cloneValues, type ConfigStore } from '../store.js';
import { configModels, JsailsConfigEntry } from './models.js';

/**
 * Options for {@link createDatabaseConfigStore}.
 *
 * @public
 */
export interface DatabaseConfigStoreOptions {
  /**
   * The data source that binds {@link configModels}, or a function that
   * resolves it. A plugin passes `() => services.get(databaseToken).get()`:
   * it runs with the store's first call, so declaring the store opens
   * nothing.
   */
  readonly dataSource: JsailsDataSource | (() => JsailsDataSource | Promise<JsailsDataSource>);
  /** Clock stamping `updatedAt`. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
}

/** How often an update that meets a deadlock or a busy database runs. */
const UPDATE_ATTEMPTS = 3;

/**
 * Create a database-backed config store. It holds nothing open: the data
 * source belongs to the app.
 *
 * @public
 */
export function createDatabaseConfigStore(options: DatabaseConfigStoreOptions): ConfigStore {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ConfigError(
      'invalid_options',
      'createDatabaseConfigStore requires an options object',
    );
  }
  const { dataSource } = options;
  if (dataSource === null || (typeof dataSource !== 'object' && typeof dataSource !== 'function')) {
    throw new ConfigError(
      'invalid_options',
      'dataSource must be a data source or a function that returns one',
    );
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new ConfigError('invalid_options', 'now must be a function');
  }
  const now = options.now ?? (() => new Date());

  async function open(): Promise<DataHandle> {
    const source = typeof dataSource === 'function' ? await dataSource() : dataSource;
    return dataHandle(source, { models: configModels });
  }

  return {
    async read(name) {
      const handle = await open();
      const [values] = await handle.query(JsailsConfigEntry).where({ name }).pluck('values');
      return values === undefined ? undefined : cloneValues(values);
    },

    async write(entries) {
      if (entries.length === 0) return;
      const updatedAt = now();
      // A set given twice keeps its last values, as one write after the other would.
      const rows = new Map(
        entries.map(({ name, values }) => [name, { name, values: cloneValues(values), updatedAt }]),
      );
      const handle = await open();
      await handle.insertAll<JsailsConfigEntry>(JsailsConfigEntry, [...rows.values()], {
        onConflict: { target: ['name'], update: ['values', 'updatedAt'] },
      });
    },

    async update(name, change) {
      const updatedAt = now();
      const handle = await open();
      const enclosing = enclosingTransaction(JsailsConfigEntry);
      await handle.transaction(
        async () => {
          // The upsert locks the row, creating it when the set was never
          // stored: a locking read alone locks nothing then, and two first
          // updates would both start from nothing.
          await handle.insertAll<JsailsConfigEntry>(
            JsailsConfigEntry,
            [{ name, values: {}, updatedAt }],
            { onConflict: { target: ['name'], update: ['updatedAt'] } },
          );
          const row = handle.query(JsailsConfigEntry).where({ name });
          // A locking read sees the last commit, where a plain one sees the
          // enclosing transaction's snapshot.
          const [stored] = await row.lock('update').pluck('values');
          await row.updateAll({ values: cloneValues(change(cloneValues(stored ?? {}))) });
        },
        // Only an outermost transaction can run again.
        enclosing === undefined ? { retry: { attempts: UPDATE_ATTEMPTS } } : undefined,
      );
    },

    enclosingTransaction: () => enclosingTransaction(JsailsConfigEntry),
  };
}
