/**
 * `pushSchema(source, options)`: reconcile the database with the declared
 * schema of every owner a source names, under the schema lock, phase by
 * phase, and report what was applied, what waits and why, and which data
 * migrations ran.
 *
 * Every step runs on one dedicated connection (`migrationUrl ?? url`):
 *
 * 1. Take the lock. On PostgreSQL and MariaDB a session advisory lock named
 *    from the server-reported database, verified before every later step; on
 *    SQLite one `BEGIN IMMEDIATE` transaction with foreign keys off (a table
 *    rebuild must not cascade), which is the lock, and is checked with
 *    `foreign_key_check` before it commits.
 * 2. In the `test` environment, run the test-database guard.
 * 3. Create the ledger tables if missing, read ownership and the owners'
 *    recorded digests, introspect, plan. The plan is computed inside the
 *    lock, so two pushes never apply the same plan twice.
 * 4. Refuse the whole push if an approved digest matches no operation
 *    (`schema.stale_approval`): the approval was for a state that is gone.
 * 5. Run the phases (`phases/execute-phases.ts`): expand, online, the data
 *    migrations (`data-migrations.ts`), contract. A release push
 *    (`phases: 'release'`) holds back every contract operation, and a SQLite
 *    rebuild that removes or tightens anything in whatever phase it is, so it
 *    is safe to run while the previous release still serves. When it applied
 *    something and deferred something, plan once more: an operation's digest
 *    covers the state of its table, which the applied work may have changed,
 *    and what the report says to approve is what the next push accepts.
 * 6. Record newly seen unmanaged tables, the encrypted columns' records
 *    (`encryption/encryption-continuity.ts`, whose rename rule also runs
 *    after step 3's plan, and which records a column before the operation
 *    that encrypts it), and per owner the digest of its declared schema:
 *    `expanded:<owner>` once the code it declares can serve (nothing waits
 *    but contract work that code can live without), `digest:<owner>` once
 *    nothing does. An orphaned owner whose last table was dropped leaves no
 *    trace.
 *
 * Approving everything (`approve: 'all'`) is accepted only in `development`
 * and `test`, and never covers the drop of an orphaned table, which only its
 * own digest approves.
 *
 * The test harness pushes through {@link pushTestSchema}, which adds one
 * step between 3's introspection and its plan: the harness's own, on the
 * push's connection, after the guard and under the lock. A managed plugin's
 * schema goes through `owner-schema.ts`, which runs the same steps for one
 * owner with expand and online only.
 */

import {
  assertSealedContinuity,
  recordBeforeApply,
  recordSealedColumns,
  withdrawRecords,
  type SealedOperation,
} from '../encryption/encryption-continuity.js';
import { readEncryptionLedger } from '../encryption/encryption-ledger.js';
import { isDatabaseError } from '../engine/database-error.js';
import type { Conn, Dialect, Engine, TransactionConn } from '../engine/contract.js';
import type { TableState } from '../model/index.js';
import {
  baselineMigrations,
  freshOwners,
  runDataStep,
  type DataMigrationRef,
  type DataStepReport,
  type OwnerMigrations,
} from './data-migrations.js';
import { introspect } from './introspect.js';
import {
  blocksServing,
  executePhases,
  openSchemaSession,
  removesOrTightens,
  type DeferredOperation,
  type LockPolicy,
  type SchemaSession,
} from './phases/index.js';
import type { SchemaState } from './schema-state.js';
import { SchemaErrors } from './schema-errors.js';
import {
  bootstrapLedger,
  deleteMeta,
  digestKey,
  expandedKey,
  forgetDataMigrations,
  managedKey,
  readMetaKeys,
  readMetaValues,
  readOwnership,
  recordOwnership,
  removeOwnership,
  unmanagedKey,
  writeMeta,
} from './schema-ledger.js';
import {
  planSchema,
  type DeferralReason,
  type OrphanedTable,
  type PlannedOperation,
  type SchemaPlan,
} from './schema-plan.js';
import { acquireSchemaLock } from './session-lock.js';
import {
  checkOwner,
  checkSource,
  declaredOf,
  openSchemaEngine,
  type CheckedOwner,
  type SchemaSource,
} from './schema-source.js';
import { assertTestDatabase, connectedDatabase } from './test-guard.js';

export type { DeferredOperation } from './phases/index.js';

const ORIGIN = 'schema';
const DEFAULT_WAIT_SECONDS = 60;
const MAX_WAIT_SECONDS = 86_400;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const MAX_LOCK_TIMEOUT_MS = 600_000;
const DEFAULT_LOCK_RETRIES = 3;
const MAX_LOCK_RETRIES = 10;
const DIGEST = /^[0-9a-f]{16}$/;
const ENVIRONMENT = /^[a-z][a-z0-9_-]{0,63}$/;
/** Environments where `approve: 'all'` is accepted. */
const APPROVE_ALL_ENVIRONMENTS: ReadonlySet<string> = new Set(['development', 'test']);

/**
 * Which phases a push runs: every one, or all but contract (a release step).
 * @public
 */
export type PushPhases = 'all' | 'release';

/** Options of {@link pushSchema}. */
export interface PushSchemaOptions {
  /**
   * The blocking and destructive operations to apply, by digest (from a plan
   * of `diffSchema` or an earlier push), or `'all'` in development and test.
   */
  readonly approve?: readonly string[] | 'all';
  /** The environment the push runs in. Default `production`, the strictest. */
  readonly environment?: string;
  /** How long to wait for another push's lock, in seconds. Default 60. */
  readonly waitLockSeconds?: number;
  /** The owner of the source's `models` and `dataMigrations`. Default `app`. */
  readonly owner?: string;
  /**
   * `'release'` runs expand, online and the data migrations, and holds every
   * contract operation back: the push a deploy runs before the new release
   * serves. Default `'all'`.
   */
  readonly phases?: PushPhases;
  /** How long a DDL statement may wait for a table lock, in milliseconds. Default 5000. */
  readonly lockTimeoutMs?: number;
  /** How many times a step that hit the lock timeout is retried. Default 3. */
  readonly lockRetries?: number;
}

/**
 * One owner's outcome.
 * @public
 */
export interface OwnerPushState {
  readonly owner: string;
  /** Nothing of this owner waits: its declared schema is wholly in place. */
  readonly complete: boolean;
  /** Nothing of this owner waits that the code it declares needs: that code can serve. */
  readonly serving: boolean;
  /** The digest of its declared schema, recorded once it serves. */
  readonly digest?: string;
}

/** What a push did. */
export interface PushReport {
  readonly dialect: Dialect;
  readonly phases: PushPhases;
  /** The primary owner (the source's `models`). */
  readonly owner: string;
  readonly owners: readonly OwnerPushState[];
  readonly applied: readonly PlannedOperation[];
  readonly deferred: readonly DeferredOperation[];
  readonly dataMigrations: DataStepReport;
  /** Unmanaged tables seen for the first time; each is reported once. */
  readonly unmanaged: readonly string[];
  /** Tables whose owner is no longer declared; each waits for its drop to be approved. */
  readonly orphaned: readonly OrphanedTable[];
  /** Whether nothing was deferred, so the database holds the declared schema. */
  readonly complete: boolean;
  /** Whether nothing the declared code needs was deferred, so that code can serve. */
  readonly serving: boolean;
  /** The primary owner's declared digest, recorded when its schema is complete. */
  readonly digest?: string;
}

/** What the test harness's step inside a push ({@link pushTestSchema}) works with. */
export interface TestPushStep {
  /** The push's own connection, holding the schema lock (on SQLite, inside its transaction). */
  readonly conn: Conn;
  readonly dialect: Dialect;
  /** The owner the push manages. */
  readonly owner: string;
  readonly declared: readonly TableState[];
  /** The live schema the plan is computed from, read after the guard passed. */
  readonly live: SchemaState;
  /** Table ownership from the ledger. */
  readonly ownership: ReadonlyMap<string, string>;
  /** Throw `schema.pooled_connection` unless the lock still holds; call before each statement. */
  verify(): Promise<void>;
}

/** The test harness's step inside a push; it may change rows, never the schema. */
export type TestPushStepRunner = (step: TestPushStep) => Promise<void>;

/**
 * A managed plugin's push (`owner-schema.ts`), for one owner: `apply` runs
 * expand and online only, refuses to adopt an unowned table and never applies
 * destructive work; `remove` drops the owner's tables by their digests and,
 * once none is left, forgets the owner.
 */
export interface ManagedPush {
  readonly mode: 'apply' | 'remove';
}

/** Resolved push settings. */
export interface PushSettings {
  readonly approve: ReadonlySet<string> | 'all';
  readonly environment: string;
  readonly waitLockSeconds: number;
  readonly owner: string;
  readonly phases: PushPhases;
  readonly lock: LockPolicy;
  /** Set only by {@link pushTestSchema}, whose environment is always `test`. */
  readonly beforePlan?: TestPushStepRunner;
  /** Set only by `owner-schema.ts`. */
  readonly managed?: ManagedPush;
}

function boundedNumber(
  value: unknown,
  fallback: number,
  max: number,
  field: string,
  integer: boolean,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== 'number' ||
    !Number.isFinite(resolved) ||
    resolved < 0 ||
    resolved > max ||
    (integer && !Number.isInteger(resolved))
  ) {
    throw new SchemaErrors.Error('invalid_options', { field });
  }
  return resolved;
}

/** Check push options before any connection opens. */
export function pushSettings(options: PushSchemaOptions): PushSettings {
  if (options === null || typeof options !== 'object') {
    throw new SchemaErrors.Error('invalid_options', { field: 'options' });
  }
  const environment = options.environment ?? 'production';
  if (typeof environment !== 'string' || !ENVIRONMENT.test(environment)) {
    throw new SchemaErrors.Error('invalid_options', { field: 'environment' });
  }
  const waitLockSeconds = boundedNumber(
    options.waitLockSeconds,
    DEFAULT_WAIT_SECONDS,
    MAX_WAIT_SECONDS,
    'waitLockSeconds',
    false,
  );
  const lockTimeoutMs = boundedNumber(
    options.lockTimeoutMs,
    DEFAULT_LOCK_TIMEOUT_MS,
    MAX_LOCK_TIMEOUT_MS,
    'lockTimeoutMs',
    true,
  );
  if (lockTimeoutMs < 1)
    throw new SchemaErrors.Error('invalid_options', { field: 'lockTimeoutMs' });
  const lockRetries = boundedNumber(
    options.lockRetries,
    DEFAULT_LOCK_RETRIES,
    MAX_LOCK_RETRIES,
    'lockRetries',
    true,
  );
  const phases = options.phases ?? 'all';
  if (phases !== 'all' && phases !== 'release') {
    throw new SchemaErrors.Error('invalid_options', { field: 'phases' });
  }
  const approve = options.approve ?? [];
  if (approve === 'all') {
    if (!APPROVE_ALL_ENVIRONMENTS.has(environment)) {
      throw new SchemaErrors.Error('approve_all_refused', { environment });
    }
  } else if (!Array.isArray(approve) || !approve.every((digest) => DIGEST.test(String(digest)))) {
    throw new SchemaErrors.Error('invalid_options', { field: 'approve' });
  }
  return Object.freeze({
    approve: approve === 'all' ? 'all' : new Set(approve),
    environment,
    waitLockSeconds,
    owner: checkOwner(options.owner),
    phases,
    lock: Object.freeze({ lockTimeoutMs, lockRetries }),
  });
}

/** One push's connection, the dialect it speaks, and how to prove the lock still holds. */
interface PushConnection {
  readonly conn: Conn;
  readonly dialect: Dialect;
  readonly verify: () => Promise<void>;
}

async function recordApplied(session: SchemaSession, op: PlannedOperation): Promise<void> {
  const { conn, dialect } = session;
  const operation = op.operation;
  switch (operation.kind) {
    case 'create_table':
      await recordOwnership(conn, dialect, operation.table.name, op.owner);
      break;
    case 'adopt_table':
      await recordOwnership(conn, dialect, operation.table, op.owner);
      break;
    case 'drop_table':
    case 'drop_orphaned_table':
    case 'forget_table':
      await removeOwnership(conn, dialect, operation.table);
      break;
    default:
      break;
  }
}

/** Rows of rebuilt SQLite tables whose foreign keys point nowhere fail the push. */
async function checkRebuiltForeignKeys(
  conn: Conn,
  applied: readonly PlannedOperation[],
): Promise<void> {
  for (const op of applied) {
    if (op.operation.kind !== 'rebuild_table') continue;
    const table = op.operation.table.name;
    const { rows } = await conn.query(
      'SELECT 1 AS broken FROM pragma_foreign_key_check(?) LIMIT 1',
      [table],
      { origin: ORIGIN },
    );
    if (rows.length > 0) throw new SchemaErrors.Error('foreign_key_check', { table });
  }
}

function heldBy(settings: PushSettings): (op: PlannedOperation) => DeferralReason | undefined {
  const applying = settings.managed?.mode === 'apply';
  return (op) => {
    if (applying && op.classification === 'destructive') return 'not_permitted';
    if (settings.phases !== 'release' && !applying) return undefined;
    return op.phase === 'contract' || removesOrTightens(op.operation) ? 'phase' : undefined;
  };
}

function operationTable({ operation }: PlannedOperation): string {
  return typeof operation.table === 'string' ? operation.table : operation.table.name;
}

/** What names `op` whatever the state of its table: its kind, table and member. */
function operationName(op: PlannedOperation): string {
  const { operation, phase } = op;
  let member = '';
  if ('column' in operation) {
    member = typeof operation.column === 'string' ? operation.column : operation.column.name;
  } else if ('index' in operation) {
    member = operation.index.name;
  } else if ('foreignKey' in operation) {
    member =
      typeof operation.foreignKey === 'string' ? operation.foreignKey : operation.foreignKey.name;
  }
  return [phase, operation.kind, operationTable(op), member].join('\u0000');
}

/**
 * The deferred operations as `plan`, computed after the push applied the
 * rest, has them: each keeps why it waits and takes the digests the next push
 * knows it by.
 */
function refreshDeferred(
  deferred: readonly DeferredOperation[],
  plan: SchemaPlan,
): readonly DeferredOperation[] {
  const current = new Map(plan.operations.map((op) => [operationName(op), op]));
  return Object.freeze(
    deferred.map((op) => {
      const { classification, reason } = op;
      const next = current.get(operationName(op));
      return next === undefined ? op : Object.freeze({ ...next, classification, reason });
    }),
  );
}

function ownerStates(
  plan: SchemaPlan,
  deferred: readonly DeferredOperation[],
  data: DataStepReport,
  records: boolean,
): OwnerPushState[] {
  return plan.owners.map(({ owner, declaredDigest }) => {
    const waiting = deferred.filter((op) => op.owner === owner);
    const pending = data.pending.some((ref) => ref.owner === owner);
    const serving = !pending && !waiting.some((op) => blocksServing(op));
    const complete = serving && waiting.length === 0;
    return Object.freeze({
      owner,
      complete,
      serving,
      ...(serving && records ? { digest: declaredDigest } : {}),
    });
  });
}

/** Forget every trace of the `owners` that own no table any more. */
async function forgetGoneOwners(
  connection: PushConnection,
  owners: ReadonlySet<string>,
): Promise<void> {
  if (owners.size === 0) return;
  const { conn, dialect, verify } = connection;
  await verify();
  const remaining = new Set((await readOwnership(conn, dialect)).values());
  for (const owner of owners) {
    if (remaining.has(owner)) continue;
    await verify();
    await deleteMeta(conn, dialect, digestKey(owner));
    await deleteMeta(conn, dialect, expandedKey(owner));
    await deleteMeta(conn, dialect, managedKey(owner));
    await forgetDataMigrations(conn, dialect, owner);
  }
}

async function reconcile(
  connection: PushConnection,
  owners: readonly CheckedOwner[],
  complete: boolean,
  settings: PushSettings,
): Promise<PushReport> {
  const { conn, dialect, verify } = connection;
  if (settings.environment === 'test') {
    await verify();
    await assertTestDatabase(conn);
  }
  await verify();
  await bootstrapLedger(conn, dialect);
  await verify();
  const ownership = await readOwnership(conn, dialect);
  const reported = await readMetaKeys(conn, dialect, 'unmanaged:');
  const managed = new Set(
    [...(await readMetaKeys(conn, dialect, 'managed:'))].map((key) => key.slice('managed:'.length)),
  );
  const digests = await readMetaValues(
    conn,
    dialect,
    owners.flatMap(({ owner }) => [digestKey(owner), expandedKey(owner)]),
  );
  const live = await introspect(conn, dialect);
  const primary = owners[0] as CheckedOwner;
  if (settings.beforePlan !== undefined) {
    await settings.beforePlan(
      Object.freeze({
        conn,
        dialect,
        owner: primary.owner,
        declared: primary.tables,
        live,
        ownership,
        verify,
      }),
    );
  }
  const planFrom = (state: SchemaState, owned: ReadonlyMap<string, string>): SchemaPlan =>
    planSchema({
      dialect,
      owners: owners.map(({ owner, tables }) => ({ owner, tables })),
      live: state,
      ownership: owned,
      complete,
      managed,
      refuseAdoption: settings.managed?.mode === 'apply',
    });
  const plan = planFrom(live, ownership);
  const declared = declaredOf(owners);
  await verify();
  const sealed = await readEncryptionLedger(conn, dialect);
  await assertSealedContinuity(conn, dialect, declared, live, sealed);

  if (settings.approve !== 'all') {
    const planned = new Set(plan.operations.map((op) => op.digest));
    for (const digest of settings.approve) {
      if (!planned.has(digest)) throw new SchemaErrors.Error('stale_approval', { digest });
    }
  }

  const { approve } = settings;
  // Approving everything never drops an orphaned table: its data belonged to
  // a plugin the code no longer declares, so only its own digest drops it.
  const orphanDrops = new Set(
    plan.operations
      .filter((op) => op.operation.kind === 'drop_orphaned_table')
      .map((op) => op.digest),
  );
  const session = openSchemaSession(conn, verify, settings.lock);
  const sealing = ({ operation }: PlannedOperation): SealedOperation => ({
    conn,
    dialect,
    operation,
    ledger: sealed,
    verify,
  });
  const migrations: OwnerMigrations[] = owners.map(({ owner, migrations: list }) => ({
    owner,
    migrations: list,
  }));
  const fresh = freshOwners(plan, ownership, digests);
  const starting = migrations.filter(
    (entry) => entry.migrations.length > 0 && fresh.has(entry.owner),
  );
  let baselined: readonly DataMigrationRef[] = Object.freeze([]);
  let step: Pick<DataStepReport, 'ran' | 'pending'> | undefined;
  const outcome = await executePhases({
    session,
    plan,
    approved: (digest) => (approve === 'all' ? !orphanDrops.has(digest) : approve.has(digest)),
    held: heldBy(settings),
    recordBefore: (op) => recordBeforeApply(sealing(op)),
    recordApplied: (op) => recordApplied(session, op),
    recordRefused: async (op) => {
      await removeOwnership(conn, dialect, operationTable(op));
      await withdrawRecords(sealing(op));
    },
    ...(starting.length === 0
      ? {}
      : {
          baseline: async () => {
            baselined = await baselineMigrations(session, starting);
          },
        }),
    // A managed plugin's path runs no plugin code, so no data migrations.
    ...(settings.managed === undefined
      ? {
          runData: async () => {
            step = await runDataStep(session, migrations, { run: true });
          },
        }
      : {}),
  });
  step ??= await runDataStep(session, migrations, { run: false });
  const data: DataStepReport = Object.freeze({ ...step, baselined });
  let { deferred } = outcome;
  if (deferred.length > 0 && outcome.applied.length > 0) {
    await verify();
    const owned = await readOwnership(conn, dialect);
    deferred = refreshDeferred(deferred, planFrom(await introspect(conn, dialect), owned));
  }
  if (dialect === 'sqlite') await checkRebuiltForeignKeys(conn, outcome.applied);
  await recordSealedColumns({ conn, dialect, declared, ledger: sealed, verify });
  const removing = settings.managed?.mode === 'remove';
  // An undeclared owner whose last table this push dropped or forgot, and a
  // managed owner being removed, leave no trace.
  const declaredOwners = new Set(plan.owners.map((entry) => entry.owner));
  await forgetGoneOwners(
    connection,
    new Set([
      ...outcome.applied.map((op) => op.owner).filter((owner) => !declaredOwners.has(owner)),
      ...(removing ? [primary.owner] : []),
    ]),
  );

  const unmanaged = plan.unmanaged.filter((table) => !reported.has(unmanagedKey(table)));
  for (const table of unmanaged) {
    await verify();
    await writeMeta(conn, dialect, unmanagedKey(table), '1');
  }
  const states = ownerStates(plan, deferred, data, !removing);
  for (const state of states) {
    if (state.digest === undefined) continue;
    await verify();
    await writeMeta(conn, dialect, expandedKey(state.owner), state.digest);
    if (state.complete) await writeMeta(conn, dialect, digestKey(state.owner), state.digest);
    if (settings.managed !== undefined) {
      await writeMeta(conn, dialect, managedKey(state.owner), '1');
    }
  }
  const primaryState = states[0] as OwnerPushState;
  const allComplete = deferred.length === 0 && data.pending.length === 0;
  return Object.freeze({
    dialect,
    phases: settings.phases,
    owner: primaryState.owner,
    owners: Object.freeze(states),
    applied: outcome.applied,
    deferred,
    dataMigrations: data,
    unmanaged: Object.freeze(unmanaged),
    orphaned: plan.orphaned,
    complete: allComplete,
    serving: states.every((state) => state.serving),
    ...(primaryState.complete && primaryState.digest !== undefined
      ? { digest: primaryState.digest }
      : {}),
  });
}

/**
 * Push over an open PostgreSQL or MariaDB session: take and verify the lock
 * on `conn`, reconcile, release. `conn` must be one server session for the
 * whole call; a connection that is not (a transaction-mode pooler) fails
 * with `schema.pooled_connection` before any change.
 */
export async function pushOnSession(
  conn: Conn,
  declared: readonly TableState[],
  options: PushSchemaOptions = {},
): Promise<PushReport> {
  const settings = pushSettings(options);
  return await pushOnServerSession(
    conn,
    [{ owner: settings.owner, tables: declared, migrations: [] }],
    false,
    settings,
  );
}

async function pushOnServerSession(
  conn: Conn,
  owners: readonly CheckedOwner[],
  complete: boolean,
  settings: PushSettings,
): Promise<PushReport> {
  const dialect = conn.dialect;
  if (dialect === 'sqlite') throw new SchemaErrors.Error('invalid_source', { field: 'conn' });
  if (dialect === 'mariadb') {
    // DDL literals double quotes and nothing else (see column-default.ts).
    await conn.query(
      "SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')",
      [],
      { origin: ORIGIN },
    );
  }
  const database = await connectedDatabase(conn);
  const lock = await acquireSchemaLock(conn, dialect, database, settings.waitLockSeconds);
  try {
    return await reconcile({ conn, dialect, verify: lock.verify }, owners, complete, settings);
  } finally {
    // A session that died took its lock with it; a failed release has
    // nothing left to free, and must not hide the push's own outcome.
    await lock.release().catch(() => undefined);
  }
}

async function pushSqlite(
  engine: Engine,
  owners: readonly CheckedOwner[],
  complete: boolean,
  settings: PushSettings,
): Promise<PushReport> {
  // foreign_keys cannot change inside a transaction; this engine is the
  // push's own, so no other statement runs on its writer.
  const setup = await engine.lease();
  try {
    await setup.query('PRAGMA foreign_keys = OFF', [], { origin: ORIGIN });
  } finally {
    await setup.release();
  }
  let transaction: TransactionConn;
  try {
    transaction = await engine.begin();
  } catch (error) {
    if (isDatabaseError(error, 'busy'))
      throw new SchemaErrors.Error('lock_timeout', {}, { cause: error });
    throw error;
  }
  let committed = false;
  try {
    const report = await reconcile(
      { conn: transaction, dialect: 'sqlite', verify: () => Promise.resolve() },
      owners,
      complete,
      settings,
    );
    await transaction.commit();
    committed = true;
    return report;
  } finally {
    if (!committed) await transaction.release();
  }
}

/**
 * Reconcile the database of `source` with every owner it declares. See the
 * module header for the steps; the report lists what applied, what is
 * deferred and why, the data migrations, and whether the schema now serves
 * the declared code and is complete.
 */
export async function pushSchema(
  source: SchemaSource,
  options: PushSchemaOptions = {},
): Promise<PushReport> {
  return await runPush(source, pushSettings(options));
}

/**
 * `pushSchema` in the `test` environment, with the test harness's
 * `beforePlan` run inside the push: after the test-database guard passed
 * under the schema lock, and before the plan is computed from the live
 * schema the step is handed. The harness empties a kept test database
 * there, so rows an earlier run left behind can never block a change the
 * plan makes (a required column, a unique index, a foreign key), and only a
 * database the guard accepted is ever emptied. The step changes rows only:
 * the plan is computed from the schema read before it ran.
 */
export async function pushTestSchema(
  source: SchemaSource,
  options: Omit<PushSchemaOptions, 'environment'>,
  beforePlan: TestPushStepRunner,
): Promise<PushReport> {
  if (options === null || typeof options !== 'object') {
    throw new SchemaErrors.Error('invalid_options', { field: 'options' });
  }
  if (typeof beforePlan !== 'function') {
    throw new SchemaErrors.Error('invalid_options', { field: 'beforePlan' });
  }
  return await runPush(
    source,
    Object.freeze({ ...pushSettings({ ...options, environment: 'test' }), beforePlan }),
  );
}

/** Run a push with resolved settings: `pushSchema`, the test harness and the managed path. */
export async function runPush(source: SchemaSource, settings: PushSettings): Promise<PushReport> {
  const { config, owners, complete } = checkSource(source, settings.owner);
  const engine = await openSchemaEngine(
    config.dialect === 'sqlite'
      ? Object.freeze({ ...config, busyTimeoutMs: settings.waitLockSeconds * 1000 })
      : config,
  );
  try {
    if (engine.dialect === 'sqlite') return await pushSqlite(engine, owners, complete, settings);
    const conn = await engine.lease();
    try {
      return await pushOnServerSession(conn, owners, complete, settings);
    } finally {
      await conn.release();
    }
  } finally {
    await engine.close();
  }
}
