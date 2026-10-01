/**
 * Live subscribers over app models (`@jsails/database`) on every driver, with
 * no timer anywhere: a row write reaches them by its key, a bulk
 * `updateAll`/`deleteAll`, a soft delete made of one, and an upsert of many
 * rows reach them as one reload, and a rolled-back write not at all. Capturing
 * costs a write no statement.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import { z } from 'zod';

import { ApplicationRecord, insertAll, query, runWithTenant, transaction } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';
import {
  countStatements,
  createTestDataSource,
  matrixTestDatabase,
  type TestDataSource,
} from '@jsails/database/testing';
import {
  createPublicationRegistry,
  definePublication,
  type LiveChange,
  type LiveServerMessage,
} from 'jsails/live';
import { serializePrimaryKey } from 'jsails/plugin-sdk';
import { waitFor } from 'jsails/testing';

import {
  collectMessages,
  messageMatching,
  startService,
  WAIT_MS,
  type RunningService,
} from './fixtures.js';

class Task extends ApplicationRecord {
  declare id: number;
  declare title: string;
  declare state: string;
  declare deletedAt: Date | null;
}
defineModel(Task, {
  table: 'lc_tasks',
  columns: {
    title: column.string(80),
    state: column.string(20),
    deletedAt: column.timestamp({ nullable: true }),
  },
});

/** A key of two columns, one of which has no JSON form of its own. */
class Seat extends ApplicationRecord {
  declare row: string;
  declare number: bigint;
  declare holder: string;
}
defineModel(Seat, {
  table: 'lc_seats',
  columns: { row: column.string(8), number: column.bigint(), holder: column.string(80) },
  primaryKey: ['row', 'number'],
});

/** Columns JSON has no form for of its own. */
class Meter extends ApplicationRecord {
  declare id: number;
  declare name: string;
  declare reading: bigint | null;
  declare raw: Uint8Array | null;
}
defineModel(Meter, {
  table: 'lc_meters',
  columns: {
    name: column.string(40),
    reading: column.bigint({ nullable: true }),
    raw: column.binary(16, { nullable: true }),
  },
});

class Draft extends ApplicationRecord {
  declare id: number;
  declare title: string;
}
defineModel(Draft, { table: 'lc_drafts', columns: { title: column.string(80) } });

class Note extends ApplicationRecord {
  declare id: number;
  declare org: string;
  declare title: string;
}
defineModel(Note, {
  table: 'lc_notes',
  columns: { org: column.string(20), title: column.string(80) },
  tenant: 'org',
});

type Change = Extract<LiveServerMessage, { type: 'change' }>;
type Snapshot = Extract<LiveServerMessage, { type: 'snapshot' }>;

const snapshots = (messages: readonly LiveServerMessage[]): Snapshot[] =>
  messages.filter((message): message is Snapshot => message.type === 'snapshot');
const changes = (messages: readonly LiveServerMessage[]): Change[] =>
  messages.filter((message): message is Change => message.type === 'change');

describe('live subscribers of app models', () => {
  let dataSource: TestDataSource;

  before(async () => {
    dataSource = await createTestDataSource([Task, Seat, Meter, Draft, Note], {
      database: matrixTestDatabase(),
    });
  });
  after(() => dataSource.close());
  beforeEach(async () => {
    for (const model of [Task, Seat, Meter, Draft]) await query(model).deleteAll();
  });

  /** A live service over `dataSource` publishing the models, and what it was fed. */
  async function live(
    t: TestContext,
  ): Promise<RunningService & { readonly fed: (readonly LiveChange[])[] }> {
    const registry = createPublicationRegistry();
    registry.register(
      definePublication({
        name: 'tasks',
        collection: 'tasks',
        model: Task,
        fields: ['id', 'title', 'state'],
        params: z.object({}),
        authorize: () => true,
        query: () =>
          query(Task).where({ deletedAt: null, state: 'open' }).orderBy({ column: 'id' }),
      }),
    );
    registry.register(
      definePublication({
        name: 'seats',
        collection: 'seats',
        model: Seat,
        params: z.object({}),
        authorize: () => true,
        query: () => query(Seat),
        project: (seat: Seat) => ({
          id: serializePrimaryKey([seat.row, String(seat.number)]),
          holder: seat.holder,
        }),
      }),
    );
    registry.register(
      definePublication({
        name: 'meters',
        collection: 'meters',
        model: Meter,
        fields: ['id', 'name', 'reading', 'raw'],
        params: z.object({}),
        authorize: () => true,
        query: () => query(Meter).orderBy({ column: 'id' }),
      }),
    );
    registry.register(
      definePublication({
        name: 'notes',
        collection: 'notes',
        model: Note,
        fields: ['id'],
        params: z.object({}),
        authorize: () => true,
        query: () => query(Note),
      }),
    );
    registry.register(
      definePublication({
        name: 'first-tasks',
        collection: 'tasks',
        model: Task,
        fields: ['id'],
        params: z.object({}),
        authorize: () => true,
        query: () => query(Task).limit(3),
      }),
    );
    registry.register(
      definePublication({
        name: 'drafts-as-tasks',
        collection: 'tasks',
        model: Task,
        fields: ['id'],
        params: z.object({}),
        authorize: () => true,
        query: () => query(Draft),
      }),
    );
    const running = await startService({ registry, database: dataSource });
    t.after(() => running.stop());
    const fed: (readonly LiveChange[])[] = [];
    running.feed.subscribe(
      (batch) => fed.push(batch),
      () => assert.fail('no gap'),
    );
    return { ...running, fed };
  }

  async function subscribe(
    { service }: RunningService,
    publication: string,
  ): Promise<LiveServerMessage[]> {
    const { messages, sink } = collectMessages();
    await service.subscribe({ publication, params: {} }, sink);
    return messages;
  }

  /** The titles of the newest snapshot once there are `count` snapshots. */
  async function reloaded(
    messages: readonly LiveServerMessage[],
    count: number,
  ): Promise<readonly unknown[]> {
    await waitFor(() => snapshots(messages).length >= count, {
      timeoutMs: WAIT_MS,
      label: `${count} snapshots`,
    });
    return snapshots(messages)[count - 1]?.rows.map((row) => row['title']) ?? [];
  }

  it('reaches subscribers by key for row writes, and only once they commit', async (t) => {
    const running = await live(t);
    const messages = await subscribe(running, 'tasks');
    const task = await Task.create({ title: 'first', state: 'open' });
    await messageMatching(messages, (m) => m.type === 'change' && m.row?.['title'] === 'first');

    await assert.rejects(
      transaction(dataSource, async () => {
        await Task.create({ title: 'never', state: 'open' });
        await query(Task).updateAll({ state: 'done' });
        throw new Error('roll back');
      }),
      /roll back/,
    );
    task.state = 'done';
    await task.save();
    const removed = await messageMatching(messages, (m) => m.type === 'change' && m.row === null);
    assert.equal((removed as Change).id, String(task.id));

    assert.deepEqual(running.fed, [
      [{ collection: 'lc_tasks', op: 'upsert', key: [task.id] }],
      [{ collection: 'lc_tasks', op: 'upsert', key: [task.id] }],
    ]);
    assert.equal(snapshots(messages).length, 1);
  });

  it('converges after a bulk update, a soft delete and a bulk delete', async (t) => {
    const titles = ['a', 'b', 'c', 'd'];
    for (const title of titles) await Task.create({ title, state: 'open' });
    const running = await live(t);
    const messages = await subscribe(running, 'tasks');
    assert.deepEqual(await reloaded(messages, 1), titles);

    await query(Task).where({ title: 'a' }).updateAll({ state: 'done' });
    assert.deepEqual(await reloaded(messages, 2), ['b', 'c', 'd']);

    await query(Task).where({ title: 'b' }).updateAll({ deletedAt: new Date() });
    assert.deepEqual(await reloaded(messages, 3), ['c', 'd']);

    await query(Task).where({ title: 'c' }).deleteAll();
    assert.deepEqual(await reloaded(messages, 4), ['d']);

    await insertAll(Task, [
      { title: 'e', state: 'open' },
      { title: 'f', state: 'open' },
    ]);
    await waitFor(
      () => {
        const held = new Set(
          snapshots(messages)
            .at(-1)
            ?.rows.map((row) => row['title']),
        );
        for (const change of changes(messages)) held.add(change.row?.['title']);
        return held.has('e') && held.has('f');
      },
      { timeoutMs: WAIT_MS, label: 'the inserted rows' },
    );
    const bulk = running.fed.slice(0, 3);
    assert.deepEqual(
      bulk,
      [1, 2, 3].map(() => [{ collection: 'lc_tasks', op: 'invalidate' }]),
    );
  });

  it('finds a row again by a composite key with a bigint', async (t) => {
    const running = await live(t);
    const messages = await subscribe(running, 'seats');
    const seat = await Seat.create({ row: 'A', number: 9007199254740993n, holder: 'ada' });
    const id = serializePrimaryKey(['A', '9007199254740993']);
    const inserted = await messageMatching(messages, (m) => m.type === 'change');
    assert.deepEqual((inserted as Change).row, { id, holder: 'ada' });
    assert.deepEqual(running.fed[0], [
      { collection: 'lc_seats', op: 'upsert', key: ['A', '9007199254740993'] },
    ]);
    await seat.destroy();
    const removed = await messageMatching(messages, (m) => m.type === 'change' && m.row === null);
    assert.equal((removed as Change).id, id);
  });

  it('sends a bigint and bytes of its fields as their decimal string and base64', async (t) => {
    const running = await live(t);
    const messages = await subscribe(running, 'meters');
    const meter = await Meter.create({
      name: 'big',
      reading: 9007199254740993n,
      raw: new Uint8Array([1, 2, 3]),
    });
    const expected = { id: meter.id, name: 'big', reading: '9007199254740993', raw: 'AQID' };
    const inserted = await messageMatching(messages, (m) => m.type === 'change');
    assert.deepEqual((inserted as Change).row, expected);
    const late = await subscribe(running, 'meters');
    assert.deepEqual(snapshots(late)[0]?.rows, [expected]);
    // What every transport does with them.
    for (const message of [...messages, ...late])
      assert.doesNotThrow(() => JSON.stringify(message));
  });

  it('costs a write no statement, published or not', async (t) => {
    const write = {
      published: () => Task.create({ title: 'counted', state: 'open' }),
      'published, in bulk': () => query(Task).updateAll({ state: 'done' }),
      unpublished: () => Draft.create({ title: 'counted' }),
      'unpublished, in bulk': () => query(Draft).updateAll({ title: 'x' }),
    };
    const alone = new Map<string, number>();
    for (const [name, run] of Object.entries(write)) {
      alone.set(name, (await countStatements(dataSource, run)).count);
    }
    const running = await live(t);
    for (const [name, run] of Object.entries(write)) {
      assert.equal((await countStatements(dataSource, run)).count, alone.get(name), name);
    }
    // Nobody subscribed, so what was published was all there was to do.
    assert.deepEqual(
      running.fed.map((batch) => batch.map(({ collection, op }) => `${collection} ${op}`)),
      [['lc_tasks upsert'], ['lc_tasks invalidate']],
    );
  });

  it('refuses a query it cannot follow', async (t) => {
    const running = await live(t);
    const codes: Readonly<Record<string, string>> = {
      'first-tasks': 'unsupported_publication_shape',
      'drafts-as-tasks': 'publication_model_mismatch',
      notes: 'unsupported_tenant_scope',
    };
    for (const [publication, code] of Object.entries(codes)) {
      const messages = await runWithTenant('acme', () => subscribe(running, publication));
      assert.deepEqual(
        messages.map((m) => (m.type === 'error' ? m.code : m.type)),
        [code],
        publication,
      );
    }
  });
});
