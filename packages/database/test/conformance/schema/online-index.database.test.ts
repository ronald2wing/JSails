/**
 * Online index builds on PostgreSQL (the suite is skipped on the other
 * drivers):
 *
 * - a push that adds an index to a live table builds it with `CREATE INDEX
 *   CONCURRENTLY`: while the build waits for an older open transaction, a
 *   concurrent writer inserts under a short lock timeout and is not blocked;
 * - a concurrent unique build interrupted by duplicate rows leaves an
 *   invalid index, which the next push detects, drops and rebuilds.
 *
 * Nothing here waits a fixed time: the test watches `pg_stat_activity` for
 * the build's wait and orders every step after an observed event, the
 * push's own end among them, so a build that is not concurrent fails the test
 * with the push's outcome.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createEngine, type DatabaseConfig, type Engine } from '../../../src/engine/index.js';
import { column, defineTable, type ModelTarget } from '../../../src/model/index.js';
import {
  introspect,
  pushSchema,
  type LiveIndex,
  type PushReport,
} from '../../../src/schema/index.js';
import { forEachDriver, lastInFirstOut } from '../../../src/testing/index.js';
import { exec, matrixEngineConfig } from '../engine/fixtures/matrix-engine.js';

const EventsV1 = defineTable({ table: 'onl_events', columns: { kind: column.string(20) } });
const EventsV2 = defineTable({
  table: 'onl_events',
  columns: { kind: column.string(20) },
  indexes: [{ columns: ['kind'], name: 'onl_events_kind' }],
});
const CodesV1 = defineTable({ table: 'onl_codes', columns: { code: column.string(20) } });
const CodesV2 = defineTable({
  table: 'onl_codes',
  columns: { code: column.string(20) },
  indexes: [{ columns: ['code'], unique: true, name: 'onl_codes_code' }],
});

/** How often the test looks at `pg_stat_activity` while it waits for an event. */
const POLL_MS = 20;

type Lifecycle = Parameters<typeof matrixEngineConfig>[0];

async function freshDatabase(t: Lifecycle): Promise<{ config: DatabaseConfig; engine: Engine }> {
  const ordered = lastInFirstOut(t);
  const config = await matrixEngineConfig(ordered);
  const engine = await createEngine(config);
  ordered.after(() => engine.close());
  return { config, engine };
}

function push(
  config: DatabaseConfig,
  models: readonly ModelTarget[],
  approve: readonly string[] | 'all' = [],
): Promise<PushReport> {
  return pushSchema({ config, models }, { approve, environment: 'development' });
}

async function indexes(engine: Engine, table: string): Promise<readonly LiveIndex[]> {
  const conn = await engine.lease();
  try {
    const live = await introspect(conn, engine.dialect, [table]);
    return live.tables[0]?.indexes ?? [];
  } finally {
    await conn.release();
  }
}

/** Whether a concurrent build on this database is waiting for a lock. */
async function buildWaiting(engine: Engine): Promise<boolean> {
  const conn = await engine.lease();
  try {
    const { rows } = await conn.query(
      `SELECT 1 AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE 'CREATE INDEX CONCURRENTLY%'`,
    );
    return rows.length > 0;
  } finally {
    await conn.release();
  }
}

forEachDriver(
  'online index builds',
  () => {
    it('builds an index without blocking a concurrent writer', async (t) => {
      const { config, engine } = await freshDatabase(t);
      await push(config, [EventsV1]);
      await exec(engine, "INSERT INTO onl_events (kind) VALUES ('before')");

      // An open writing transaction the concurrent build must wait out.
      const older = await engine.begin();
      let committed = false;
      t.after(async () => {
        if (!committed) await older.release();
      });
      await older.query("INSERT INTO onl_events (kind) VALUES ('older')");

      const pushing = push(config, [EventsV2]).then(
        (report) => ({ report }),
        (error: unknown) => ({ error }),
      );
      // A push that settles while the older transaction is open never waited
      // in a concurrent build: its outcome says what it did instead.
      let settled: Awaited<typeof pushing> | undefined;
      const watched = pushing.then((outcome) => (settled = outcome));
      while (!(await buildWaiting(engine))) {
        if (settled !== undefined) {
          if ('error' in settled) throw settled.error;
          assert.fail('the push finished without waiting in a concurrent build');
        }
        await Promise.race([watched, delay(POLL_MS)]);
      }

      const writer = await engine.lease();
      try {
        await writer.query("SET lock_timeout = '5s'");
        await writer.query("INSERT INTO onl_events (kind) VALUES ('during')");
      } finally {
        await writer.query('RESET lock_timeout');
        await writer.release();
      }
      assert.ok(await buildWaiting(engine), 'the writer finished while the build still waited');

      await older.commit();
      committed = true;
      const outcome = await pushing;
      assert.ok('report' in outcome, 'the push succeeds');
      assert.deepEqual(
        outcome.report.applied.map((op) => [op.operation.kind, op.phase]),
        [['create_index', 'online']],
      );
      assert.ok(outcome.report.applied[0]?.statements.some((sql) => sql.includes('CONCURRENTLY')));
      const built = (await indexes(engine, 'onl_events')).find(
        (index) => index.name === 'onl_events_kind',
      );
      assert.equal(built?.valid, true);
      const conn = await engine.lease();
      try {
        const { rows } = await conn.query('SELECT kind FROM onl_events ORDER BY kind');
        assert.deepEqual(
          rows.map((row) => row.kind),
          ['before', 'during', 'older'],
        );
      } finally {
        await conn.release();
      }
    });

    it('rebuilds a unique index an interrupted concurrent build left invalid', async (t) => {
      const { config, engine } = await freshDatabase(t);
      await push(config, [CodesV1]);
      await exec(
        engine,
        "INSERT INTO onl_codes (code) VALUES ('a')",
        "INSERT INTO onl_codes (code) VALUES ('a')",
        "INSERT INTO onl_codes (code) VALUES ('b')",
      );

      await assert.rejects(push(config, [CodesV2], 'all'), 'duplicate rows fail the build');
      const left = (await indexes(engine, 'onl_codes')).find(
        (index) => index.name === 'onl_codes_code',
      );
      assert.equal(left?.valid, false, 'the failed build left an invalid index');

      await exec(
        engine,
        "DELETE FROM onl_codes WHERE id = (SELECT MAX(id) FROM onl_codes WHERE code = 'a')",
      );
      const report = await push(config, [CodesV2], 'all');
      assert.equal(report.complete, true);
      const replaced = report.applied.find((op) => op.operation.kind === 'create_index');
      assert.ok(replaced?.operation.kind === 'create_index');
      assert.equal(replaced.operation.replaces?.valid, false, 'the invalid index was detected');
      assert.deepEqual(
        (await indexes(engine, 'onl_codes')).map((index) => [
          index.name,
          index.unique,
          index.valid,
        ]),
        [['onl_codes_code', true, true]],
        'rebuilt under its name, with no replacement left behind',
      );
    });
  },
  { drivers: ['postgres'] },
);
