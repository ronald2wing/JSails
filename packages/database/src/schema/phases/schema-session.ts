/**
 * The schema session: the push's one dedicated connection, holding the
 * schema lock, as the phase executor and the data migrations use it.
 *
 * - `run(sql)` verifies the lock, then runs one statement under the lock
 *   timeout it needs. On PostgreSQL and MariaDB a DDL statement that waits
 *   for a table lock queues every later writer behind it, so it waits at most
 *   `lockTimeoutMs` (`lock_timeout`; MariaDB's `lock_wait_timeout`, in whole
 *   seconds) and is retried after a doubling pause, up to `lockRetries`
 *   times, before the push fails with `schema.ddl_lock_timeout`. PostgreSQL
 *   statements that never block writers (`CREATE`/`DROP INDEX
 *   CONCURRENTLY`, `VALIDATE CONSTRAINT`, an index rename) run without a
 *   lock timeout: they wait for older transactions to finish, and failing
 *   them for it would only leave work for the next push.
 * - `transaction(fn)` runs `fn` in one transaction on this connection
 *   (`BEGIN`/`COMMIT` issued here; the advisory lock is session-level, so it
 *   survives), retrying the whole transaction on a lock timeout. On SQLite
 *   the push is already one transaction, so `fn` simply runs in it.
 *
 * The session is the schema core's own connection, so it may issue
 * transaction control itself; nothing else ever shares it.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import type { Conn, Dialect, QueryResult, SqlValue } from '../../engine/contract.js';
import { isDatabaseError } from '../../engine/database-error.js';
import { SchemaErrors } from '../schema-errors.js';

const ORIGIN = 'schema';
const BACKOFF_MS = 100;

/** How long a DDL statement may wait for a lock before it gives up and retries. */
export interface LockPolicy {
  /** The longest wait for a table lock, in milliseconds. */
  readonly lockTimeoutMs: number;
  /** How many times a statement or transaction that timed out is retried. */
  readonly lockRetries: number;
}

/** The push's connection, as the phases use it. */
export interface SchemaSession {
  readonly conn: Conn;
  readonly dialect: Dialect;
  /** Throw `schema.pooled_connection` unless the lock still holds. */
  verify(): Promise<void>;
  /** Verify the lock, then run one statement with the lock timeout it needs. */
  run(sql: string, params?: readonly SqlValue[]): Promise<QueryResult>;
  /**
   * Run `fn` in one transaction on this connection, retrying it whole on a
   * lock timeout. `table` names what the failure reports.
   */
  transaction<T>(fn: () => Promise<T>, table?: string): Promise<T>;
  /** Run `fn`, retrying it on a lock timeout; for one autocommit step. */
  retrying<T>(fn: () => Promise<T>, table: string): Promise<T>;
}

const QUOTED = '"(?:[^"]|"")*"';
/** PostgreSQL statements that wait for older transactions without blocking writers. */
const NON_BLOCKING = new RegExp(
  `^(?:CREATE (?:UNIQUE )?INDEX CONCURRENTLY |DROP INDEX CONCURRENTLY |ALTER TABLE ${QUOTED} VALIDATE CONSTRAINT |ALTER INDEX ${QUOTED} RENAME TO )`,
);

type Wait = 'bounded' | 'unbounded';

/** Whether `sql` may wait for a lock without bound on `dialect`. */
export function waitsUnbounded(sql: string, dialect: Dialect): boolean {
  return dialect === 'postgres' && NON_BLOCKING.test(sql);
}

/** Open the session over `conn`: the lock's `verify` and the lock policy. */
export function openSchemaSession(
  conn: Conn,
  verify: () => Promise<void>,
  policy: LockPolicy,
): SchemaSession {
  const { dialect } = conn;
  let current: Wait | undefined;
  let inTransaction = false;

  const setWait = async (wait: Wait): Promise<void> => {
    if (dialect === 'sqlite' || current === wait) return;
    if (dialect === 'postgres') {
      const value = wait === 'bounded' ? `${Math.max(1, Math.round(policy.lockTimeoutMs))}ms` : '0';
      await conn.query(`SET lock_timeout = '${value}'`, [], { origin: ORIGIN });
    } else {
      // MariaDB has no unbounded online statement; every DDL waits bounded.
      const seconds = Math.max(1, Math.ceil(policy.lockTimeoutMs / 1000));
      await conn.query(`SET SESSION lock_wait_timeout = ${seconds}`, [], { origin: ORIGIN });
    }
    current = wait;
  };

  const retrying = async <T>(fn: () => Promise<T>, table: string): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        if (!isDatabaseError(error, 'lock_timeout')) throw error;
        if (attempt >= policy.lockRetries) {
          throw new SchemaErrors.Error('ddl_lock_timeout', { table }, { cause: error });
        }
        await sleep(BACKOFF_MS * 2 ** attempt);
      }
    }
  };

  const session: SchemaSession = {
    conn,
    dialect,
    verify,
    async run(sql, params = []) {
      await verify();
      // Inside a transaction a SET would be undone by its rollback; the
      // transaction's statements run under the bound set before it began.
      if (!inTransaction) await setWait(waitsUnbounded(sql, dialect) ? 'unbounded' : 'bounded');
      return await conn.query(sql, params, { origin: ORIGIN });
    },
    async transaction(fn, table = '') {
      if (dialect === 'sqlite') return await fn();
      return await retrying(async () => {
        await setWait('bounded');
        await conn.query(dialect === 'postgres' ? 'BEGIN' : 'START TRANSACTION', [], {
          origin: ORIGIN,
        });
        inTransaction = true;
        try {
          const result = await fn();
          await conn.query('COMMIT', [], { origin: ORIGIN });
          return result;
        } catch (error) {
          // The failure is what the push reports; a rollback that fails too
          // (the session died) has nothing left to undo.
          await conn.query('ROLLBACK', [], { origin: ORIGIN }).catch(() => undefined);
          throw error;
        } finally {
          inTransaction = false;
        }
      }, table);
    },
    retrying,
  };
  return Object.freeze(session);
}
