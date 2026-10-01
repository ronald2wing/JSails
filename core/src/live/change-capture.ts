/**
 * Post-commit change capture for TypeORM entities.
 *
 * {@link createChangeCapture} builds an event subscriber that turns committed
 * writes into key-only {@link LiveChange} records. The write hooks run inside
 * the transaction, so a write is recorded in a frame and reported at the
 * outermost commit:
 *
 * - `afterTransactionStart` pushes a frame on the query runner's stack;
 * - the write hooks add to the top frame;
 * - a commit at depth > 0 (a savepoint) merges the top frame into its parent,
 *   the commit at depth 0 reports the frame;
 * - a rollback drops the top frame.
 *
 * Savepoint commits are visited before the outer commit, so merging at depth
 * > 0 keeps a change whose outer transaction later rolls back from ever being
 * reported. A write outside any transaction has committed when its hook runs
 * and is reported at once.
 *
 * A data source whose transactions can be savepoints of another's has no
 * outermost commit of its own. It takes each change as it is written
 * ({@link holdChanges}), keeps it with the transaction the write ran in, and
 * hands back what committed; no frame is kept for it.
 *
 * A record names a key only when TypeORM loaded the row it wrote. A
 * query-builder or criteria write (`Entity.update(criteria, set)`,
 * `repository.increment`, `softDelete`, `restore`, a delete by condition)
 * carries no row, and becomes an `invalidate` of its collection; so does a
 * query-builder insert, whose values need not name the row it wrote. Nothing is
 * read again to find out more. What TypeORM itself does not announce stays
 * invisible: raw SQL, `clear()`, a write with listeners off, and the rows a
 * foreign-key action of the database changed.
 *
 * Listeners are called synchronously and never awaited, and what one throws
 * goes to its `onError`: capture never reaches into a write that committed.
 */

import { EventSubscriber } from 'typeorm';
import type {
  EntityMetadata,
  EntitySubscriberInterface,
  InsertEvent,
  ObjectLiteral,
  QueryRunner,
  RecoverEvent,
  RemoveEvent,
  SoftRemoveEvent,
  TransactionCommitEvent,
  TransactionRollbackEvent,
  TransactionStartEvent,
  UpdateEvent,
} from 'typeorm';

import { invalidation, keyScalars, type LiveChange, type LiveChangeOp } from './change-record.js';
import { serializePrimaryKey } from '../database/primary-key.js';

/** Receives the changes of one commit. Called synchronously and never awaited. */
export type LiveChangeListener = (changes: readonly LiveChange[]) => void;

/** What a capture listener is scoped to, and where its failures go. */
export interface ChangeCaptureOptions {
  /** The entity classes whose changes are reported, read at each commit. */
  readonly targets: () => ReadonlySet<unknown>;
  /** Receives what the listener throws. */
  readonly onError: (error: unknown) => void;
}

/** The capture of one data source. */
export interface ChangeCaptureHandle {
  /** The TypeORM subscriber class for the data source's `subscribers` option. */
  readonly subscriber: new () => EntitySubscriberInterface<ObjectLiteral>;
  /**
   * Report committed changes of `options.targets()` to `listener`, beside any
   * other. The result ends it.
   */
  listen(listener: LiveChangeListener, options: ChangeCaptureOptions): () => void;
  /** End every listener. */
  close(): void;
}

/** A captured write, kept until its transaction commits. */
export interface HeldChange {
  /** The entity class (or schema name) written. */
  readonly target: unknown;
  readonly change: LiveChange;
}

/**
 * Keeps `change`, which `queryRunner` wrote, with the transaction it was
 * written in. Returns `false` when there is none, so the write has committed.
 */
export type ChangeHold = (queryRunner: QueryRunner, change: HeldChange) => boolean;

interface CaptureListener {
  readonly listener: LiveChangeListener;
  readonly options: ChangeCaptureOptions;
}

/** The per-handle mutable state a capture subscriber closes over. */
interface CaptureState {
  readonly listeners: Set<CaptureListener>;
  hold: ChangeHold | undefined;
  /** Open frames per query runner, outermost first. */
  readonly frames: WeakMap<object, HeldChange[][]>;
}

const STATES = new WeakMap<ChangeCaptureHandle, CaptureState>();

/**
 * Build a change capture. Each call has a subscriber class, frames and
 * listeners of its own, so two data sources never share capture state.
 */
export function createChangeCapture(): ChangeCaptureHandle {
  const state: CaptureState = {
    listeners: new Set(),
    hold: undefined,
    frames: new WeakMap(),
  };

  @EventSubscriber()
  class LiveChangeCaptureSubscriber {
    afterTransactionStart(event: TransactionStartEvent): void {
      pushFrame(state, event.queryRunner);
    }

    // A query-builder insert has no entity id: its values may lack the key, or
    // hold one the statement's conflict clause replaced.
    afterInsert(event: InsertEvent<ObjectLiteral>): void {
      const row: ObjectLiteral | undefined =
        event.entityId === undefined ? undefined : event.entity;
      capture(state, event.queryRunner, 'upsert', event.metadata, row);
    }

    // The entity of an update is what the caller passed, and a query builder
    // passes its SET map; only a loaded row says which row was written.
    afterUpdate(event: UpdateEvent<ObjectLiteral>): void {
      capture(state, event.queryRunner, 'upsert', event.metadata, event.databaseEntity);
    }

    afterRemove(event: RemoveEvent<ObjectLiteral>): void {
      capture(state, event.queryRunner, 'delete', event.metadata, event.databaseEntity);
    }

    afterSoftRemove(event: SoftRemoveEvent<ObjectLiteral>): void {
      capture(state, event.queryRunner, 'upsert', event.metadata, event.databaseEntity);
    }

    afterRecover(event: RecoverEvent<ObjectLiteral>): void {
      capture(state, event.queryRunner, 'upsert', event.metadata, event.databaseEntity);
    }

    afterTransactionCommit(event: TransactionCommitEvent): void {
      commit(state, event.queryRunner);
    }

    afterTransactionRollback(event: TransactionRollbackEvent): void {
      rollback(state, event.queryRunner);
    }
  }

  const handle: ChangeCaptureHandle = {
    subscriber: LiveChangeCaptureSubscriber,
    listen(listener: LiveChangeListener, options: ChangeCaptureOptions): () => void {
      const entry: CaptureListener = { listener, options };
      state.listeners.add(entry);
      return () => {
        state.listeners.delete(entry);
      };
    },
    close(): void {
      state.listeners.clear();
    },
  };
  STATES.set(handle, state);
  return handle;
}

/**
 * Keep the writes `capture` sees with `hold` instead of by query runner. The
 * result reports the ones that committed, all those of one transaction
 * together; it never throws.
 */
export function holdChanges(
  capture: ChangeCaptureHandle,
  hold: ChangeHold,
): (committed: readonly unknown[]) => void {
  const state = STATES.get(capture);
  if (state === undefined) throw new TypeError('holdChanges takes a handle of createChangeCapture');
  state.hold = hold;
  return (committed) => {
    deliver(state, committed as readonly HeldChange[]);
  };
}

/**
 * Push an empty frame for a newly started transaction, also while nothing
 * listens: a listener that arrives in the middle of a transaction must not
 * take its later writes for committed ones.
 */
function pushFrame(state: CaptureState, queryRunner: object): void {
  if (state.hold !== undefined) {
    return;
  }
  const stack = state.frames.get(queryRunner) ?? [];
  stack.push([]);
  state.frames.set(queryRunner, stack);
}

/** Record a write with its transaction, or report it when it ran in none. */
function capture(
  state: CaptureState,
  queryRunner: QueryRunner,
  op: Exclude<LiveChangeOp, 'invalidate'>,
  metadata: EntityMetadata,
  row: ObjectLiteral | undefined,
): void {
  if (state.listeners.size === 0) {
    return;
  }
  const held: HeldChange = { target: metadata.target, change: changeOf(op, metadata, row) };
  if (state.hold !== undefined) {
    if (!state.hold(queryRunner, held)) {
      deliver(state, [held]);
    }
    return;
  }
  const top = state.frames.get(queryRunner)?.at(-1);
  if (top === undefined) {
    deliver(state, [held]);
    return;
  }
  top.push(held);
}

/** The record of a write to `row`, or an `invalidate` when its key is not known. */
function changeOf(
  op: Exclude<LiveChangeOp, 'invalidate'>,
  metadata: EntityMetadata,
  row: ObjectLiteral | undefined,
): LiveChange {
  const collection = metadata.tableName;
  if (row === undefined || row === null) {
    return invalidation(collection);
  }
  const values = metadata.primaryColumns.map((column): unknown => column.getEntityValue(row));
  // A date or binary key is not recorded: what its JSON form decodes to is the
  // driver's business here, and a key that finds no row would retract it.
  const key = values.some((value) => typeof value === 'object') ? undefined : keyScalars(values);
  return key === undefined ? invalidation(collection) : Object.freeze({ collection, op, key });
}

/** A savepoint's commit merges its frame into its parent; the outermost reports. */
function commit(state: CaptureState, queryRunner: object): void {
  const stack = state.frames.get(queryRunner);
  const top = stack?.pop();
  if (stack === undefined || top === undefined) {
    return;
  }
  const parent = stack.at(-1);
  if (parent !== undefined) {
    parent.push(...top);
    return;
  }
  state.frames.delete(queryRunner);
  deliver(state, top);
}

/** A rollback drops the top frame. */
function rollback(state: CaptureState, queryRunner: object): void {
  const stack = state.frames.get(queryRunner);
  if (stack === undefined) {
    return;
  }
  stack.pop();
  if (stack.length === 0) {
    state.frames.delete(queryRunner);
  }
}

/** Report the committed changes each listener is scoped to, coalesced. */
function deliver(state: CaptureState, committed: readonly HeldChange[]): void {
  if (committed.length === 0) {
    return;
  }
  for (const { listener, options } of [...state.listeners]) {
    try {
      const targets = options.targets();
      const changes = coalesce(committed.filter((held) => targets.has(held.target)));
      if (changes.length > 0) {
        listener(Object.freeze(changes));
      }
    } catch (error) {
      try {
        options.onError(error);
      } catch {
        // The reporter is the listener's own; one that throws has nowhere
        // further to go, and the write it reports on has committed.
      }
    }
  }
}

/**
 * The net changes of one commit, in first-write order: one record per row,
 * the last operation on it, and one `invalidate` for a collection that has
 * any.
 */
function coalesce(committed: readonly HeldChange[]): LiveChange[] {
  const invalidated = new Set(
    committed
      .filter(({ change }) => change.op === 'invalidate')
      .map(({ change }) => change.collection),
  );
  const changes = new Map<string, LiveChange>();
  for (const { change } of committed) {
    if (invalidated.has(change.collection)) {
      changes.set(change.collection, invalidation(change.collection));
    } else {
      const id = serializePrimaryKey(change.key ?? []);
      changes.set(`${change.collection}\u0000${id}`, change);
    }
  }
  return [...changes.values()];
}
