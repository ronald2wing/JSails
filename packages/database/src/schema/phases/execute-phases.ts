/**
 * The phase executor: applies a plan's operations phase by phase on the
 * schema session, and decides what waits.
 *
 * 1. Before anything applies, the whole plan's deferrals are decided
 *    (`planDeferrals`): unapproved blocking and destructive work, work the
 *    caller holds back (contract in a release push, destructive work on a
 *    managed plugin's path), and everything that depends on or applies with
 *    deferred work. A relax whose drop is due in this push is skipped, and
 *    runs after contract if the drop waited after all.
 * 2. Expand: one transaction on PostgreSQL, retried whole after a lock
 *    timeout; statement by statement on MariaDB, whose DDL commits on its
 *    own; inside the push's transaction on SQLite. It begins with the
 *    baseline records of owners whose schema is created fresh.
 * 3. Online: statement by statement, outside any transaction. A MariaDB
 *    statement refused its `ALGORITHM=INPLACE, LOCK=NONE` form runs in its
 *    locking form only when its digest was approved; otherwise it is
 *    deferred as `online_unsupported` and reported blocking, and what depends
 *    on it waits with it.
 * 4. Data: the caller's data step, only when no expand or online work was
 *    deferred, since a migration may read what that work adds.
 * 5. Contract: statement by statement, only when the data step ran; skipped
 *    whole (`dependency`) otherwise, since contract work may need the
 *    backfill.
 *
 * Nothing about phases is stored: a push that stops part way leaves a
 * database the next push re-plans from introspection, and every
 * non-transactional step is safe to run again (online drops are `IF EXISTS`,
 * a half-built PostgreSQL index is invalid and rebuilt, a `NOT VALID` key is
 * validated). Outside a transaction a table's ownership is recorded before
 * its `CREATE TABLE`, which commits on its own: a push that stops between the
 * two leaves an owned name without a table, which the next push creates, and
 * never a table without an owner, which a managed push could not take over.
 * An operation's `recordBefore` writes precede its statements for the same
 * reason.
 * A lock timeout retries the one statement that hit it, since the ones before
 * it committed.
 */

import { isDatabaseError } from '../../engine/database-error.js';
import { emit } from '../emit.js';
import { DATA_MIGRATIONS_TABLE } from '../schema-ledger.js';
import type { Classification, SchemaPhase } from '../schema-operation.js';
import {
  planDeferrals,
  propagateDeferrals,
  type DeferralReason,
  type PlannedOperation,
  type SchemaPlan,
} from '../schema-plan.js';
import type { SchemaSession } from './schema-session.js';

/** MariaDB: ER_ALTER_OPERATION_NOT_SUPPORTED and its `_REASON` form. */
const ONLINE_REFUSED: ReadonlySet<string> = new Set(['1845', '1846']);

/** What the executor needs from its caller. */
export interface PhaseRun {
  readonly session: SchemaSession;
  readonly plan: SchemaPlan;
  /** Whether `digest` was approved. */
  readonly approved: (digest: string) => boolean;
  /** Why `op` is held back regardless of approval, if it is. */
  readonly held?: (op: PlannedOperation) => DeferralReason | undefined;
  /**
   * The ledger writes an operation needs in place before its statements, whose
   * effect may outlive a push that stops in between (an encrypted column's
   * records); safe to repeat.
   */
  readonly recordBefore?: (op: PlannedOperation) => Promise<void>;
  /**
   * The ledger writes of an operation (ownership records): after its
   * statements, and, for a table created outside a transaction, before them
   * too, so it must be safe to repeat.
   */
  readonly recordApplied: (op: PlannedOperation) => Promise<void>;
  /** Undo {@link recordBefore} and {@link recordApplied} for a table the server refused to create. */
  readonly recordRefused: (op: PlannedOperation) => Promise<void>;
  /** Record the data migrations of fresh owners, with the expand phase; safe to repeat. */
  readonly baseline?: () => Promise<void>;
  /** The data step between online and contract. */
  readonly runData?: () => Promise<void>;
}

/** An operation the push did not apply, and why. */
export interface DeferredOperation extends PlannedOperation {
  readonly reason: DeferralReason;
}

/** What the executor did. */
export interface PhaseOutcome {
  readonly applied: readonly PlannedOperation[];
  readonly deferred: readonly DeferredOperation[];
  /** Whether no expand or online work was deferred, so the data step ran (when there is one). */
  readonly dataRan: boolean;
}

function onlineRefused(error: unknown): boolean {
  return (
    isDatabaseError(error, 'query_failed') &&
    error.driverCode !== undefined &&
    ONLINE_REFUSED.has(error.driverCode)
  );
}

/** Run every statement of `op` between its ledger writes, inside the caller's transaction. */
async function apply(run: PhaseRun, op: PlannedOperation): Promise<void> {
  await run.recordBefore?.(op);
  for (const sql of op.statements) await run.session.run(sql);
  await run.session.verify();
  await run.recordApplied(op);
}

/** Apply `op` outside a transaction, each statement and the ledger writes retried on a lock timeout. */
async function step(
  run: PhaseRun,
  op: PlannedOperation,
  statements: readonly string[] = op.statements,
): Promise<void> {
  const { session } = run;
  const table = tableOf(op);
  const record = async (): Promise<void> => {
    await session.verify();
    await run.recordApplied(op);
  };
  const { recordBefore } = run;
  if (recordBefore !== undefined) await session.retrying(() => recordBefore(op), table);
  const creates = op.operation.kind === 'create_table';
  if (creates) await session.retrying(record, table);
  try {
    for (const sql of statements) await session.retrying(() => session.run(sql), table);
  } catch (error) {
    if (creates) await withdraw(run, op);
    throw error;
  }
  await session.retrying(record, table);
}

/**
 * Take back the ownership of a table whose `CREATE TABLE` failed, when the
 * session still holds its lock: the server answered, so any table of that
 * name is someone else's. A session that died may have created it, and keeps
 * the record. A withdrawal that fails leaves the record too, and the failure
 * that caused it is the one the push reports.
 */
async function withdraw(run: PhaseRun, op: PlannedOperation): Promise<void> {
  try {
    await run.session.verify();
    await run.recordRefused(op);
  } catch {
    // Reported by the caller as the statement's own failure.
  }
}

function tableOf(op: PlannedOperation): string {
  const { operation } = op;
  return typeof operation.table === 'string' ? operation.table : operation.table.name;
}

/**
 * Apply `run.plan` phase by phase. Throws whatever a statement or the data
 * step throws; what applied before stays applied (on SQLite the caller's
 * transaction rolls it back).
 */
export async function executePhases(run: PhaseRun): Promise<PhaseOutcome> {
  const { session, plan } = run;
  const operations = plan.operations;
  const deferred = planDeferrals(operations, run.approved, run.held);
  const superseded = new Set(
    operations
      .filter((op) => op.supersededBy !== undefined && !deferred.has(op.supersededBy))
      .map((op) => op.digest),
  );
  const applied: PlannedOperation[] = [];
  const due = (phase: SchemaPhase): PlannedOperation[] =>
    operations.filter(
      (op) => op.phase === phase && !deferred.has(op.digest) && !superseded.has(op.digest),
    );

  const expand = due('expand');
  if (session.dialect === 'postgres') {
    if (expand.length > 0 || run.baseline !== undefined) {
      await session.transaction(
        async () => {
          await run.baseline?.();
          for (const op of expand) await apply(run, op);
        },
        expand[0] === undefined ? DATA_MIGRATIONS_TABLE : tableOf(expand[0]),
      );
    }
    applied.push(...expand);
  } else {
    if (run.baseline !== undefined) await session.retrying(run.baseline, DATA_MIGRATIONS_TABLE);
    for (const op of expand) {
      await (session.dialect === 'sqlite' ? apply(run, op) : step(run, op));
      applied.push(op);
    }
  }

  for (const op of operations) {
    if (op.phase !== 'online' || deferred.has(op.digest) || superseded.has(op.digest)) continue;
    if ([...op.dependsOn, ...op.appliesWith].some((digest) => deferred.has(digest))) {
      deferred.set(op.digest, 'dependency');
      continue;
    }
    if (session.dialect === 'sqlite') {
      await apply(run, op);
      applied.push(op);
      continue;
    }
    try {
      await step(run, op);
    } catch (error) {
      if (session.dialect !== 'mariadb' || !onlineRefused(error)) throw error;
      if (!run.approved(op.digest)) {
        deferred.set(op.digest, 'online_unsupported');
        propagateDeferrals(operations, deferred);
        continue;
      }
      await step(run, op, emit(op.operation, session.dialect, { lockingFallback: true }));
    }
    applied.push(op);
  }

  const servesCode = !operations.some((op) => op.phase !== 'contract' && deferred.has(op.digest));
  if (servesCode && run.runData !== undefined) await run.runData();

  for (const op of operations) {
    if (op.phase !== 'contract' || deferred.has(op.digest) || superseded.has(op.digest)) continue;
    if (!servesCode || [...op.dependsOn, ...op.appliesWith].some((d) => deferred.has(d))) {
      deferred.set(op.digest, 'dependency');
      continue;
    }
    await (session.dialect === 'sqlite' ? apply(run, op) : step(run, op));
    applied.push(op);
  }

  // A relax skipped for a drop that ended up waiting (contract did not run,
  // or the drop's own dependency waited) runs now: the column it loosens
  // stays, and the declared code no longer writes it.
  for (const op of operations) {
    if (!superseded.has(op.digest) || !deferred.has(op.supersededBy as string)) continue;
    await (session.dialect === 'sqlite' ? apply(run, op) : step(run, op));
    applied.push(op);
  }

  const report = (op: PlannedOperation, reason: DeferralReason): DeferredOperation => {
    const classification: Classification =
      reason === 'online_unsupported' ? 'blocking' : op.classification;
    return Object.freeze({ ...op, classification, reason });
  };
  return Object.freeze({
    applied: Object.freeze(applied),
    deferred: Object.freeze(
      operations
        .filter((op) => deferred.has(op.digest))
        .map((op) => report(op, deferred.get(op.digest) as DeferralReason)),
    ),
    dataRan: servesCode,
  });
}
