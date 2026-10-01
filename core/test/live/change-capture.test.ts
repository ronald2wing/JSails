/**
 * Tests for the live layer's post-commit change capture of TypeORM entities.
 *
 * `createChangeCapture` turns committed ORM writes into key-only `LiveChange`
 * records via a TypeORM subscriber with a depth-stacked per-query-runner
 * buffer. These tests exercise it against a real on-disk sql.js database driven
 * by a `JsailsDataSource` (whose `liveCapture` handle carries the wired
 * subscriber):
 *
 * - insert/update/delete of a loaded row each report its key;
 * - a write that carries no row (a criteria or query-builder write, a soft
 *   delete or restore by condition) reports an `invalidate`, also outside a
 *   transaction;
 * - a rolled-back transaction reports nothing, a savepoint rollback drops only
 *   that frame, and a savepoint commit inside a later-rolled-back outer
 *   transaction reports nothing;
 * - the writes of one transaction arrive together, coalesced;
 * - only the listener's entities are reported; and
 * - a throwing listener never fails the write.
 *
 * Savepoints come from raw TypeORM nested `dataSource.transaction` /
 * `manager.transaction`; the JSails `transaction()` wrapper joins nested calls
 * without savepoints, so it cannot exercise the depth stack.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  BaseEntity,
  Column,
  DeleteDateColumn,
  Entity,
  PrimaryColumn,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { JsailsDataSource } from '../../src/database/data-source.js';
import type { LiveChange } from '../../src/live/change-record.js';

const tmpRoot = mkdtempSync(join(tmpdir(), 'jsails-change-capture-'));

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function makeItem() {
  @Entity('cap_items')
  class Item extends BaseEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({ type: 'varchar', length: 100, nullable: false })
    name!: string;

    @Column({ type: 'integer', nullable: true })
    rank!: number | null;

    @DeleteDateColumn({ type: 'datetime' })
    deletedAt!: Date | null;
  }
  return Item;
}

let locationSeq = 0;

/** Build, initialize, and table-create a sqljs data source bound to `Item`. */
async function createDataSource(Item: Function): Promise<JsailsDataSource> {
  const location = join(tmpRoot, `db-${locationSeq++}.sqlite`);
  const dataSource = new JsailsDataSource({
    type: 'sqljs',
    location,
    entities: [Item],
  });
  await dataSource.initialize();
  // The portable schema has no delete-date column, so TypeORM creates the tables.
  await dataSource.synchronize();
  return dataSource;
}

function noError(error: unknown): void {
  throw error;
}

/** Every batch `dataSource` reports of `targets` from now on. */
function listening(
  dataSource: JsailsDataSource,
  ...targets: readonly unknown[]
): (readonly LiveChange[])[] {
  const batches: (readonly LiveChange[])[] = [];
  dataSource.liveCapture.listen((changes) => batches.push(changes), {
    targets: () => new Set(targets),
    onError: noError,
  });
  return batches;
}

const upsert = (id: number): LiveChange => ({ collection: 'cap_items', op: 'upsert', key: [id] });
const INVALIDATE: LiveChange = { collection: 'cap_items', op: 'invalidate' };

describe('change capture', () => {
  it('reports the key of an insert, an update and a delete', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    const item = await Item.create({ name: 'alice', rank: 1 }).save();
    const { id } = item;
    item.name = 'alice-updated';
    await item.save();
    // remove() clears the key on the removed instance; it is read from the
    // row TypeORM loaded.
    await item.remove();

    assert.deepEqual(batches, [
      [upsert(id)],
      [upsert(id)],
      [{ collection: 'cap_items', op: 'delete', key: [id] }],
    ]);
    await ds.destroy();
  });

  it('reports a composite key in column order', async () => {
    @Entity('cap_memberships')
    class Membership extends BaseEntity {
      @PrimaryColumn({ type: 'varchar', length: 20 })
      team!: string;

      @PrimaryColumn({ type: 'integer' })
      member!: number;
    }
    const ds = await createDataSource(Membership);
    const batches = listening(ds, Membership);
    await Membership.create({ team: 'core', member: 7 }).save();
    assert.deepEqual(batches, [
      [{ collection: 'cap_memberships', op: 'upsert', key: ['core', 7] }],
    ]);
    await ds.destroy();
  });

  it('reports an invalidate for every write that carries no row', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    await Item.create({ name: 'alice', rank: 1 }).save();
    const batches = listening(ds, Item);
    const repository = ds.getRepository(Item);

    const writes: Readonly<Record<string, () => Promise<unknown>>> = {
      'update by criteria': () => Item.update({ name: 'alice' }, { rank: 2 }),
      'update by key': () => Item.update(1, { rank: 3 }),
      increment: () => repository.increment({ name: 'alice' }, 'rank', 1),
      'query builder insert': () => Item.insert({ name: 'bob', rank: 1 }),
      upsert: () => repository.upsert({ id: 1, name: 'alice', rank: 5 }, ['id']),
      'soft delete by criteria': () => repository.softDelete({ name: 'alice' }),
      'restore by criteria': () => repository.restore({ name: 'alice' }),
      'delete by criteria': () => Item.delete({ name: 'alice' }),
    };
    for (const [name, write] of Object.entries(writes)) {
      batches.length = 0;
      await write();
      assert.deepEqual(batches, [[INVALIDATE]], name);
    }
    await ds.destroy();
  });

  it('reports a soft-removed and a recovered row by key', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const item = await Item.create({ name: 'alice', rank: 1 }).save();
    const batches = listening(ds, Item);
    await item.softRemove();
    await item.recover();
    assert.deepEqual(batches, [[upsert(item.id)], [upsert(item.id)]]);
    await ds.destroy();
  });

  it('reports nothing for a rolled-back transaction', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    await assert.rejects(
      ds.transaction(async (manager) => {
        await manager.save(Item, { name: 'should-not-persist', rank: 1 });
        await manager.update(Item, { rank: 1 }, { rank: 2 });
        throw new Error('boom');
      }),
      /boom/,
    );

    assert.deepEqual(batches, []);
    assert.equal(await Item.count(), 0);
    await ds.destroy();
  });

  it('drops only the rolled-back savepoint frame, keeping the outer rows', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    let outer = 0;
    await ds.transaction(async (manager) => {
      outer = (await manager.save(Item.create({ name: 'outer', rank: 1 }))).id;
      await assert.rejects(
        manager.transaction(async (inner) => {
          await inner.save(Item, { name: 'inner-rolled-back', rank: 2 });
          throw new Error('inner-boom');
        }),
        /inner-boom/,
      );
    });

    assert.equal(await Item.count(), 1);
    assert.deepEqual(batches, [[upsert(outer)]]);
    await ds.destroy();
  });

  it('reports nothing when a savepoint commit is inside a transaction that later rolls back', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    await assert.rejects(
      ds.transaction(async (manager) => {
        await manager.transaction(async (inner) => {
          await inner.save(Item, { name: 'inner-committed-then-rolled-back', rank: 1 });
        });
        await manager.save(Item, { name: 'outer', rank: 2 });
        throw new Error('outer-boom');
      }),
      /outer-boom/,
    );

    assert.deepEqual(batches, []);
    assert.equal(await Item.count(), 0);
    await ds.destroy();
  });

  it('reports one transaction at once, savepoints included, in write order', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    const ids: number[] = [];
    await ds.transaction(async (manager) => {
      ids.push((await manager.save(Item.create({ name: 'outer', rank: 1 }))).id);
      await manager.transaction(async (inner) => {
        ids.push((await inner.save(Item.create({ name: 'inner', rank: 2 }))).id);
      });
      ids.push((await manager.save(Item.create({ name: 'outer-last', rank: 3 }))).id);
    });

    assert.deepEqual(batches, [ids.map(upsert)]);
    await ds.destroy();
  });

  it('coalesces repeated writes to one row into its last operation', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);

    let kept = 0;
    let gone = 0;
    await ds.transaction(async (manager) => {
      const item = await manager.save(Item.create({ name: 'first', rank: 1 }));
      kept = item.id;
      item.name = 'second';
      await manager.save(Item, item);
      const temporary = await manager.save(Item.create({ name: 'temporary', rank: 9 }));
      gone = temporary.id;
      await manager.remove(Item, temporary);
    });

    assert.deepEqual(batches, [
      [upsert(kept), { collection: 'cap_items', op: 'delete', key: [gone] }],
    ]);
    await ds.destroy();
  });

  it('an invalidate absorbs the keys of its collection', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);
    await ds.transaction(async (manager) => {
      await manager.save(Item.create({ name: 'first', rank: 1 }));
      await manager.update(Item, { rank: 1 }, { rank: 2 });
      await manager.save(Item.create({ name: 'second', rank: 1 }));
    });
    assert.deepEqual(batches, [[INVALIDATE]]);
    await ds.destroy();
  });

  it('does not report a write before its commit to a listener that arrived during it', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    let batches: (readonly LiveChange[])[] = [];
    await ds.transaction(async (manager) => {
      batches = listening(ds, Item);
      await manager.save(Item.create({ name: 'alice', rank: 1 }));
      assert.deepEqual(batches, []);
    });
    assert.equal(batches.length, 1);
    await ds.destroy();
  });

  it('reports only the entities it is scoped to, read at each commit', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const targets = new Set<unknown>();
    const batches: (readonly LiveChange[])[] = [];
    const stop = ds.liveCapture.listen((changes) => batches.push(changes), {
      targets: () => targets,
      onError: noError,
    });

    await Item.create({ name: 'unpublished', rank: 1 }).save();
    assert.deepEqual(batches, []);
    targets.add(Item);
    const published = await Item.create({ name: 'published', rank: 1 }).save();
    assert.deepEqual(batches, [[upsert(published.id)]]);
    stop();
    await Item.create({ name: 'after', rank: 1 }).save();
    assert.equal(batches.length, 1);
    await ds.destroy();
  });

  it('a throwing listener does not fail the save, and is reported', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const errors: unknown[] = [];
    ds.liveCapture.listen(
      () => {
        throw new Error('listener-boom');
      },
      {
        targets: () => new Set([Item]),
        onError: (error) => {
          errors.push(error);
          throw new Error('reporter-boom');
        },
      },
    );

    const item = await Item.create({ name: 'alice', rank: 1 }).save();

    assert.equal(await Item.count(), 1);
    assert.equal(typeof item.id, 'number');
    assert.match(String(errors[0]), /listener-boom/);
    await ds.destroy();
  });

  it('reports to every listener, and a failing one hides nothing from the next', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const errors: unknown[] = [];
    ds.liveCapture.listen(
      () => {
        throw new Error('first-boom');
      },
      { targets: () => new Set([Item]), onError: (error) => errors.push(error) },
    );
    const batches = listening(ds, Item);
    const item = await Item.create({ name: 'alice', rank: 1 }).save();
    assert.deepEqual(batches, [[upsert(item.id)]]);
    assert.equal(errors.length, 1);
    await ds.destroy();
  });

  it('closes cleanly: no report and no state after close', async () => {
    const Item = makeItem();
    const ds = await createDataSource(Item);
    const batches = listening(ds, Item);
    ds.liveCapture.close();

    await Item.create({ name: 'alice', rank: 1 }).save();

    assert.deepEqual(batches, []);
    assert.equal(await Item.count(), 1);
    await ds.destroy();
  });
});
