/**
 * The data layer's side of the legacy entity bridge: an engine as the host a
 * `legacyEntities()` set of `jsails/database` attaches to. Only types cross
 * from there, so this package loads no TypeORM entity code, and core does not
 * import this package. `openLegacyEntities` opens such an engine for one set.
 * Both sides leave with the last TypeORM entity.
 */

import type { LegacyEntities, LegacyHost, LegacyTx } from 'jsails/database';

import {
  resolveDatabaseConfig,
  type DatabaseConfig,
  type DatabaseOptions,
} from '../engine/config.js';
import type { Engine } from '../engine/contract.js';
import { VERSION_FLOORS } from '../engine/version-floor.js';
import type { Frame } from '../transaction/frame.js';
import { transaction } from '../transaction/run-transaction.js';
import { boundFrame } from '../transaction/transaction-scope.js';

export type { LegacyEntities, LegacyHost } from 'jsails/database';

/** Whether `value` has the shape of a `legacyEntities()` set. */
export function isLegacyEntities(value: unknown): value is LegacyEntities {
  if (value === null || typeof value !== 'object') return false;
  const set = value as Partial<LegacyEntities>;
  return (
    Array.isArray(set.entities) &&
    typeof set.getDataSource === 'function' &&
    typeof set.attach === 'function'
  );
}

const ORIGIN = 'legacy';

function legacyTx(engine: Engine, frame: Frame): LegacyTx {
  return {
    afterCommit: (callback) => {
      frame.register('commit', callback);
    },
    afterRollback: (callback) => {
      frame.register('rollback', callback);
    },
    buffer: (sink, item) => {
      frame.buffer(sink, item);
    },
    encloses() {
      let bound = boundFrame(engine);
      while (bound !== undefined && bound !== frame) bound = bound.parent;
      return bound === frame;
    },
  };
}

/** The engine `config` selects, opened by `open` on first use, as a legacy host. */
export function legacyHost(config: DatabaseConfig, open: () => Promise<Engine>): LegacyHost {
  // Set by the first lease or transaction, before which nothing of the bridge
  // ran in a transaction, so nothing asks for the current one.
  let opened: Engine | undefined;
  const engine = async (): Promise<Engine> => (opened = await open());
  return Object.freeze<LegacyHost>({
    dialect: config.dialect,
    database: config.connection?.database ?? '',
    versionFloor: VERSION_FLOORS[config.dialect].join('.'),
    async lease() {
      const conn = await (await engine()).lease();
      return {
        query: (sql, params) => conn.query(sql, params, { origin: ORIGIN }),
        release: () => conn.release(),
      };
    },
    async transaction(body) {
      const target = await engine();
      return transaction(target, () => body(legacyTx(target, boundFrame(target) as Frame)));
    },
    current() {
      if (opened === undefined) return undefined;
      const frame = boundFrame(opened);
      // Directly under a test transaction app code runs as if in none.
      return frame === undefined || frame.virtualRoot ? undefined : legacyTx(opened, frame);
    },
  });
}

/**
 * Where {@link openLegacyEntities} connects.
 *
 * @public
 */
export interface OpenLegacyEntitiesOptions {
  /** The `database()` options; those of the app's schema config are its `database`. */
  readonly database: DatabaseOptions;
  /** The directory a relative SQLite path resolves against: the application root. */
  readonly root: string;
  /** The environment the connection secrets are read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * An opened set.
 *
 * @public
 */
export interface OpenedLegacyEntities {
  /** The set's data source, which connects on its first statement. */
  readonly dataSource: ReturnType<LegacyEntities['getDataSource']>;
  /** Detach the set and close its connections. */
  close(): Promise<void>;
}

/**
 * Attach `set` to an engine of its own on `options.database`, for a process
 * that runs no `database()` plugin, such as the `jsails queue:*` commands,
 * which load `jsails.runtime.js` alone. Its statements are the bridge's, so a
 * row reads the same there as in the application. The set is one made for it
 * (`legacyEntities(failedJobEntities)`), not the one the application attaches:
 * a set is attached once, and an entity's statics follow the data source that
 * was initialized last.
 *
 * @throws {DatabaseError} `invalid_config` for a malformed connection.
 * @throws `legacy_entities.already_attached` for a set attached elsewhere.
 *
 * @public
 */
export async function openLegacyEntities(
  set: LegacyEntities,
  options: OpenLegacyEntitiesOptions,
): Promise<OpenedLegacyEntities> {
  const config = resolveDatabaseConfig(options.database, { env: options.env, root: options.root });
  let engine: Promise<Engine> | undefined;
  const open = (): Promise<Engine> =>
    (engine ??= import('../engine/create-engine.js')
      .then(({ createEngine }) => createEngine(config))
      .catch((error: unknown) => {
        // The next statement tries again.
        engine = undefined;
        throw error;
      }));
  const detach = await set.attach(legacyHost(config, open));
  return {
    dataSource: set.getDataSource(),
    async close() {
      await detach();
      const opened = engine;
      engine = undefined;
      await (await opened)?.close();
    },
  };
}
