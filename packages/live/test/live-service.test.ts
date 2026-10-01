/**
 * Tests for the live service, the composition point of the live layer, against
 * a real on-disk sql.js database of TypeORM entities and a memory change feed
 * behind the pipeline the plugin builds (capture, appender, feed):
 *
 * - a snapshot, then a change per committed insert, update and delete;
 * - a change committing during the snapshot query is delivered after it,
 *   without stalling other subscribers;
 * - what arrives while a driver is busy is handled once, by its next turn;
 * - membership is per row, and a row that never matched is never mentioned;
 * - an invalidate, a gap and dropped changes make the subscribers concerned
 *   reload, one query at a time per driver, with no timer involved;
 * - a failed delivery is reported and ends in a reload;
 * - a sink that throws ends its own subscription, and nobody else misses
 *   anything for it;
 * - row caps, authorization, projections and query shapes gate a subscription;
 * - fan-out reaches every subscription and is isolated by identity.
 *
 * The app models' side of the same behaviour is `convergence.database.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { BaseEntity, Column, DeleteDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { z } from 'zod';

import {
  currentTenantId,
  qEq,
  query,
  runWithTenant,
  tenantScoped,
  type JsailsDataSource,
} from 'jsails/database';
import {
  createPublicationRegistry,
  definePublication,
  type LiveChange,
  type LiveServerMessage,
  type PublicationDefinition,
} from 'jsails/live';
import { isRegistryError } from 'jsails/errors';
import { waitFor as waitForCondition } from 'jsails/testing';

import { LiveFeedErrors } from '../src/live-errors.js';
import type { LiveServiceOptions } from '../src/live-service.js';
import {
  collectMessages,
  createItemDataSource,
  createSynchronizedDataSource,
  defineItemEntity,
  ITEM_FIELDS,
  messageMatching,
  startService,
  WAIT_MS,
  type ItemEntity,
  type ItemRecord,
  type RunningService,
} from './fixtures.js';

const TABLE = 'ls_items';

type ItemDefinition = PublicationDefinition<Record<string, unknown>, ItemRecord>;
type Change = Extract<LiveServerMessage, { type: 'change' }>;
type Snapshot = Extract<LiveServerMessage, { type: 'snapshot' }>;

const changesOf = (messages: readonly LiveServerMessage[]): Change[] =>
  messages.filter((message): message is Change => message.type === 'change');
const snapshotsOf = (messages: readonly LiveServerMessage[]): Snapshot[] =>
  messages.filter((message): message is Snapshot => message.type === 'snapshot');
const namesOf = (snapshot: Snapshot | undefined): unknown[] =>
  (snapshot?.rows ?? []).map((row) => row['name']);
const rowName = (message: LiveServerMessage): unknown =>
  message.type === 'change' ? message.row?.['name'] : undefined;

interface Stack extends RunningService {
  readonly Item: ItemEntity;
  readonly dataSource: JsailsDataSource;
}

/** A started service publishing `ls.items` over a fresh item table. */
async function open(
  t: TestContext,
  define: (Item: ItemEntity) => Partial<ItemDefinition> = () => ({}),
  service: Partial<LiveServiceOptions> = {},
): Promise<Stack> {
  const Item = defineItemEntity(TABLE);
  const dataSource = await createItemDataSource(Item);
  const registry = createPublicationRegistry();
  registry.register(
    definePublication<Record<string, unknown>, ItemRecord>({
      name: 'ls.items',
      collection: 'items',
      model: Item,
      fields: ITEM_FIELDS,
      params: z.record(z.string(), z.unknown()),
      authorize: () => true,
      query: () => query<ItemRecord>(Item).orderBy('id', 'ASC'),
      ...define(Item),
    }),
  );
  const running = await startService({ registry, entities: dataSource, service });
  t.after(async () => {
    await running.stop();
    await dataSource.destroy();
  });
  return { ...running, Item, dataSource };
}

interface Subscriber {
  readonly messages: LiveServerMessage[];
  resnapshot(): void;
  close(): Promise<void>;
}

async function subscribe(
  { service }: Pick<RunningService, 'service'>,
  params: Record<string, unknown> = {},
  user: { readonly id: string } | null = null,
): Promise<Subscriber> {
  const { messages, sink } = collectMessages();
  const handle = await service.subscribe({ publication: 'ls.items', params, user }, sink);
  return { messages, resnapshot: () => handle.resnapshot(), close: () => handle.close() };
}

function codeOf(messages: readonly LiveServerMessage[]): string | undefined {
  const [first] = messages;
  return first?.type === 'error' ? first.code : first?.type;
}

/** A promise and its resolver. */
function gate(): { readonly opened: Promise<void>; open(): void } {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * Run `before` in place of every query-builder read while the test runs; it
 * calls the real one. Reads of the fan-out and of the entities' own saves both
 * come through here.
 */
function interceptReads(
  t: TestContext,
  Item: ItemEntity,
  before: (read: () => Promise<unknown[]>) => Promise<unknown[]>,
): void {
  const prototype = Object.getPrototypeOf(query(Item).builder) as {
    getMany: (this: unknown) => Promise<unknown[]>;
  };
  const real = prototype.getMany;
  prototype.getMany = function (this: unknown) {
    return before(() => real.call(this));
  };
  t.after(() => {
    prototype.getMany = real;
  });
}

const upsert = (id: number): LiveChange => ({ collection: TABLE, op: 'upsert', key: [id] });
const INVALIDATE: LiveChange = { collection: TABLE, op: 'invalidate' };

describe('createLiveService delivery', () => {
  it('delivers a snapshot, then a change per insert, update and delete', async (t) => {
    const stack = await open(t);
    const subscriber = await subscribe(stack);
    assert.deepEqual(subscriber.messages, [{ type: 'snapshot', subscriptionId: '1', rows: [] }]);

    const item = await stack.Item.create({ name: 'alice', status: 'published' }).save();
    const { id } = item;
    const inserted = await messageMatching(subscriber.messages, (m) => rowName(m) === 'alice');
    assert.deepEqual(inserted, {
      type: 'change',
      subscriptionId: '1',
      collection: 'items',
      id: String(id),
      row: { id, name: 'alice', status: 'published', ownerId: null },
    });

    item.name = 'alice-updated';
    await item.save();
    await messageMatching(subscriber.messages, (m) => rowName(m) === 'alice-updated');

    await item.remove();
    const removed = await messageMatching(
      subscriber.messages,
      (m) => m.type === 'change' && m.row === null,
    );
    assert.equal((removed as Change).id, String(id));
  });

  it('reads the present row whatever the change said', async (t) => {
    const stack = await open(t);
    const item = await stack.Item.create({ name: 'alive', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    // A delete that another process published before this row was written again.
    await stack.feed.publish([{ collection: TABLE, op: 'delete', key: [item.id] }]);
    const change = await messageMatching(subscriber.messages, (m) => m.type === 'change');
    assert.equal(rowName(change), 'alive');
  });

  it('delivers a change committing during the snapshot query after the snapshot', async (t) => {
    const gated = gate();
    const entered = gate();
    const stack = await open(t, (Item) => ({
      query: () => {
        const q = query<ItemRecord>(Item);
        const read = q.getMany.bind(q);
        q.getMany = async () => {
          const rows = await read();
          entered.open();
          await gated.opened;
          return rows;
        };
        return q;
      },
    }));
    const seeded = await stack.Item.create({ name: 'before', status: 'published' }).save();
    const pending = subscribe(stack);
    await entered.opened;
    seeded.name = 'after';
    await seeded.save();
    gated.open();
    const subscriber = await pending;

    const change = await messageMatching(subscriber.messages, (m) => m.type === 'change');
    assert.equal(rowName(change), 'after');
    assert.equal(subscriber.messages[0]?.type, 'snapshot');
    assert.deepEqual(namesOf(snapshotsOf(subscriber.messages)[0]), ['before']);
  });

  it('reloads a new subscriber whose snapshot query an invalidate arrived during', async (t) => {
    const gated = gate();
    const entered = gate();
    const stack = await open(t, (Item) => ({
      query: () => {
        const q = query<ItemRecord>(Item);
        const read = q.getMany.bind(q);
        q.getMany = async () => {
          const rows = await read();
          entered.open();
          await gated.opened;
          return rows;
        };
        return q;
      },
    }));
    await stack.Item.create({ name: 'before', status: 'draft' }).save();
    const pending = subscribe(stack);
    await entered.opened;
    await stack.Item.update({ status: 'draft' }, { name: 'after' });
    gated.open();
    const subscriber = await pending;
    await messageMatching(
      subscriber.messages,
      (m) => m.type === 'snapshot' && namesOf(m)[0] === 'after',
    );
    assert.deepEqual(namesOf(snapshotsOf(subscriber.messages)[0]), ['before']);
  });

  it('keeps delivering to other subscribers while a snapshot is slow', async (t) => {
    const gated = gate();
    const stack = await open(t, (Item) => ({
      query: ({ params }) => {
        const q = query<ItemRecord>(Item);
        if (params['slow'] !== true) return q;
        const read = q.getMany.bind(q);
        q.getMany = async () => {
          await gated.opened;
          return read();
        };
        return q;
      },
    }));
    const fast = await subscribe(stack);
    const slow = subscribe(stack, { slow: true });
    await stack.Item.create({ name: 'unblocked', status: 'published' }).save();
    await messageMatching(fast.messages, (m) => rowName(m) === 'unblocked');
    gated.open();
    assert.deepEqual(namesOf(snapshotsOf((await slow).messages)[0]), ['unblocked']);
  });

  it('handles what arrives while a probe runs in one further probe', async (t) => {
    const stack = await open(t);
    const item = await stack.Item.create({ name: 'first', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    const gated = gate();
    const entered = gate();
    let reads = 0;
    interceptReads(t, stack.Item, async (read) => {
      reads += 1;
      if (reads === 1) {
        entered.open();
        await gated.opened;
      }
      return read();
    });
    await stack.feed.publish([upsert(item.id)]);
    await entered.opened;
    for (let index = 0; index < 5; index += 1) {
      await stack.feed.publish([upsert(item.id)]);
    }
    gated.open();
    await waitForCondition(() => changesOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'both probes',
    });
    assert.equal(reads, 2);
  });

  it('shares one probe across subscriptions with the same key', async (t) => {
    const stack = await open(t, (Item) => ({
      query: ({ params }) => query<ItemRecord>(Item).where(qEq('status', String(params['status']))),
    }));
    const row = await stack.Item.create({ name: 'shared', status: 'published' }).save();
    const params = { status: 'published' };
    const first = await subscribe(stack, params, { id: 'u1' });
    const second = await subscribe(stack, params, { id: 'u1' });
    const other = await subscribe(stack, params, { id: 'u2' });
    let reads = 0;
    interceptReads(t, stack.Item, (read) => {
      reads += 1;
      return read();
    });

    await stack.feed.publish([upsert(row.id)]);
    const a = await messageMatching(first.messages, (m) => m.type === 'change');
    const b = await messageMatching(second.messages, (m) => m.type === 'change');
    await messageMatching(other.messages, (m) => m.type === 'change');
    assert.equal(reads, 2, 'one probe per key (u1, u2), not one per subscription');
    assert.notEqual(a.subscriptionId, b.subscriptionId, 'each member keeps its own id');

    // A member leaving keeps the shared driver alive for the remaining one.
    await first.close();
    await stack.feed.publish([upsert(row.id)]);
    await waitForCondition(() => changesOf(second.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the change after the close',
    });
    assert.equal(changesOf(first.messages).length, 1, 'a closed member receives nothing');
  });

  it('bounds how many drivers query at once', async (t) => {
    const stack = await open(t, () => ({}), { maxConcurrentProbes: 2 });
    const subscribers: Subscriber[] = [];
    for (let index = 0; index < 6; index += 1) {
      subscribers.push(await subscribe(stack, { index }));
    }
    const row = await stack.Item.create({ name: 'fan', status: 'published' }).save();
    for (const subscriber of subscribers) {
      await messageMatching(subscriber.messages, (m) => rowName(m) === 'fan');
    }
    let active = 0;
    let peak = 0;
    const gated = gate();
    interceptReads(t, stack.Item, async (read) => {
      active += 1;
      peak = Math.max(peak, active);
      await gated.opened;
      try {
        return await read();
      } finally {
        active -= 1;
      }
    });
    await stack.feed.publish([upsert(row.id)]);
    await waitForCondition(() => active === 2, { timeoutMs: WAIT_MS, label: 'two probes' });
    gated.open();
    for (const subscriber of subscribers) {
      await waitForCondition(() => changesOf(subscriber.messages).length === 2, {
        timeoutMs: WAIT_MS,
        label: 'the fan-out',
      });
    }
    assert.equal(peak, 2);
  });

  it("probes outside the writer's tenant context", async (t) => {
    const stack = await open(t);
    const subscriber = await subscribe(stack);
    const tenants: unknown[] = [];
    interceptReads(t, stack.Item, (read) => {
      tenants.push(currentTenantId());
      return read();
    });
    await runWithTenant('tenant-a', () => stack.appender.ingest([upsert(1), INVALIDATE]));
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the reload',
    });
    assert.ok(tenants.length > 0);
    assert.ok(tenants.every((tenant) => tenant === undefined));
  });
});

describe('createLiveService reloads', () => {
  it('a bulk update and a bulk delete converge every subscriber', async (t) => {
    const stack = await open(t, (Item) => ({
      query: () => query<ItemRecord>(Item).where(qEq('status', 'published')).orderBy('id', 'ASC'),
    }));
    for (const name of ['a', 'b', 'c']) {
      await stack.Item.create({ name, status: 'published' }).save();
    }
    const first = await subscribe(stack);
    const second = await subscribe(stack);

    await stack.Item.update({ name: 'a' }, { status: 'draft' });
    for (const { messages } of [first, second]) {
      await waitForCondition(() => snapshotsOf(messages).length === 2, {
        timeoutMs: WAIT_MS,
        label: 'the reload',
      });
      assert.deepEqual(namesOf(snapshotsOf(messages)[1]), ['b', 'c']);
    }
    await stack.Item.delete({ name: 'b' });
    for (const { messages } of [first, second]) {
      await waitForCondition(() => snapshotsOf(messages).length === 3, {
        timeoutMs: WAIT_MS,
        label: 'the second reload',
      });
      assert.deepEqual(namesOf(snapshotsOf(messages)[2]), ['c']);
      assert.deepEqual(changesOf(messages), []);
    }
  });

  it('a soft delete and a restore by criteria converge every subscriber', async (t) => {
    @Entity('ls_trashable')
    class Trashable extends BaseEntity {
      @PrimaryGeneratedColumn()
      id!: number;

      @Column({ type: 'varchar', length: 40 })
      name!: string;

      @DeleteDateColumn({ type: 'datetime' })
      deletedAt!: Date | null;
    }
    const dataSource = await createSynchronizedDataSource([Trashable]);
    const registry = createPublicationRegistry();
    registry.register(
      definePublication({
        name: 'ls.items',
        collection: 'items',
        model: Trashable,
        fields: ['id', 'name'],
        params: z.object({}),
        authorize: () => true,
        query: () => query(Trashable),
      }),
    );
    const running = await startService({ registry, entities: dataSource });
    t.after(async () => {
      await running.stop();
      await dataSource.destroy();
    });
    await Trashable.create({ name: 'kept' }).save();
    await Trashable.create({ name: 'trashed' }).save();
    const { messages } = await subscribe(running);
    const repository = dataSource.getRepository(Trashable);
    for (const [write, expected] of [
      [() => repository.softDelete({ name: 'trashed' }), ['kept']],
      [() => repository.restore({ name: 'trashed' }), ['kept', 'trashed']],
    ] as const) {
      const { length } = snapshotsOf(messages);
      await write();
      await waitForCondition(() => snapshotsOf(messages).length > length, {
        timeoutMs: WAIT_MS,
        label: 'the reload',
      });
      assert.deepEqual(namesOf(snapshotsOf(messages).at(-1)), expected);
    }
  });

  it('runs one reload at a time per driver, and once more for what arrived during it', async (t) => {
    const stack = await open(t);
    const subscriber = await subscribe(stack);
    const gated = gate();
    const entered = gate();
    let reads = 0;
    let active = 0;
    let peak = 0;
    interceptReads(t, stack.Item, async (read) => {
      reads += 1;
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (reads === 1) {
          entered.open();
          await gated.opened;
        }
        return await read();
      } finally {
        active -= 1;
      }
    });
    await stack.feed.publish([INVALIDATE]);
    await entered.opened;
    for (let index = 0; index < 5; index += 1) {
      await stack.feed.publish([INVALIDATE]);
    }
    gated.open();
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 3, {
      timeoutMs: WAIT_MS,
      label: 'the trailing reload',
    });
    assert.equal(peak, 1);
    assert.equal(reads, 2);
  });

  it('a key that arrives during a reload is probed after it', async (t) => {
    const stack = await open(t);
    const item = await stack.Item.create({ name: 'before', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    const gated = gate();
    const entered = gate();
    let first = true;
    interceptReads(t, stack.Item, async (read) => {
      const rows = await read();
      if (first) {
        first = false;
        entered.open();
        await gated.opened;
      }
      return rows;
    });
    await stack.feed.publish([INVALIDATE]);
    await entered.opened;
    await stack.dataSource.query(`UPDATE ${TABLE} SET name = 'after'`);
    await stack.feed.publish([upsert(item.id)]);
    gated.open();
    await messageMatching(subscriber.messages, (m) => rowName(m) === 'after');
    assert.deepEqual(namesOf(snapshotsOf(subscriber.messages)[1]), ['before']);
  });

  it('a gap reloads everyone, a desync only the collections it names', async (t) => {
    const stack = await open(t);
    const subscriber = await subscribe(stack);
    stack.service.desync(new Set(['another_table']));
    stack.service.desync(new Set([TABLE]));
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the desync reload',
    });
    assert.equal(snapshotsOf(subscriber.messages).length, 2);
  });

  it('follows gaps of its feed', async (t) => {
    const Item = defineItemEntity(TABLE);
    const dataSource = await createItemDataSource(Item);
    const registry = createPublicationRegistry();
    registry.register(
      definePublication({
        name: 'ls.items',
        collection: 'items',
        model: Item,
        fields: ITEM_FIELDS,
        params: z.object({}),
        authorize: () => true,
        query: () => query(Item),
      }),
    );
    let gap = (): void => {};
    const running = await startService({
      registry,
      entities: dataSource,
      wrapFeed: (feed) => ({
        ...feed,
        subscribe(onBatch, onGap) {
          gap = onGap;
          return feed.subscribe(onBatch, onGap);
        },
      }),
    });
    t.after(async () => {
      await running.stop();
      await dataSource.destroy();
    });
    const subscriber = await subscribe(running);
    await dataSource.query(`INSERT INTO ${TABLE} (name, status) VALUES ('unseen', 'draft')`);
    gap();
    await messageMatching(
      subscriber.messages,
      (m) => m.type === 'snapshot' && namesOf(m)[0] === 'unseen',
    );
  });

  it('changes the feed never took reach subscribers as a reload', async (t) => {
    const Item = defineItemEntity(TABLE);
    const dataSource = await createItemDataSource(Item);
    const registry = createPublicationRegistry();
    registry.register(
      definePublication({
        name: 'ls.items',
        collection: 'items',
        model: Item,
        fields: ITEM_FIELDS,
        params: z.object({}),
        authorize: () => true,
        query: () => query(Item),
      }),
    );
    const running = await startService({
      registry,
      entities: dataSource,
      wrapFeed: (feed) => ({ ...feed, publish: () => Promise.reject(new Error('refused')) }),
    });
    t.after(async () => {
      await running.stop();
      await dataSource.destroy();
    });
    const subscriber = await subscribe(running);
    await Item.create({ name: 'written', status: 'draft' }).save();
    await messageMatching(
      subscriber.messages,
      (m) => m.type === 'snapshot' && namesOf(m)[0] === 'written',
    );
    assert.ok(running.errors.some((error) => LiveFeedErrors.is(error, 'dropped')));
  });

  it('more changed keys than the row cap cost one reload', async (t) => {
    const stack = await open(t, () => ({ maxRows: 2 }));
    const row = await stack.Item.create({ name: 'only', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    let reads = 0;
    interceptReads(t, stack.Item, (read) => {
      reads += 1;
      return read();
    });
    await stack.feed.publish([upsert(row.id), upsert(row.id + 1), upsert(row.id + 2)]);
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the reload',
    });
    assert.equal(reads, 1);
    assert.deepEqual(changesOf(subscriber.messages), []);
  });

  it('resnapshot reaches the subscription that asked, and no other', async (t) => {
    const stack = await open(t);
    const first = await subscribe(stack);
    const second = await subscribe(stack);
    first.resnapshot();
    await waitForCondition(() => snapshotsOf(first.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the snapshot',
    });
    // A change delivered to both afterwards shows that nothing is still queued.
    await stack.Item.create({ name: 'later', status: 'draft' }).save();
    await messageMatching(second.messages, (m) => rowName(m) === 'later');
    assert.equal(snapshotsOf(second.messages).length, 1);
    await first.close();
    first.resnapshot();
  });

  it('a reload that outgrew the row cap ends the subscriptions', async (t) => {
    const stack = await open(t, () => ({ maxRows: 1 }));
    await stack.Item.create({ name: 'one', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    await stack.dataSource.query(`INSERT INTO ${TABLE} (name, status) VALUES ('two', 'draft')`);
    await stack.feed.publish([INVALIDATE]);
    const error = await messageMatching(subscriber.messages, (m) => m.type === 'error');
    assert.deepEqual(error, { type: 'error', subscriptionId: '1', code: 'too_many_rows' });
  });

  it('a reload whose projection is refused ends the subscriptions', async (t) => {
    let idOf = (row: ItemRecord): number => row.id;
    const stack = await open(t, () => ({
      fields: undefined,
      project: (row: ItemRecord) => ({ id: idOf(row) }),
    }));
    await stack.Item.create({ name: 'one', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    idOf = () => -1;
    await stack.feed.publish([INVALIDATE]);
    const error = await messageMatching(subscriber.messages, (m) => m.type === 'error');
    assert.equal((error as { code: string }).code, 'invalid_publication_projection');
  });
});

describe('createLiveService failures', () => {
  it('a failed probe is reported value-free and ends in a reload', async (t) => {
    const stack = await open(t);
    const row = await stack.Item.create({ name: 'first', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    let failures = 2;
    interceptReads(t, stack.Item, (read) => {
      if (failures === 0) return read();
      failures -= 1;
      return Promise.reject(new Error('pool timeout SELECT secret'));
    });
    await stack.feed.publish([upsert(row.id)]);
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the reload',
    });
    assert.equal(stack.errors.length, 2);
    for (const error of stack.errors) {
      assert.ok(LiveFeedErrors.is(error, 'delivery_failed'));
      assert.ok(isRegistryError(error));
      assert.doesNotMatch(String(error), /secret/);
    }
  });

  it('keeps delivering after the onError handler throws', async (t) => {
    const warnings: { code?: string; message: string }[] = [];
    const onWarning = (warning: Error & { code?: string }): void => {
      warnings.push({ message: warning.message, ...(warning.code ? { code: warning.code } : {}) });
    };
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    const stack = await open(t, () => ({}), {
      onError: () => {
        throw new Error('logger down secret-handler-detail');
      },
    });
    const row = await stack.Item.create({ name: 'first', status: 'published' }).save();
    const subscriber = await subscribe(stack);
    let fail = true;
    interceptReads(t, stack.Item, (read) => {
      if (!fail) return read();
      fail = false;
      return Promise.reject(new Error('refused'));
    });
    await stack.feed.publish([upsert(row.id)]);
    await waitForCondition(() => snapshotsOf(subscriber.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the reload',
    });
    await waitForCondition(() => warnings.some((w) => w.code === 'JSAILS_LIVE_ON_ERROR'), {
      timeoutMs: WAIT_MS,
      label: 'the handler warning',
    });
    for (const warning of warnings) assert.doesNotMatch(warning.message, /secret/);
  });
});

describe('createLiveService sinks that throw', () => {
  /** A subscriber of `ls.items` whose sink throws for the messages `refuses` picks. */
  async function refusing(
    { service }: Pick<RunningService, 'service'>,
    refuses: (message: LiveServerMessage) => boolean,
  ): Promise<LiveServerMessage[]> {
    const messages: LiveServerMessage[] = [];
    await service.subscribe({ publication: 'ls.items', params: {}, user: null }, (message) => {
      // What the socket's encoder throws for a row JSON cannot carry.
      if (refuses(message)) throw new TypeError('Do not know how to serialize a BigInt');
      messages.push(message);
    });
    return messages;
  }

  const sendFailures = (errors: readonly unknown[]): number =>
    errors.filter((error) => LiveFeedErrors.is(error, 'send_failed')).length;

  it('end only their own subscription, and every other key of the probe is delivered', async (t) => {
    const stack = await open(t);
    const bad = await stack.Item.create({ name: 'bad', status: 'published' }).save();
    const good = await stack.Item.create({ name: 'good', status: 'published' }).save();
    const refused = await refusing(stack, (m) => rowName(m) === 'bad');
    const other = await subscribe(stack);
    await stack.feed.publish([upsert(bad.id), upsert(good.id)]);
    await messageMatching(other.messages, (m) => rowName(m) === 'good');
    assert.deepEqual(changesOf(other.messages).map(rowName), ['bad', 'good']);
    assert.deepEqual(
      refused.map((m) => m.type),
      ['snapshot', 'error'],
    );
    assert.equal((refused[1] as { code: string }).code, 'send_failed');
    assert.equal(sendFailures(stack.errors), 1);
    assert.ok(stack.errors.every((error) => LiveFeedErrors.is(error, 'send_failed')));
    // The driver goes on, for the subscription left in it.
    await stack.dataSource.query(`UPDATE ${TABLE} SET name = 'better' WHERE id = ${good.id}`);
    await stack.feed.publish([upsert(good.id)]);
    await messageMatching(other.messages, (m) => rowName(m) === 'better');
    assert.equal(refused.length, 2);
    assert.equal(snapshotsOf(other.messages).length, 1);
  });

  it('end only their own subscription when a reload is refused, and it is not run again', async (t) => {
    const stack = await open(t);
    const item = await stack.Item.create({ name: 'one', status: 'published' }).save();
    let snapshots = 0;
    const refused = await refusing(stack, (m) => m.type === 'snapshot' && ++snapshots > 1);
    const other = await subscribe(stack);
    await stack.feed.publish([INVALIDATE]);
    await waitForCondition(() => snapshotsOf(other.messages).length === 2, {
      timeoutMs: WAIT_MS,
      label: 'the reload',
    });
    assert.deepEqual(
      refused.map((m) => (m.type === 'error' ? m.code : m.type)),
      ['snapshot', 'send_failed'],
    );
    await stack.dataSource.query(`UPDATE ${TABLE} SET name = 'two' WHERE id = ${item.id}`);
    await stack.feed.publish([upsert(item.id)]);
    await messageMatching(other.messages, (m) => rowName(m) === 'two');
    assert.equal(snapshotsOf(other.messages).length, 2);
    assert.deepEqual([stack.errors.length, sendFailures(stack.errors)], [1, 1]);
  });

  it('refuse a subscription whose snapshot cannot be sent', async (t) => {
    const stack = await open(t);
    const refused = await refusing(stack, (m) => m.type === 'snapshot');
    assert.deepEqual(refused, [{ type: 'error', subscriptionId: '1', code: 'send_failed' }]);
    assert.equal(sendFailures(stack.errors), 1);
  });
});

describe('createLiveService membership', () => {
  it('removes a row that stops matching a scalar where', async (t) => {
    const stack = await open(t, (Item) => ({
      query: () => query<ItemRecord>(Item).where(qEq('status', 'published')),
    }));
    const subscriber = await subscribe(stack);
    const item = await stack.Item.create({ name: 'posted', status: 'published' }).save();
    await messageMatching(subscriber.messages, (m) => rowName(m) === 'posted');
    item.status = 'draft';
    await item.save();
    const removed = await messageMatching(
      subscriber.messages,
      (m) => m.type === 'change' && m.row === null,
    );
    assert.equal((removed as Change).id, String(item.id));
  });

  it("never mentions a row that was not in the subscriber's set", async (t) => {
    const stack = await open(t, (Item) => ({
      query: () => query<ItemRecord>(Item).where(qEq('status', 'published')),
    }));
    const subscriber = await subscribe(stack);
    // A draft is written and rewritten; it never matched the publication, so
    // the subscriber must not even learn its id.
    const draft = await stack.Item.create({ name: 'secret', status: 'draft' }).save();
    draft.name = 'secret-edited';
    await draft.save();
    // A published row follows and is delivered, proving the fan-out ran.
    await stack.Item.create({ name: 'visible', status: 'published' }).save();
    await messageMatching(subscriber.messages, (m) => rowName(m) === 'visible');
    const ids = changesOf(subscriber.messages).map((change) => change.id);
    assert.ok(!ids.includes(String(draft.id)));
  });

  it('fans out to every subscriber and isolates by identity', async (t) => {
    const stack = await open(t, (Item) => ({
      query: ({ user }) => query<ItemRecord>(Item).where(qEq('ownerId', user?.id ?? 'anonymous')),
    }));
    const alice = await subscribe(stack, {}, { id: 'alice' });
    const bob = await subscribe(stack, {}, { id: 'bob' });
    await stack.Item.create({ name: 'alice-doc', status: 'published', ownerId: 'alice' }).save();
    await messageMatching(alice.messages, (m) => rowName(m) === 'alice-doc');
    // Bob's own row arrives, and nothing about Alice's, not even its id.
    await stack.Item.create({ name: 'bob-doc', status: 'published', ownerId: 'bob' }).save();
    await messageMatching(bob.messages, (m) => rowName(m) === 'bob-doc');
    assert.deepEqual(changesOf(bob.messages).map(rowName), ['bob-doc']);
  });

  it('retracts a row from every holder when only a new member was to be told', async (t) => {
    const gated = gate();
    const entered = gate();
    let gateNext = false;
    const stack = await open(t, (Item) => ({
      query: () => {
        const q = query<ItemRecord>(Item);
        const read = q.getMany.bind(q);
        const wait = gateNext;
        q.getMany = async () => {
          const rows = await read();
          if (wait) {
            entered.open();
            await gated.opened;
          }
          return rows;
        };
        return q;
      },
    }));
    const item = await stack.Item.create({ name: 'gone soon', status: 'published' }).save();
    const { id } = item;
    const first = await subscribe(stack);
    gateNext = true;
    const pending = subscribe(stack);
    await entered.opened;
    // The first member has settled on this change; it waits for the second.
    await stack.feed.publish([upsert(id)]);
    await messageMatching(first.messages, (m) => m.type === 'change' && m.row !== null);
    // The row is gone before the feed says so, and the second member's probe
    // is the first to see it.
    await stack.dataSource.query(`DELETE FROM ${TABLE} WHERE id = ${id}`);
    gated.open();
    const second = await pending;
    for (const { messages } of [first, second]) {
      const removed = await messageMatching(messages, (m) => m.type === 'change' && m.row === null);
      assert.equal((removed as Change).id, String(id));
    }
  });
});

describe('createLiveService admission', () => {
  it('sends only the allowlisted fields in snapshots and changes', async (t) => {
    const stack = await open(t, () => ({ fields: ['id', 'name'] }));
    await stack.Item.create({ name: 'seed', status: 'published', ownerId: 'owner-1' }).save();
    const subscriber = await subscribe(stack);
    assert.deepEqual(Object.keys(snapshotsOf(subscriber.messages)[0]?.rows[0] ?? {}), [
      'id',
      'name',
    ]);
    await stack.Item.create({ name: 'fresh', status: 'draft', ownerId: 'owner-2' }).save();
    const change = await messageMatching(subscriber.messages, (m) => rowName(m) === 'fresh');
    assert.deepEqual(Object.keys((change as Change).row ?? {}), ['id', 'name']);
  });

  it('refuses a snapshot past the row cap, applying the cap in the query', async (t) => {
    const stack = await open(t, () => ({ maxRows: 2 }));
    for (let index = 0; index < 6; index += 1) {
      await stack.Item.create({ name: `row-${index}`, status: 'published' }).save();
    }
    const loaded: number[] = [];
    interceptReads(t, stack.Item, async (read) => {
      const rows = await read();
      loaded.push(rows.length);
      return rows;
    });
    const { messages } = await subscribe(stack);
    assert.equal(codeOf(messages), 'too_many_rows');
    // One row past the cap proves the overflow; the other three never load.
    assert.deepEqual(loaded, [3]);
  });

  it('denies an unauthorized subscribe', async (t) => {
    const stack = await open(t, () => ({ authorize: ({ user }) => user !== null }));
    assert.equal(codeOf((await subscribe(stack)).messages), 'unauthorized');
    assert.equal(codeOf((await subscribe(stack, {}, { id: 'u' })).messages), 'snapshot');
  });

  it('refuses an unknown publication and invalid params', async (t) => {
    const stack = await open(t, () => ({ params: z.object({ n: z.number() }) }));
    const { messages, sink } = collectMessages();
    await stack.service.subscribe({ publication: 'ls.none', params: {} }, sink);
    assert.equal(codeOf(messages), 'unknown_publication');
    assert.equal(codeOf((await subscribe(stack, { n: 'x' })).messages), 'invalid_params');
  });

  it('fails a snapshot whose projected id does not match the primary key', async (t) => {
    const stack = await open(t, () => ({
      fields: undefined,
      project: (row: ItemRecord) => ({ id: `item-${row.id}` }),
    }));
    await stack.Item.create({ name: 'seed', status: 'published' }).save();
    assert.equal(codeOf((await subscribe(stack)).messages), 'invalid_publication_projection');
  });

  it('fails a subscription whose fields name no column of the entity', async (t) => {
    const stack = await open(t, () => ({ fields: ['id', 'passwordHash' as 'name'] }));
    assert.equal(codeOf((await subscribe(stack)).messages), 'invalid_publication_fields');
  });

  it('refuses a query of another model than the publication states', async (t) => {
    const Other = defineItemEntity('ls_other_items');
    const stack = await open(t, () => ({ model: Other }));
    assert.equal(codeOf((await subscribe(stack)).messages), 'publication_model_mismatch');
  });

  it('refuses a query of neither data stack', async (t) => {
    const foreign = await open(t, () => ({ query: () => ({ getMany: async () => [] }) }));
    assert.equal(codeOf((await subscribe(foreign)).messages), 'unsupported_publication_query');
  });

  it('refuses a limited query', async (t) => {
    const stack = await open(t, (Item) => ({ query: () => query<ItemRecord>(Item).limit(1) }));
    assert.equal(codeOf((await subscribe(stack)).messages), 'unsupported_publication_shape');
  });

  it('refuses a publication over a tenant-scoped model', async (t) => {
    const TenantItem = defineItemEntity('ls_tenant_items');
    tenantScoped('ownerId')(TenantItem);
    const dataSource = await createItemDataSource(TenantItem);
    const registry = createPublicationRegistry();
    registry.register(
      definePublication({
        name: 'ls.items',
        collection: 'items',
        model: TenantItem,
        fields: ITEM_FIELDS,
        params: z.object({}).strict(),
        authorize: () => true,
        query: () => query(TenantItem).orderBy('id', 'ASC'),
      }),
    );
    const running = await startService({ registry, entities: dataSource });
    t.after(async () => {
      await running.stop();
      await dataSource.destroy();
    });
    // A subscriber in tenant B, and a write in tenant A: without the refusal the
    // fan-out key carries no tenant, so B would receive A's row.
    const subscriber = await runWithTenant('tenant-b', () => subscribe(running));
    await runWithTenant('tenant-a', () =>
      TenantItem.create({ name: 'tenant a secret', status: 'draft' }).save(),
    );
    assert.deepEqual(
      subscriber.messages.map((m) => (m.type === 'error' ? m.code : m.type)),
      ['unsupported_tenant_scope'],
    );
  });
});
