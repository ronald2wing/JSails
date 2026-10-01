/**
 * The database a {@link LegacyEntities} set runs on: the data layer's engine,
 * as the few operations the bridge needs. `@jsails/database` builds one from
 * its data source (the `database()` plugin) or a schema engine (the `db:*`
 * commands), so neither package imports the other.
 */

/**
 * A dialect of the data layer.
 *
 * @public
 */
export type LegacyDialect = 'postgres' | 'mariadb' | 'sqlite';

/**
 * A value the engine binds or returns.
 *
 * @public
 */
export type LegacyValue = null | boolean | number | bigint | string | Uint8Array;

/**
 * What a statement returned.
 *
 * @public
 */
export interface LegacyResult {
  readonly rows: readonly Readonly<Record<string, LegacyValue>>[];
  readonly affected: number;
  readonly insertId?: number | bigint;
}

/**
 * A connection of the engine. Leased inside a host transaction it is a view
 * of that transaction, whose statements run in the frame of the async context
 * they are issued from and whose `release` does nothing.
 *
 * @public
 */
export interface LegacyConn {
  query(sql: string, params: readonly LegacyValue[]): Promise<LegacyResult>;
  release(): Promise<void>;
}

/**
 * Where the items of a transaction go once its outermost transaction
 * committed, all of them at once.
 *
 * @public
 */
export interface LegacyCommitSink {
  deliver(items: readonly unknown[]): unknown;
}

/**
 * An open transaction of the engine: the outermost one, or a savepoint in it.
 *
 * @public
 */
export interface LegacyTx {
  /** Run `callback` once the outermost transaction committed; dropped when this one rolls back. */
  afterCommit(callback: () => unknown): void;
  /** Run `callback` once this transaction's work rolled back, with it or with an enclosing one. */
  afterRollback(callback: () => unknown): void;
  /** Hand `item` to `sink` once the outermost transaction committed; dropped when this one rolls back. */
  buffer(sink: LegacyCommitSink, item: unknown): void;
  /** Whether the calling async context runs in this transaction, or in one nested in it. */
  encloses(): boolean;
}

/**
 * The engine, as the bridge uses it. Building one opens no connection.
 *
 * @public
 */
export interface LegacyHost {
  readonly dialect: LegacyDialect;
  /** The server database the engine connects to; empty on SQLite. */
  readonly database: string;
  /** The oldest server version the engine accepts. */
  readonly versionFloor: string;
  lease(): Promise<LegacyConn>;
  /** Run `body` in a transaction; a savepoint inside an open one. */
  transaction<R>(body: (tx: LegacyTx) => Promise<R>): Promise<R>;
  /** The transaction of this engine the calling async context runs in, if any. */
  current(): LegacyTx | undefined;
}
