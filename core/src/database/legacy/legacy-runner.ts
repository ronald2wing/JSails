/**
 * A TypeORM query runner that runs on the data layer's engine. It is the
 * native runner of the dialect, so its SQL builders, introspection and schema
 * methods are TypeORM's own, with everything that would touch a connection
 * replaced: statements, connecting, releasing and transactions.
 *
 * - Outside a transaction each statement takes a lease of its own, which
 *   joins a transaction open in the calling async context. After an explicit
 *   `connect()` the runner keeps one lease until `release()`, so state of a
 *   session (an advisory lock) stays on it.
 * - `transaction()` of the bridge runs a body in a transaction of the engine
 *   (a savepoint inside an open one) that the runner belongs to while the body
 *   runs.
 * - `startTransaction()` opens one whose end the runner decides, as TypeORM's
 *   contract has it: it keeps the async context of the transaction's body, and
 *   what the runner does runs there until `commitTransaction` or
 *   `rollbackTransaction` ends it.
 *
 * A statement runs in the calling context's own transaction when that one is
 * the runner's, or is nested in the runner's: only the innermost open frame of
 * a connection can run a statement, whichever side opened it.
 *
 * The runner sends TypeORM's subscribers no transaction events. Its
 * transaction may be a savepoint of an enclosing one, whose end alone decides
 * whether the work commits; what waits for a commit registers with the host
 * (`LegacyTx`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { QueryRunnerAlreadyReleasedError, TransactionNotStartedError } from 'typeorm';
import type { QueryRunner } from 'typeorm';

import { detach } from '../../support/detach.js';
import { LegacyErrors } from './legacy-errors.js';
import type { LegacyConn, LegacyHost } from './legacy-host.js';
import { boundValues, queryResult } from './legacy-values.js';

/** Calls a function in some async context. */
type Run = <R>(fn: () => R) => R;

const here: Run = (fn) => fn();

/** Ends a transaction whose end the runner decides. */
interface ManualEnd {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** One open transaction of a runner. */
interface RunnerFrame {
  readonly lease: LegacyConn;
  /** Whether the calling context runs in the transaction, or in one nested in it. */
  encloses(): boolean;
  /** Absent for the transaction of a body, whose end is the body's. */
  readonly manual?: ManualEnd;
  /** Call `fn` in the async context of the transaction. */
  readonly run: Run;
}

/** What the bridge keeps per runner. */
interface RunnerBridge {
  /** Where the runner's statements run, for the calling context. */
  locate(): Run;
  /** Where those of a runner created inside this one's transaction run. */
  locateAmbient(): Run;
  /** Whether the runner's statements run in the calling context as it is. */
  isHere(): boolean;
  /** Run `body` in a transaction the runner belongs to. */
  transaction<R>(body: () => Promise<R>): Promise<R>;
}

const BRIDGES = new WeakMap<QueryRunner, RunnerBridge>();

/** TypeORM's own runner state, which the replaced methods keep. */
interface RunnerState {
  isReleased: boolean;
  isTransactionActive: boolean;
  transactionDepth: number;
}

/** The members of TypeORM's SQLite runner that use the connection directly. */
interface SqliteRunner {
  loadPragmaRecords(tablePath: string, pragma: string): Promise<unknown>;
  beforeMigration(): Promise<void>;
  afterMigration(): Promise<void>;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const ROLLED_BACK = Symbol('rolled back');

const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/**
 * Make `runner` run on `host` and return it. While `enclosing` has a
 * transaction open that the calling context is not in, the runner's statements
 * and transactions run inside it.
 */
export function bridgeRunner(
  runner: QueryRunner,
  host: LegacyHost,
  enclosing: QueryRunner | undefined,
): QueryRunner {
  const state = runner as unknown as RunnerState;
  const outer = enclosing === undefined ? undefined : BRIDGES.get(enclosing);
  const frames: RunnerFrame[] = [];
  let session: Promise<LegacyConn> | undefined;

  /** The run of the innermost frame the calling context reaches, if one does. */
  const reached = (): Run | undefined => {
    for (const frame of frames.toReversed()) {
      if (frame.encloses()) return here;
      if (frame.manual !== undefined) return frame.run;
    }
    return undefined;
  };
  const locateAmbient = (): Run => reached() ?? outer?.locateAmbient() ?? here;
  // A body's transaction used from a context outside that body: the runner is
  // that transaction's alone, so the statement belongs there.
  const locate = (): Run => reached() ?? frames.at(-1)?.run ?? outer?.locateAmbient() ?? here;

  const tracked = (): void => {
    state.transactionDepth = frames.length;
    state.isTransactionActive = frames.length > 0;
  };

  const assertOpen = (): void => {
    if (state.isReleased) throw new QueryRunnerAlreadyReleasedError();
  };

  const onConnection = async <R>(use: (conn: LegacyConn) => Promise<R>): Promise<R> => {
    const frame = frames.at(-1);
    if (frame !== undefined) return use(frame.lease);
    if (session !== undefined) return use(await session);
    const lease = await host.lease();
    try {
      return await use(lease);
    } finally {
      await lease.release();
    }
  };

  const query = async (sql: string, parameters: unknown, structured: boolean): Promise<unknown> => {
    assertOpen();
    const values = boundValues(parameters, host.dialect);
    const run = locate();
    const result = await run(() => onConnection((conn) => conn.query(sql, values)));
    const shaped = queryResult(sql, result, host.dialect);
    return structured ? shaped : (shaped.raw as unknown);
  };

  /**
   * Open a host transaction whose body waits for the runner to end it, and
   * keep the body's context and lease.
   */
  const open = async (): Promise<RunnerFrame> => {
    const opened = deferred<Pick<RunnerFrame, 'encloses' | 'run' | 'lease'>>();
    const ending = deferred<void>();
    const run = locate();
    const done = run(() =>
      host.transaction(async (tx) => {
        const lease = await host.lease();
        opened.resolve({ encloses: () => tx.encloses(), run: AsyncLocalStorage.snapshot(), lease });
        await ending.promise;
      }),
    );
    // One that does not begin never opens the frame; once open, `commit` and
    // `rollback` report how it ended.
    detach(done, opened.reject);
    const frame = await opened.promise;
    return {
      ...frame,
      manual: {
        commit: () => {
          ending.resolve();
          return done;
        },
        rollback: async () => {
          ending.reject(ROLLED_BACK);
          try {
            await done;
          } catch (error) {
            if (error !== ROLLED_BACK) throw error;
          }
        },
      },
    };
  };

  /** Take the innermost frame off, when its end is the runner's to decide. */
  const takeManual = (): ManualEnd => {
    const manual = frames.at(-1)?.manual;
    if (manual === undefined) throw new TransactionNotStartedError();
    frames.pop();
    tracked();
    return manual;
  };

  /** Remove a body's frame; a transaction the body left open on the runner rolls back first. */
  const leave = async (frame: RunnerFrame): Promise<void> => {
    try {
      while (frames.at(-1)?.manual !== undefined) await takeManual().rollback();
    } finally {
      const index = frames.indexOf(frame);
      if (index !== -1) frames.splice(index, 1);
      tracked();
    }
  };

  const transaction = async <R>(body: () => Promise<R>): Promise<R> => {
    assertOpen();
    const run = locate();
    return run(() =>
      host.transaction(async (tx) => {
        const frame: RunnerFrame = {
          lease: await host.lease(),
          encloses: () => tx.encloses(),
          run: AsyncLocalStorage.snapshot(),
        };
        frames.push(frame);
        tracked();
        try {
          return await body();
        } finally {
          await leave(frame);
        }
      }),
    );
  };

  const startTransaction = async (isolation?: string): Promise<void> => {
    assertOpen();
    if (isolation !== undefined) {
      throw new LegacyErrors.Error('unsupported', { operation: 'isolation levels' });
    }
    frames.push(await open());
    tracked();
  };

  const connect = async (): Promise<unknown> => {
    assertOpen();
    if (frames.length === 0) {
      const run = locate();
      session ??= run(() => host.lease());
    }
    await session;
    return runner;
  };

  const release = async (): Promise<void> => {
    if (state.isReleased) return;
    while (frames.length > 0) await takeManual().rollback();
    state.isReleased = true;
    const held = session;
    session = undefined;
    if (held !== undefined) await (await held).release();
  };

  Object.assign(runner, {
    connect,
    release,
    startTransaction,
    commitTransaction: async () => {
      await takeManual().commit();
    },
    rollbackTransaction: async () => {
      await takeManual().rollback();
    },
    query: (sql: string, parameters?: unknown, structured = false) =>
      query(sql, parameters, structured),
    stream: () =>
      Promise.reject(new LegacyErrors.Error('unsupported', { operation: 'result streams' })),
  });
  if (host.dialect === 'sqlite') {
    const sqlite: SqliteRunner = {
      loadPragmaRecords: (tablePath, pragma) =>
        query(`PRAGMA ${pragma}(${quoteIdentifier(tablePath)})`, [], false),
      beforeMigration: async () => {
        await query('PRAGMA foreign_keys = OFF', [], false);
      },
      afterMigration: async () => {
        await query('PRAGMA foreign_keys = ON', [], false);
      },
    };
    Object.assign(runner, sqlite);
  }

  BRIDGES.set(runner, {
    locate,
    locateAmbient,
    isHere: () => locate() === here,
    transaction,
  });
  return runner;
}

/** The bridge of a runner {@link bridgeRunner} made. */
export function bridgeOf(runner: QueryRunner): RunnerBridge {
  const bridge = BRIDGES.get(runner);
  if (bridge === undefined) throw new TransactionNotStartedError();
  return bridge;
}
