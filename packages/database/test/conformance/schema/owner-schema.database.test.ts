/**
 * Plugin owners and the managed-mode owner schema, on the run's driver:
 *
 * - a push that lists the application's plugins reports the table of a
 *   plugin no longer listed as orphaned, never drops it without its digest,
 *   drops it with one and then forgets the owner;
 * - `applyOwnerSchema` and `removeOwnerSchema` refuse without the kernel's
 *   authority (`schema.locked_mode`), whatever object stands in for it;
 * - with it, `applyOwnerSchema` creates and extends one plugin owner's
 *   tables, never applies destructive work, never adopts a table nobody owns
 *   and never touches another owner's table; its tables are never orphaned
 *   by a locked push; `removeOwnerSchema` drops them only by their digests
 *   from `planOwnerRemoval`;
 * - on MariaDB, whose `CREATE TABLE` commits on its own, a managed apply that
 *   died right after one is finished by the next apply.
 *
 * The authority comes from the kernel module that mints it: only the plugin
 * resolver may import that function in shipped code, and a test stands in
 * for it here.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { SchemaAuthority } from 'jsails/kernel';

import type { QueryResult } from '../../../src/engine/contract.js';
import { DatabaseError } from '../../../src/engine/database-error.js';
import {
  createEngine,
  type Conn,
  type DatabaseConfig,
  type Engine,
} from '../../../src/engine/index.js';
import { column, defineTable } from '../../../src/model/index.js';
import { declaredTables } from '../../../src/schema/declared-tables.js';
import {
  applyOwnerSchema,
  introspect,
  planOwnerRemoval,
  planOwnerSchema,
  pushSchema,
  readMeta,
  removeOwnerSchema,
  SchemaErrors,
} from '../../../src/schema/index.js';
import { pushOnSession } from '../../../src/schema/push-schema.js';
import { forEachDriver, lastInFirstOut } from '../../../src/testing/index.js';
import { exec, matrixEngineConfig } from '../engine/fixtures/matrix-engine.js';

const AppNotes = defineTable({ table: 'own_notes', columns: { body: column.string(80) } });
const PollsV1 = defineTable({ table: 'own_polls', columns: { question: column.string(80) } });
const PollsV2 = defineTable({
  table: 'own_polls',
  columns: { question: column.string(80), closesAt: column.timestamp({ nullable: true }) },
  indexes: [{ columns: ['question'], name: 'own_polls_question' }],
});
const Votes = defineTable({ table: 'own_votes', columns: { choice: column.integer() } });
const Claimed = defineTable({ table: 'own_notes', columns: { body: column.string(80) } });
const HandMade = defineTable({ table: 'own_hand_made', columns: { note: column.string(20) } });

type Lifecycle = Parameters<typeof matrixEngineConfig>[0];

async function freshDatabase(t: Lifecycle): Promise<{ config: DatabaseConfig; engine: Engine }> {
  const ordered = lastInFirstOut(t);
  const config = await matrixEngineConfig(ordered);
  const engine = await createEngine(config);
  ordered.after(() => engine.close());
  return { config, engine };
}

async function mintedAuthority(): Promise<SchemaAuthority> {
  const module = (await import(
    new URL('./activation/schema-authority.js', import.meta.resolve('jsails/kernel')).href
  )) as { mintSchemaAuthority(): SchemaAuthority };
  return module.mintSchemaAuthority();
}

async function tableNames(engine: Engine): Promise<string[]> {
  const conn = await engine.lease();
  try {
    return (await introspect(conn, engine.dialect)).tables.map((table) => table.name);
  } finally {
    await conn.release();
  }
}

async function meta(engine: Engine, key: string): Promise<string | undefined> {
  const conn = await engine.lease();
  try {
    return await readMeta(conn, engine.dialect, key);
  } finally {
    await conn.release();
  }
}

forEachDriver('plugin owners', () => {
  it("reports a removed plugin's table orphaned and drops it only by its digest", async (t) => {
    const { config, engine } = await freshDatabase(t);
    const plugin = { owner: 'plugin:polls', models: [PollsV1] };
    const both = await pushSchema(
      { config, models: [AppNotes], plugins: [plugin] },
      { environment: 'development' },
    );
    assert.deepEqual(
      both.owners.map((state) => [state.owner, state.complete]),
      [
        ['app', true],
        ['plugin:polls', true],
      ],
    );

    const removed = await pushSchema(
      { config, models: [AppNotes], plugins: [] },
      { approve: 'all', environment: 'development' },
    );
    assert.deepEqual(removed.orphaned, [{ table: 'own_polls', owner: 'plugin:polls' }]);
    assert.ok((await tableNames(engine)).includes('own_polls'), 'approve-all is not its digest');
    const drop = removed.deferred.find((op) => op.operation.kind === 'drop_orphaned_table');
    assert.ok(drop !== undefined);
    assert.equal(drop.classification, 'destructive');
    assert.equal(removed.serving, true, 'an orphaned table does not hold the app back');

    const dropped = await pushSchema(
      { config, models: [AppNotes], plugins: [] },
      { approve: [drop.digest], environment: 'production' },
    );
    assert.deepEqual(
      dropped.applied.map((op) => op.operation.kind),
      ['drop_orphaned_table'],
    );
    assert.ok(!(await tableNames(engine)).includes('own_polls'));
    assert.equal(await meta(engine, 'digest:plugin:polls'), undefined, 'the owner is forgotten');
    const after = await pushSchema(
      { config, models: [AppNotes], plugins: [] },
      { environment: 'production' },
    );
    assert.deepEqual(after.orphaned, []);
  });

  it('refuses the owner schema entry points without the kernel authority', async (t) => {
    const { config } = await freshDatabase(t);
    for (const authority of [undefined, null, {}, Object.freeze(Object.create(null) as object)]) {
      await assert.rejects(
        applyOwnerSchema(
          { config },
          { owner: 'plugin:polls', models: [PollsV1] },
          authority as unknown as SchemaAuthority,
        ),
        (error: unknown) => SchemaErrors.is(error, 'locked_mode'),
      );
      await assert.rejects(
        removeOwnerSchema(
          { config },
          { owner: 'plugin:polls', approve: [] },
          authority as unknown as SchemaAuthority,
        ),
        (error: unknown) => SchemaErrors.is(error, 'locked_mode'),
      );
    }
  });

  it("applies one plugin owner's schema without destructive work or another owner's table", async (t) => {
    const { config, engine } = await freshDatabase(t);
    const authority = await mintedAuthority();
    await pushSchema({ config, models: [AppNotes] }, { environment: 'development' });
    await exec(engine, 'CREATE TABLE own_hand_made (id INTEGER PRIMARY KEY, note VARCHAR(20))');

    for (const owner of ['app', 'notes', 'plugin:']) {
      await assert.rejects(
        applyOwnerSchema({ config }, { owner, models: [PollsV1] }, authority),
        (error: unknown) => SchemaErrors.is(error, 'invalid_options'),
        owner,
      );
    }

    const created = await applyOwnerSchema(
      { config },
      { owner: 'plugin:polls', models: [PollsV1, Votes] },
      authority,
    );
    assert.equal(created.complete, true);
    assert.deepEqual(
      created.applied.map((op) => [op.owner, op.operation.kind]),
      [
        ['plugin:polls', 'create_table'],
        ['plugin:polls', 'create_table'],
      ],
    );
    assert.equal(await meta(engine, 'managed:plugin:polls'), '1');

    const plan = await planOwnerSchema({ config }, { owner: 'plugin:polls', models: [PollsV2] });
    const extended = await applyOwnerSchema(
      { config },
      { owner: 'plugin:polls', models: [PollsV2] },
      authority,
    );
    assert.ok(extended.applied.every((op) => op.classification !== 'destructive'));
    assert.ok(extended.applied.every((op) => op.phase !== 'contract'));
    assert.deepEqual(
      extended.deferred.map((op) => [op.operation.kind, op.reason]),
      [['drop_table', 'not_permitted']],
      'the table the plugin no longer declares stays',
    );
    assert.deepEqual(
      extended.applied.map((op) => op.digest).sort(),
      plan.operations
        .filter((op) => op.operation.kind !== 'drop_table')
        .map((op) => op.digest)
        .sort(),
    );
    assert.ok((await tableNames(engine)).includes('own_votes'));

    await assert.rejects(
      applyOwnerSchema(
        { config },
        { owner: 'plugin:polls', models: [PollsV2, Claimed] },
        authority,
      ),
      (error: unknown) => SchemaErrors.is(error, 'owned_by_another'),
    );
    await assert.rejects(
      applyOwnerSchema(
        { config },
        { owner: 'plugin:polls', models: [PollsV2, HandMade] },
        authority,
      ),
      (error: unknown) => SchemaErrors.is(error, 'table_exists'),
    );

    const locked = await pushSchema(
      { config, models: [AppNotes], plugins: [] },
      { environment: 'production' },
    );
    assert.deepEqual(locked.orphaned, [], "a managed plugin's tables are not orphaned");
    assert.equal(locked.complete, true);
  });

  it("removes a managed plugin's tables only by their digests", async (t) => {
    const { config, engine } = await freshDatabase(t);
    const authority = await mintedAuthority();
    await applyOwnerSchema(
      { config },
      { owner: 'plugin:polls', models: [PollsV1, Votes] },
      authority,
    );

    const unconfirmed = await removeOwnerSchema(
      { config },
      { owner: 'plugin:polls', approve: [] },
      authority,
    );
    assert.deepEqual(unconfirmed.applied, []);
    assert.ok((await tableNames(engine)).includes('own_polls'));

    const plan = await planOwnerRemoval({ config }, 'plugin:polls');
    assert.deepEqual(
      plan.operations.map((op) => [op.operation.kind, op.classification]),
      [
        ['drop_table', 'destructive'],
        ['drop_table', 'destructive'],
      ],
    );
    const removed = await removeOwnerSchema(
      { config },
      { owner: 'plugin:polls', approve: plan.operations.map((op) => op.digest) },
      authority,
    );
    assert.equal(removed.complete, true);
    const names = await tableNames(engine);
    assert.ok(!names.includes('own_polls') && !names.includes('own_votes'));
    assert.equal(await meta(engine, 'managed:plugin:polls'), undefined);
    assert.equal(await meta(engine, 'digest:plugin:polls'), undefined);
  });
});

/** `conn` until it ran a statement `last` accepts, after which every statement fails. */
function dyingAfter(conn: Conn, last: (sql: string) => boolean): Conn {
  let dead = false;
  return new Proxy(conn, {
    get(target, property) {
      if (property !== 'query') return Reflect.get(target, property, target) as unknown;
      return async (...args: Parameters<Conn['query']>): Promise<QueryResult> => {
        if (dead) throw new DatabaseError('connection_failed');
        const result = await target.query(...args);
        dead = last(args[0]);
        return result;
      };
    },
  });
}

forEachDriver(
  'an interrupted managed apply',
  () => {
    it('is finished by the next apply', async (t) => {
      const { config, engine } = await freshDatabase(t);
      const authority = await mintedAuthority();
      const conn = await engine.lease();
      try {
        await assert.rejects(
          pushOnSession(
            dyingAfter(conn, (sql) => sql.startsWith('CREATE TABLE `own_polls`')),
            declaredTables([PollsV1, Votes], 'mariadb'),
            { owner: 'plugin:polls' },
          ),
          (error: unknown) => error instanceof DatabaseError,
        );
      } finally {
        // The session the push lost still holds its lock.
        await conn.query('DO RELEASE_ALL_LOCKS()');
        await conn.release();
      }
      assert.ok((await tableNames(engine)).includes('own_polls'));

      const retried = await applyOwnerSchema(
        { config },
        { owner: 'plugin:polls', models: [PollsV1, Votes] },
        authority,
      );
      assert.equal(retried.complete, true);
      assert.deepEqual(
        retried.applied.map((op) => [op.operation.kind, op.summary]),
        [['create_table', 'create table own_votes']],
      );
    });
  },
  { drivers: ['mariadb'] },
);
