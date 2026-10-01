/**
 * The phases of a push, offline: the phase the planner gives each operation
 * (a NOT NULL addition split into a nullable add and a contract
 * `set_not_null`, a dropped column relaxed in expand before its contract
 * drop, an index on an existing table built online, a SQLite rebuild that
 * both loosens and removes split in two), and the executor over
 * a recording session: expand in one PostgreSQL transaction, then online,
 * then the data step, then contract; a release push holding contract work
 * back; the data step and contract skipped while expand or online work
 * waits; MariaDB's refusal of an online build deferred as
 * `online_unsupported` unless approved, and then built in its locking form;
 * ownership recorded before a MariaDB `CREATE TABLE`, and fresh owners'
 * baseline with the expand phase whatever else waits;
 * and the session's lock-timeout retries.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Conn, Dialect, QueryResult } from '../../src/engine/contract.js';
import { DatabaseError } from '../../src/engine/database-error.js';
import { column, defineTable, type TableState } from '../../src/model/index.js';
import { liveDefaultOf } from '../../src/schema/column-default.js';
import { declaredTables } from '../../src/schema/declared-tables.js';
import {
  executePhases,
  openSchemaSession,
  rebuildLoosens,
  removesOrTightens,
  waitsUnbounded,
  type PhaseRun,
  type SchemaSession,
} from '../../src/schema/phases/index.js';
import {
  planSchema,
  SchemaErrors,
  type LiveTable,
  type PlannedOperation,
  type SchemaPlan,
} from '../../src/schema/index.js';

const ItemsV1 = defineTable({
  table: 'ph_items',
  columns: { name: column.string(40), legacy: column.integer() },
});
const ItemsV2 = defineTable({
  table: 'ph_items',
  columns: { name: column.string(40), slug: column.string(40) },
  indexes: [{ columns: ['name'], name: 'ph_items_name' }],
});

function liveOf(table: TableState): LiveTable {
  return {
    name: table.name,
    columns: table.columns.map((declared) => ({
      name: declared.name,
      type: declared.type,
      nullable: declared.nullable,
      identity: declared.identity,
      ...(declared.collation === undefined ? {} : { collation: declared.collation }),
      ...(declared.default === undefined ? {} : { default: liveDefaultOf(declared.default) }),
    })),
    primaryKey: table.primaryKey,
    indexes: [],
    foreignKeys: [],
  };
}

function plan(dialect: Dialect): SchemaPlan {
  return planSchema({
    dialect,
    owners: [{ owner: 'app', tables: declaredTables([ItemsV2], dialect) }],
    live: { dialect, tables: declaredTables([ItemsV1], dialect).map(liveOf) },
    ownership: new Map([['ph_items', 'app']]),
  });
}

function kinds(operations: readonly PlannedOperation[]): string[] {
  return operations.map((op) => `${op.phase}:${op.operation.kind}`);
}

/** The ledger writes of a run whose test looks at something else. */
const unrecorded: Pick<PhaseRun, 'recordApplied' | 'recordRefused'> = {
  recordApplied: () => Promise.resolve(),
  recordRefused: () => Promise.resolve(),
};

const EMPTY: QueryResult = { rows: [], affectedRows: 0 } as unknown as QueryResult;

/** A session that records every statement, failing the ones `fail` rejects. */
function recordingSession(
  dialect: Dialect,
  fail: (sql: string) => unknown = () => undefined,
): SchemaSession & { readonly log: string[] } {
  const log: string[] = [];
  return {
    log,
    conn: { dialect } as unknown as Conn,
    dialect,
    verify: () => Promise.resolve(),
    run(sql) {
      const error = fail(sql);
      if (error !== undefined) return Promise.reject(error);
      log.push(sql);
      return Promise.resolve(EMPTY);
    },
    async transaction(fn) {
      log.push('BEGIN');
      const result = await fn();
      log.push('COMMIT');
      return result;
    },
    retrying: (fn) => fn(),
  };
}

function marks(log: readonly string[]): string[] {
  return log.map((sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'DATA') return sql;
    if (/SET NOT NULL|MODIFY COLUMN `slug`/.test(sql)) return 'set_not_null';
    if (/DROP COLUMN/.test(sql)) return 'drop_column';
    if (/INDEX/.test(sql)) return 'create_index';
    if (/ADD COLUMN/.test(sql)) return 'add_column';
    if (/legacy/.test(sql)) return 'relax_column';
    return sql;
  });
}

describe('operation phases', () => {
  it('splits a required column and a dropped one around the data step', () => {
    assert.deepEqual(kinds(plan('postgres').operations), [
      'expand:add_column',
      'expand:relax_column',
      'online:create_index',
      'contract:set_not_null',
      'contract:drop_column',
    ]);
    assert.deepEqual(kinds(plan('mariadb').operations), kinds(plan('postgres').operations));
    const ops = plan('postgres').operations;
    const relax = ops.find((op) => op.operation.kind === 'relax_column');
    const drop = ops.find((op) => op.operation.kind === 'drop_column');
    assert.equal(relax?.supersededBy, drop?.digest, 'the relax is skipped when its drop applies');
    assert.equal(relax?.classification, 'safe');
  });

  it('leaves a SQLite rebuild to contract, after the additions it can hold', () => {
    assert.deepEqual(kinds(plan('sqlite').operations), [
      'expand:add_column',
      'expand:create_index',
      'contract:rebuild_table',
    ]);
  });

  it('splits a SQLite rebuild that both loosens and removes', () => {
    const before = defineTable({
      table: 'ph_split',
      columns: {
        name: column.string(40),
        rank: column.integer({ default: 3 }),
        legacy: column.string(20),
        counted: column.integer({ default: 7 }),
        optional: column.integer({ nullable: true }),
        note: column.string(20, { nullable: true }),
      },
      indexes: [{ columns: ['legacy'], name: 'ph_split_legacy' }],
    });
    const after = defineTable({
      table: 'ph_split',
      columns: {
        name: column.string(40, { nullable: true }),
        rank: column.integer(),
        note: column.string(20),
        slug: column.string(40),
        seen: column.timestamp({ default: { now: true } }),
      },
    });
    const [base] = declaredTables([before], 'sqlite').map(liveOf);
    assert.ok(base !== undefined);
    const legacyIndex = {
      name: 'ph_split_legacy',
      columns: ['legacy'],
      unique: false,
      valid: true,
      partial: false,
      constraint: false,
    };
    const live: LiveTable = { ...base, indexes: [legacyIndex] };
    const { operations } = planSchema({
      dialect: 'sqlite',
      owners: [{ owner: 'app', tables: declaredTables([after], 'sqlite') }],
      live: { dialect: 'sqlite', tables: [live] },
      ownership: new Map([['ph_split', 'app']]),
    });
    assert.deepEqual(kinds(operations), ['expand:rebuild_table', 'contract:rebuild_table']);
    assert.deepEqual(
      operations.map((op) => op.classification),
      ['blocking', 'destructive'],
    );
    const [first, second] = operations.map((op) => op.operation);
    assert.ok(first?.kind === 'rebuild_table' && second?.kind === 'rebuild_table');
    assert.equal(removesOrTightens(first), false, 'the previous release loses nothing in expand');
    assert.equal(rebuildLoosens(second.table, second.from), false, 'contract only takes away');
    assert.deepEqual(operations[1]?.dependsOn, [operations[0]?.digest]);

    const between = new Map(first.table.columns.map((entry) => [entry.name, entry]));
    const shape = (name: string): [boolean | undefined, unknown] => [
      between.get(name)?.nullable,
      between.get(name)?.default,
    ];
    const value = (held: unknown): unknown => ({ kind: 'value', value: held });
    assert.deepEqual(shape('name'), [true, undefined], 'the loosening half applies');
    assert.deepEqual(shape('rank'), [false, value('3')], 'a default old inserts need stays');
    assert.deepEqual(shape('legacy'), [true, undefined], 'new inserts may leave it out');
    assert.deepEqual(shape('counted'), [false, value('7')]);
    assert.deepEqual(shape('optional'), [true, undefined]);
    assert.deepEqual(shape('note'), [true, undefined], 'not tightened yet');
    assert.deepEqual(shape('slug'), [true, undefined], 'old inserts leave it out');
    assert.equal(between.get('seen')?.nullable, false);
    assert.deepEqual(
      first.table.indexes.map((index) => index.name),
      ['ph_split_legacy'],
    );
  });

  it('keeps a SQLite rebuild it cannot split whole, known to take something away', () => {
    const before = defineTable({
      table: 'ph_whole',
      columns: { name: column.string(40), legacy: column.string(20) },
    });
    const after = defineTable({
      table: 'ph_whole',
      columns: { name: column.string(40, { nullable: true }) },
    });
    const [base] = declaredTables([before], 'sqlite').map(liveOf);
    assert.ok(base !== undefined);
    const live: LiveTable = {
      ...base,
      columns: base.columns.map((entry) =>
        entry.name === 'legacy'
          ? { ...entry, default: { kind: 'expression', sql: "lower('X')" } }
          : entry,
      ),
    };
    const { operations } = planSchema({
      dialect: 'sqlite',
      owners: [{ owner: 'app', tables: declaredTables([after], 'sqlite') }],
      live: { dialect: 'sqlite', tables: [live] },
      ownership: new Map([['ph_whole', 'app']]),
    });
    assert.deepEqual(kinds(operations), ['expand:rebuild_table']);
    assert.equal(operations[0]?.classification, 'destructive');
    assert.ok(removesOrTightens(operations[0].operation), 'a release push holds it back');
  });

  it('never drops a required column default unapproved', () => {
    const before = defineTable({
      table: 'ph_default',
      columns: { rank: column.integer({ default: 3 }), free: column.string(9, { default: 'x' }) },
    });
    const after = defineTable({
      table: 'ph_default',
      columns: { rank: column.integer(), free: column.string(9, { nullable: true }) },
    });
    for (const dialect of ['postgres', 'mariadb'] as const) {
      const [table] = declaredTables([before], dialect);
      assert.ok(table !== undefined);
      const { operations } = planSchema({
        dialect,
        owners: [{ owner: 'app', tables: declaredTables([after], dialect) }],
        live: { dialect, tables: [liveOf(table)] },
        ownership: new Map([['ph_default', 'app']]),
      });
      assert.deepEqual(
        operations.map((op) => [op.summary, op.phase, op.classification]),
        [
          ['alter column ph_default.free: drop not null, drop default', 'expand', 'safe'],
          ['alter column ph_default.rank: drop default', 'contract', 'blocking'],
        ],
        dialect,
      );
    }
  });

  it('runs a PostgreSQL concurrent build without a lock timeout', () => {
    assert.ok(waitsUnbounded('CREATE INDEX CONCURRENTLY "x" ON "t" ("a")', 'postgres'));
    assert.ok(waitsUnbounded('ALTER TABLE "t" VALIDATE CONSTRAINT "k"', 'postgres'));
    assert.ok(!waitsUnbounded('ALTER TABLE "t" ADD COLUMN "a" integer NULL', 'postgres'));
    assert.ok(!waitsUnbounded('CREATE INDEX CONCURRENTLY x ON t (a)', 'mariadb'));
  });
});

describe('executePhases', () => {
  const all = (): boolean => true;

  it('applies expand in one transaction, then online, data, contract', async () => {
    const session = recordingSession('postgres');
    const recorded: string[] = [];
    const outcome = await executePhases({
      session,
      plan: plan('postgres'),
      approved: all,
      recordApplied: (op) => {
        recorded.push(op.operation.kind);
        return Promise.resolve();
      },
      recordRefused: () => Promise.resolve(),
      runData: () => {
        session.log.push('DATA');
        return Promise.resolve();
      },
    });
    assert.deepEqual(marks(session.log), [
      'BEGIN',
      'add_column',
      'COMMIT',
      'create_index',
      'DATA',
      'set_not_null',
      'drop_column',
    ]);
    assert.deepEqual(outcome.deferred, []);
    assert.equal(outcome.dataRan, true);
    assert.ok(!recorded.includes('relax_column'), 'the superseded relax never runs');
  });

  it('holds contract work back in a release push and still runs the data step', async () => {
    const session = recordingSession('postgres');
    const outcome = await executePhases({
      session,
      plan: plan('postgres'),
      approved: all,
      held: (op) => (op.phase === 'contract' ? 'phase' : undefined),
      ...unrecorded,
      runData: () => {
        session.log.push('DATA');
        return Promise.resolve();
      },
    });
    assert.deepEqual(marks(session.log), [
      'BEGIN',
      'add_column',
      'relax_column',
      'COMMIT',
      'create_index',
      'DATA',
    ]);
    assert.deepEqual(
      outcome.deferred.map((op) => [op.operation.kind, op.reason]),
      [
        ['set_not_null', 'phase'],
        ['drop_column', 'phase'],
      ],
    );
  });

  it('runs neither the data step nor contract while expand or online work waits', async () => {
    const session = recordingSession('mariadb');
    const index = plan('mariadb').operations.find((op) => op.operation.kind === 'create_index');
    const outcome = await executePhases({
      session,
      plan: plan('mariadb'),
      approved: all,
      held: (op) => (op.digest === index?.digest ? 'not_permitted' : undefined),
      ...unrecorded,
      runData: () => {
        session.log.push('DATA');
        return Promise.resolve();
      },
    });
    assert.deepEqual(marks(session.log), ['add_column', 'relax_column']);
    assert.equal(outcome.dataRan, false);
    assert.deepEqual(
      outcome.deferred.map((op) => [op.operation.kind, op.reason]),
      [
        ['create_index', 'not_permitted'],
        ['set_not_null', 'dependency'],
        ['drop_column', 'dependency'],
      ],
    );
  });

  it('defers a MariaDB build the server refuses online, unless it was approved', async () => {
    const refusing = (sql: string): unknown =>
      sql.includes('LOCK=NONE')
        ? new DatabaseError('query_failed', { driverCode: '1846' })
        : undefined;
    const unapproved = recordingSession('mariadb', refusing);
    const index = plan('mariadb').operations.find((op) => op.operation.kind === 'create_index');
    const deferred = await executePhases({
      session: unapproved,
      plan: plan('mariadb'),
      approved: (digest) => digest !== index?.digest,
      ...unrecorded,
    });
    assert.deepEqual(
      deferred.deferred.map((op) => [op.operation.kind, op.reason, op.classification]),
      [
        ['create_index', 'online_unsupported', 'blocking'],
        ['set_not_null', 'dependency', 'blocking'],
        ['drop_column', 'dependency', 'destructive'],
      ],
    );

    const approved = recordingSession('mariadb', refusing);
    const outcome = await executePhases({
      session: approved,
      plan: plan('mariadb'),
      approved: all,
      ...unrecorded,
    });
    assert.deepEqual(outcome.deferred, []);
    assert.ok(
      approved.log.includes('CREATE INDEX `ph_items_name` ON `ph_items` (`name`)'),
      'the approved build runs in its locking form',
    );
  });

  const creation = (dialect: Dialect): SchemaPlan =>
    planSchema({
      dialect,
      owners: [{ owner: 'app', tables: declaredTables([ItemsV1], dialect) }],
      live: { dialect, tables: [] },
      ownership: new Map(),
    });

  /** Ledger writes that go to the session's log, to show where they run. */
  const ledger = (
    session: ReturnType<typeof recordingSession>,
  ): Pick<PhaseRun, 'recordApplied' | 'recordRefused'> => ({
    recordApplied: () => {
      session.log.push('OWN');
      return Promise.resolve();
    },
    recordRefused: () => {
      session.log.push('DISOWN');
      return Promise.resolve();
    },
  });

  it('owns a table before a CREATE TABLE that commits on its own', async () => {
    const session = recordingSession('mariadb');
    await executePhases({
      session,
      plan: creation('mariadb'),
      approved: all,
      ...ledger(session),
    });
    assert.equal(session.log[0], 'OWN', 'a push that stops after the statement left an owner');
    assert.match(session.log[1] ?? '', /^CREATE TABLE/);

    const atomic = recordingSession('postgres');
    await executePhases({
      session: atomic,
      plan: creation('postgres'),
      approved: all,
      ...ledger(atomic),
    });
    assert.deepEqual(
      atomic.log.map((entry) => entry.split(' ')[0]),
      ['BEGIN', 'CREATE', 'OWN', 'COMMIT'],
      'one transaction holds both',
    );
  });

  it('writes what must precede an operation before its statements', async () => {
    const order = async (dialect: Dialect, operations: SchemaPlan): Promise<string[]> => {
      const session = recordingSession(dialect);
      await executePhases({
        session,
        plan: operations,
        approved: all,
        ...ledger(session),
        recordBefore: () => {
          session.log.push('BEFORE');
          return Promise.resolve();
        },
      });
      return session.log.map((entry) => entry.split(' ')[0] as string);
    };
    assert.deepEqual(await order('mariadb', creation('mariadb')), [
      'BEFORE',
      'OWN',
      'CREATE',
      'OWN',
    ]);
    assert.deepEqual(await order('postgres', creation('postgres')), [
      'BEGIN',
      'BEFORE',
      'CREATE',
      'OWN',
      'COMMIT',
    ]);
    for (const dialect of ['mariadb', 'postgres', 'sqlite'] as const) {
      const entries = await order(dialect, plan(dialect));
      const before = entries.filter((entry) => entry === 'BEFORE').length;
      assert.equal(before, entries.filter((entry) => entry === 'OWN').length, dialect);
      assert.ok(entries.indexOf('BEFORE') < entries.indexOf('ALTER'), dialect);
    }
  });

  it('takes the ownership back when the server refused the table, not when the session died', async () => {
    const refusing = recordingSession('mariadb', (sql) =>
      sql.startsWith('CREATE TABLE')
        ? new DatabaseError('query_failed', { driverCode: '1050' })
        : undefined,
    );
    const plan = creation('mariadb');
    await assert.rejects(
      executePhases({ session: refusing, plan, approved: all, ...ledger(refusing) }),
      (error: unknown) => error instanceof DatabaseError && error.driverCode === '1050',
    );
    assert.deepEqual(refusing.log, ['OWN', 'DISOWN']);

    let dead = false;
    const dying = recordingSession('mariadb', (sql) => {
      dead = sql.startsWith('CREATE TABLE');
      return dead ? new DatabaseError('connection_failed') : undefined;
    });
    const session: SchemaSession = {
      ...dying,
      verify: () =>
        dead ? Promise.reject(new DatabaseError('connection_failed')) : Promise.resolve(),
    };
    await assert.rejects(executePhases({ session, plan, approved: all, ...ledger(dying) }));
    assert.deepEqual(dying.log, ['OWN'], 'the table may exist, so it keeps its owner');
  });

  it('records the baseline with expand, whatever else waits', async () => {
    const run = async (dialect: Dialect): Promise<string[]> => {
      const session = recordingSession(dialect);
      const index = plan(dialect).operations.find((op) => op.operation.kind === 'create_index');
      const outcome = await executePhases({
        session,
        plan: plan(dialect),
        approved: all,
        held: (op) => (op.digest === index?.digest ? 'approval' : undefined),
        ...unrecorded,
        baseline: () => {
          session.log.push('BASELINE');
          return Promise.resolve();
        },
      });
      assert.equal(outcome.dataRan, false);
      return session.log.slice(0, 2).map((entry) => entry.split(' ')[0] as string);
    };
    assert.deepEqual(await run('mariadb'), ['BASELINE', 'ALTER']);
    assert.deepEqual(await run('sqlite'), ['BASELINE', 'ALTER']);
    assert.deepEqual(await run('postgres'), ['BEGIN', 'BASELINE'], 'in the expand transaction');
  });

  it('rethrows any other failure', async () => {
    const session = recordingSession('postgres', (sql) =>
      sql.startsWith('CREATE INDEX')
        ? new DatabaseError('query_failed', { driverCode: '1846' })
        : undefined,
    );
    await assert.rejects(
      executePhases({
        session,
        plan: plan('postgres'),
        approved: all,
        ...unrecorded,
      }),
      (error: unknown) => error instanceof DatabaseError,
    );
  });
});

describe('openSchemaSession', () => {
  /** A connection whose DDL hits the lock timeout `failures` times. */
  function contended(dialect: Dialect, failures: number): { conn: Conn; log: string[] } {
    const log: string[] = [];
    let left = failures;
    const conn = {
      dialect,
      query(sql: string) {
        log.push(sql);
        if (sql.startsWith('ALTER') && left > 0) {
          left -= 1;
          return Promise.reject(new DatabaseError('lock_timeout'));
        }
        return Promise.resolve(EMPTY);
      },
    } as unknown as Conn;
    return { conn, log };
  }

  it('bounds a DDL wait, retries it, then fails with schema.ddl_lock_timeout', async () => {
    const recovering = contended('postgres', 1);
    const session = openSchemaSession(recovering.conn, () => Promise.resolve(), {
      lockTimeoutMs: 250,
      lockRetries: 1,
    });
    await session.retrying(() => session.run('ALTER TABLE "t" ADD COLUMN "a" integer'), 't');
    assert.deepEqual(recovering.log, [
      "SET lock_timeout = '250ms'",
      'ALTER TABLE "t" ADD COLUMN "a" integer',
      'ALTER TABLE "t" ADD COLUMN "a" integer',
    ]);

    const stuck = contended('postgres', 5);
    const failing = openSchemaSession(stuck.conn, () => Promise.resolve(), {
      lockTimeoutMs: 250,
      lockRetries: 1,
    });
    await assert.rejects(
      failing.retrying(() => failing.run('ALTER TABLE "t" ADD COLUMN "a" integer'), 't'),
      (error: unknown) => SchemaErrors.is(error, 'ddl_lock_timeout') && error.context.table === 't',
    );
  });
});
