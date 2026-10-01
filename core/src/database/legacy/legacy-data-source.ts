/**
 * The TypeORM data source of a {@link LegacyEntities} set. It has TypeORM's
 * native driver for the dialect, which builds its SQL, and never opens a
 * connection: every query runner runs on the host's engine
 * (`legacy-runner.ts`). A transaction of this data source is a transaction of
 * the engine, and its body runs in the engine's ambient transaction, so data
 * layer writes inside it commit and roll back with it, and the reverse.
 *
 * What waits for a commit waits for the engine's outermost one: the callbacks
 * of `transaction()` are registered with the engine's transaction they were
 * given in, and so are the changes live capture collects.
 *
 * Initializing builds the entities' metadata and connects to nothing: what
 * TypeORM asks a server for first (its version, its database) the host states.
 */

import type { EntityManager, QueryRunner } from 'typeorm';
import type { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata.js';

import { JsailsDataSource, type JsailsDataSourceOptions } from '../data-source.js';
import { activeTransactionManager, type TransactionCallbacks } from '../transaction-scope.js';
import { LegacyErrors } from './legacy-errors.js';
import type { LegacyCommitSink, LegacyHost } from './legacy-host.js';
import { bridgeOf, bridgeRunner } from './legacy-runner.js';
import { isDriverDecodedJson, storedValue } from './legacy-values.js';

/** The parts of TypeORM's drivers that reach a connection, or a driver module. */
interface DriverParts {
  queryRunner?: QueryRunner | undefined;
  createQueryRunner(mode: string): QueryRunner;
  createPool(): Promise<unknown>;
  createDatabaseConnection(): Promise<unknown>;
  connect(): Promise<void>;
  afterConnect(): Promise<void>;
  disconnect(): Promise<void>;
  normalizeType(column: { readonly type?: unknown }): string;
  prepareHydratedValue(value: unknown, column: ColumnMetadata): unknown;
}

/** What a connecting driver asks the first query runner it makes. */
interface ServerFacts {
  getVersion(): Promise<string>;
  getCurrentDatabase(): Promise<string>;
  getCurrentSchema(): Promise<undefined>;
  release(): Promise<void>;
}

/** Answers for the server: the oldest version the engine accepts, its database, no schema. */
function serverFacts(host: LegacyHost): ServerFacts {
  return {
    getVersion: () => Promise.resolve(host.versionFloor),
    getCurrentDatabase: () => Promise.resolve(host.database),
    getCurrentSchema: () => Promise.resolve(undefined),
    release: () => Promise.resolve(),
  };
}

/**
 * Stands in for the driver module TypeORM would load (`pg`, `mysql2`,
 * `better-sqlite3`); nothing calls it. MySQL's driver refuses an empty one.
 */
const NO_DRIVER_MODULE = Object.freeze({ bridged: true });

function optionsFor(host: LegacyHost, entities: readonly Function[]): JsailsDataSourceOptions {
  const shared = { entities: [...entities], driver: NO_DRIVER_MODULE };
  const { database } = host;
  switch (host.dialect) {
    case 'sqlite':
      return { ...shared, type: 'better-sqlite3', database: '', enableWAL: false };
    case 'mariadb':
      return { ...shared, type: 'mariadb', database };
    case 'postgres':
      return { ...shared, type: 'postgres', database, installExtensions: false };
  }
}

export class LegacyDataSource extends JsailsDataSource {
  readonly #host: LegacyHost;
  #initializing: Promise<this> | undefined;

  constructor(host: LegacyHost, entities: readonly Function[]) {
    super(optionsFor(host, entities));
    this.#host = host;
    const driver = this.driver as unknown as DriverParts;
    const native = {
      connect: driver.connect.bind(driver),
      createQueryRunner: driver.createQueryRunner.bind(driver),
      normalizeType: driver.normalizeType.bind(driver),
      prepareHydratedValue: driver.prepareHydratedValue.bind(driver),
    };
    const bridged = (mode: string): QueryRunner => {
      // TypeORM's SQLite driver hands every caller one runner; here each has
      // its own, as on the server drivers.
      driver.queryRunner = undefined;
      const runner = native.createQueryRunner(mode);
      driver.queryRunner = undefined;
      return bridgeRunner(runner, host, activeTransactionManager(this)?.queryRunner);
    };
    driver.createQueryRunner = bridged;
    driver.createPool = () => Promise.resolve({});
    driver.createDatabaseConnection = () => Promise.resolve({});
    driver.connect = async () => {
      driver.createQueryRunner = () => serverFacts(host) as unknown as QueryRunner;
      try {
        await native.connect();
      } finally {
        driver.createQueryRunner = bridged;
      }
    };
    driver.afterConnect = () => Promise.resolve();
    driver.disconnect = () => Promise.resolve();
    driver.normalizeType = (column) =>
      // TypeORM has no `datetime` on PostgreSQL; the entities use it throughout.
      host.dialect === 'postgres' && column.type === 'datetime'
        ? 'timestamp with time zone'
        : native.normalizeType(column);
    driver.prepareHydratedValue = (value, column) =>
      native.prepareHydratedValue(
        typeof value === 'string' && isDriverDecodedJson(column, host.dialect)
          ? (JSON.parse(value) as unknown)
          : storedValue(value, column),
        column,
      );
    const changes: LegacyCommitSink = {
      deliver: this.holdLiveChanges((runner, change) => {
        const run = bridgeOf(runner).locate();
        return run(() => {
          const tx = host.current();
          tx?.buffer(changes, change);
          return tx !== undefined;
        });
      }),
    };
  }

  /** TypeORM's `initialize`; callers that arrive while it runs, or after, get the same result. */
  override initialize(): Promise<this> {
    if (this.isInitialized) return Promise.resolve(this);
    this.#initializing ??= super.initialize().finally(() => {
      this.#initializing = undefined;
    });
    return this.#initializing;
  }

  override createEntityManager(queryRunner?: QueryRunner): EntityManager {
    const manager = super.createEntityManager(queryRunner);
    const native = manager.transaction.bind(manager) as <R>(
      body: (manager: EntityManager) => Promise<R>,
    ) => Promise<R>;
    manager.transaction = <R>(
      isolationOrBody: string | ((manager: EntityManager) => Promise<R>),
      body?: (manager: EntityManager) => Promise<R>,
    ): Promise<R> => {
      if (typeof isolationOrBody !== 'function' || body !== undefined) {
        return Promise.reject(
          new LegacyErrors.Error('unsupported', { operation: 'isolation levels' }),
        );
      }
      if (queryRunner === undefined) return this.#transaction(isolationOrBody);
      // In the runner's own context the body runs inside the new transaction,
      // and so does what it writes through the data layer. From another
      // context only the runner's statements do.
      const bridge = bridgeOf(queryRunner);
      return bridge.isHere()
        ? bridge.transaction(() => isolationOrBody(manager))
        : native(isolationOrBody);
    };
    return manager;
  }

  /** Run `body` in the engine's ambient transaction, with a runner that belongs to it. */
  async #transaction<R>(body: (manager: EntityManager) => Promise<R>): Promise<R> {
    const runner = this.createQueryRunner();
    try {
      return await bridgeOf(runner).transaction(() => body(runner.manager));
    } finally {
      await runner.release();
    }
  }

  /** The callbacks of the engine's transaction the calling context runs in. */
  override transactionCallbacks(): TransactionCallbacks | undefined {
    const tx = this.#host.current();
    if (tx === undefined) return undefined;
    return {
      afterCommit: (callback) => {
        tx.afterCommit(callback);
      },
      afterRollback: (callback) => {
        tx.afterRollback(async () => {
          try {
            await callback();
          } catch {
            // As in `transaction()`: cleanup must not mask the failure that rolled back.
          }
        });
      },
    };
  }
}
