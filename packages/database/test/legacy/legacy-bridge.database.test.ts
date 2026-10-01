/**
 * The legacy entity bridge on a data source's engine, on every driver: the
 * first-party stores read and write through `legacyEntities()` with no
 * connection of their own, every column type round-trips, and a transaction is
 * one transaction whichever side opened it: legacy writes and data layer
 * writes commit together and roll back together, at any nesting.
 */

import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { executeSchemaPlan, reconcileDataSource } from 'jsails';
import {
  isUniqueViolation,
  legacyEntities,
  transaction as legacyTransaction,
} from 'jsails/database';

import { ApplicationRecord, transaction } from '../../src/index.js';
import { dataSourceHost } from '../../src/legacy/data-source-host.js';
import { column, defineModel } from '../../src/model/index.js';
import type { JsailsDataSource } from '../../src/record/data-source.js';
import {
  createTestDataSource,
  forEachDriver,
  matrixDriver,
  matrixTestDatabase,
  withTestTransaction,
} from '../../src/testing/index.js';
import { LegacyFlag, legacyFlagEntities, legacyFlagStore } from './legacy-flag.js';

class LegacyNote extends ApplicationRecord {
  declare id: number;
  declare body: string;
}
defineModel(LegacyNote, { table: 'legacy_bridge_note', columns: { body: column.string(120) } });

type LegacySource = ReturnType<ReturnType<typeof legacyEntities>['getDataSource']>;

const failure = new Error('roll back');

function raise(error: unknown): never {
  throw error;
}

const flagRow = (key: string) => ({ key, scope: '', value: true, updatedAt: new Date(0) });

/** The reconciler's plan, confined to the entities' own tables as the CLI confines it. */
async function plan(typeorm: LegacySource) {
  const declared = await typeorm.getModelSchema();
  return reconcileDataSource(
    {
      getModelSchema: () => declared,
      getLiveSchema: () =>
        typeorm.getLiveSchema({ onlyTables: declared.tables.map((table) => table.name) }),
    },
    { allowDestructive: true },
  );
}

async function open(t: TestContext, entities: readonly Function[]) {
  const dataSource: JsailsDataSource = await createTestDataSource([LegacyNote], {
    database: matrixTestDatabase(),
  });
  t.after(() => dataSource.close());
  const legacy = legacyEntities(entities);
  const detach = await legacy.attach(dataSourceHost(dataSource));
  // Before the data source closes: node:test runs `after` hooks in order.
  const typeorm = legacy.getDataSource();
  await executeSchemaPlan(typeorm, (await plan(typeorm)).operations);
  return { dataSource, legacy, typeorm, detach };
}

const bodies = async (): Promise<string[]> =>
  (await LegacyNote.all().getMany()).map((note) => note.body);

void forEachDriver('legacy entities on the data layer', () => {
  it('a store reads and writes through the bridge', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await flags.set('checkout', true);
    await flags.set('checkout', false);
    assert.equal(await flags.get('checkout'), false);
    assert.equal(await flags.get('missing'), null);
    const row = await typeorm.getRepository(LegacyFlag).findOneByOrFail({ key: 'checkout' });
    assert.equal(typeof row.id, 'number');
    assert.equal(row.value, false);
    assert.ok(row.updatedAt instanceof Date);
    // MariaDB's DATETIME keeps whole seconds.
    const instant = new Date('2026-03-04T05:06:07.000Z');
    await typeorm.getRepository(LegacyFlag).update({ key: 'checkout' }, { updatedAt: instant });
    const reread = await typeorm.getRepository(LegacyFlag).findOneByOrFail({ updatedAt: instant });
    assert.equal(reread.updatedAt.toISOString(), instant.toISOString());
  });

  it('a unique violation is recognised', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const repository = typeorm.getRepository(LegacyFlag);
    const row = { key: 'twice', scope: '', value: true, updatedAt: new Date() };
    await repository.insert(row);
    await assert.rejects(repository.insert({ ...row }), isUniqueViolation);
  });

  it('a legacy write rolls back with the data layer transaction it runs in', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await assert.rejects(
      transaction(dataSource, async () => {
        await LegacyNote.create({ body: 'rolled back' });
        await flags.set('rolled-back', true);
        assert.equal(await flags.get('rolled-back'), true);
        throw failure;
      }),
      failure,
    );
    assert.equal(await flags.get('rolled-back'), null);
    assert.deepEqual(await bodies(), []);

    await transaction(dataSource, async () => {
      await LegacyNote.create({ body: 'kept' });
      await flags.set('kept', true);
    });
    assert.equal(await flags.get('kept'), true);
    assert.deepEqual(await bodies(), ['kept']);
  });

  it('a data layer write rolls back with the legacy transaction it runs in', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await assert.rejects(
      typeorm.transaction(async (manager) => {
        await manager
          .getRepository(LegacyFlag)
          .insert({ key: 'both', scope: '', value: true, updatedAt: new Date() });
        await LegacyNote.create({ body: 'both' });
        throw failure;
      }),
      failure,
    );
    assert.equal(await flags.get('both'), null);
    assert.deepEqual(await bodies(), []);
  });

  it('a nested legacy transaction is a savepoint of the outer one', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await transaction(dataSource, async () => {
      await flags.set('outer', true);
      await assert.rejects(
        typeorm.transaction(async (manager) => {
          await manager.update(LegacyFlag, { key: 'outer' }, { value: false });
          throw failure;
        }),
        failure,
      );
      assert.equal(await flags.get('outer'), true);
    });
    assert.equal(await flags.get('outer'), true);
  });

  it('a query runner that manages its own transaction commits and rolls back', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    const runner = typeorm.createQueryRunner();
    await runner.connect();
    for (const keep of [false, true]) {
      await runner.startTransaction();
      await runner.manager.insert(LegacyFlag, {
        key: keep ? 'kept' : 'dropped',
        scope: '',
        value: true,
        updatedAt: new Date(),
      });
      if (keep) await runner.commitTransaction();
      else await runner.rollbackTransaction();
    }
    await runner.release();
    assert.deepEqual([await flags.get('kept'), await flags.get('dropped')], [true, null]);
  });

  it('a runner released with its transaction open rolls it back', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const runner = typeorm.createQueryRunner();
    await runner.startTransaction();
    await runner.manager.insert(LegacyFlag, {
      key: 'abandoned',
      scope: '',
      value: true,
      updatedAt: new Date(),
    });
    await runner.release();
    assert.equal(await legacyFlagStore(typeorm).get('abandoned'), null);
  });

  it('afterCommit of a legacy transaction waits for the enclosing transaction', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const events: string[] = [];
    await transaction(dataSource, async () => {
      await legacyTransaction(typeorm, async (tx) => {
        tx.afterCommit(() => {
          events.push('after commit');
        });
        await Promise.resolve();
      });
      events.push('inner returned');
    });
    assert.deepEqual(events, ['inner returned', 'after commit']);
  });

  it('legacy work inside a data layer transaction nested in a legacy one joins it', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    const insert = (manager: { insert: LegacySource['manager']['insert'] }, key: string) =>
      manager.insert(LegacyFlag, flagRow(key));
    const nestings: Readonly<Record<string, (key: string) => Promise<unknown>>> = {
      'the ambient repository': (key) =>
        legacyTransaction(typeorm, () =>
          transaction(dataSource, () => insert(typeorm.manager, key)),
        ),
      "the legacy transaction's manager": (key) =>
        typeorm.transaction((manager) => transaction(dataSource, () => insert(manager, key))),
      'a legacy transaction': (key) =>
        typeorm.transaction(() =>
          transaction(dataSource, () => typeorm.transaction((inner) => insert(inner, key))),
        ),
      "a transaction of the legacy transaction's manager": (key) =>
        typeorm.transaction((manager) =>
          transaction(dataSource, () =>
            manager.transaction(async (inner) => {
              await LegacyNote.create({ body: key });
              await insert(inner, key);
            }),
          ),
        ),
      'both sides of a data layer transaction': (key) =>
        typeorm.transaction(async (manager) => {
          await insert(manager, `${key}, before`);
          await transaction(dataSource, () => insert(manager, key));
          await insert(manager, `${key}, after`);
          await LegacyNote.create({ body: key });
        }),
    };
    for (const [name, run] of Object.entries(nestings)) {
      await run(name);
      assert.equal(await flags.get(name), true, name);
      await assert.rejects(
        typeorm.transaction(async () => {
          await run(`${name}, dropped`);
          throw failure;
        }),
        failure,
      );
      assert.equal(await flags.get(`${name}, dropped`), null, name);
    }
    assert.ok(!(await bodies()).some((body) => body.endsWith('dropped')));
  });

  it('a nested data layer transaction that rolls back takes its legacy writes only', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await typeorm.transaction(async (manager) => {
      await manager.insert(LegacyFlag, flagRow('kept'));
      await assert.rejects(
        transaction(dataSource, async () => {
          await manager.insert(LegacyFlag, flagRow('dropped'));
          throw failure;
        }),
        failure,
      );
      await manager.insert(LegacyFlag, flagRow('also kept'));
    });
    assert.deepEqual(
      [await flags.get('kept'), await flags.get('dropped'), await flags.get('also kept')],
      [true, null, true],
    );
  });

  it('live capture reports what committed, once the outermost transaction has', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const repository = typeorm.getRepository(LegacyFlag);
    const save = (key: string) => repository.save(repository.create(flagRow(key)));
    let inside = false;
    const batches: string[][] = [];
    typeorm.liveCapture.listen(
      (changes) => {
        assert.equal(inside, false, 'a change was reported inside its transaction');
        batches.push(changes.map(({ op, key }) => `${op} ${String(key?.[0])}`));
      },
      { targets: () => new Set([LegacyFlag]), onError: raise },
    );
    const within = async (body: () => Promise<unknown>): Promise<void> => {
      inside = true;
      try {
        await body();
      } finally {
        inside = false;
      }
    };
    let nested: number | undefined;
    const outermost: Readonly<Record<string, (body: () => Promise<unknown>) => Promise<unknown>>> =
      {
        'a data layer transaction': (body) => transaction(dataSource, () => within(body)),
        'a legacy transaction': (body) => typeorm.transaction(() => within(body)),
        'legacy transaction()': (body) => legacyTransaction(typeorm, () => within(body)),
        'a data layer transaction after a nested commit': (body) =>
          transaction(dataSource, () =>
            within(async () => {
              const saved = await typeorm.transaction((manager) =>
                manager.save(manager.create(LegacyFlag, flagRow('nested'))),
              );
              nested = saved.id;
              await body();
            }),
          ),
      };
    for (const [name, run] of Object.entries(outermost)) {
      await assert.rejects(
        run(async () => {
          await save(name);
          throw failure;
        }),
        failure,
      );
      assert.deepEqual(batches, [], name);
      let id = 0;
      await run(async () => {
        const saved = await save(name);
        id = saved.id;
        saved.value = false;
        await repository.save(saved);
        await assert.rejects(
          typeorm.transaction(async () => {
            await save(`${name}, savepoint`);
            throw failure;
          }),
          failure,
        );
      });
      const ids = nested === undefined ? [id] : [nested, id];
      assert.deepEqual(batches, [ids.map((key) => `upsert ${key}`)], name);
      batches.length = 0;
      nested = undefined;
    }

    const alone = await save('no transaction');
    assert.deepEqual(batches, [[`upsert ${alone.id}`]]);
    batches.length = 0;

    // A write by criteria names no row: one that runs in no transaction is
    // reported at once, one inside a transaction at its commit.
    await repository.update({ key: 'no transaction' }, { value: false });
    assert.deepEqual(batches, [['invalidate undefined']]);
    batches.length = 0;
    await transaction(dataSource, () => within(() => repository.delete({ key: 'no transaction' })));
    assert.deepEqual(batches, [['invalidate undefined']]);
  });

  it('live capture follows a query runner that ends its own transaction', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const keys: string[] = [];
    typeorm.liveCapture.listen(
      (changes) => {
        keys.push(...changes.map(({ key }) => String(key?.[0])));
      },
      { targets: () => new Set([LegacyFlag]), onError: raise },
    );
    const runner = typeorm.createQueryRunner();
    let last: number | undefined;
    for (const keep of [false, true]) {
      await runner.startTransaction();
      const { manager } = runner;
      const saved = await manager.save(
        manager.create(LegacyFlag, flagRow(`keep: ${String(keep)}`)),
      );
      last = saved.id;
      assert.deepEqual(keys, []);
      if (keep) await runner.commitTransaction();
      else await runner.rollbackTransaction();
    }
    await runner.release();
    assert.deepEqual(keys, [String(last)]);
  });

  it('afterRollback of a legacy transaction runs when the enclosing one rolls back', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const events: string[] = [];
    const nested = () =>
      legacyTransaction(typeorm, async (tx) => {
        tx.afterRollback(() => {
          events.push('rolled back');
        });
        tx.afterCommit(() => {
          events.push('committed');
        });
        await tx.manager.insert(LegacyFlag, flagRow('nested'));
      });
    await assert.rejects(
      transaction(dataSource, async () => {
        await nested();
        assert.deepEqual(events, []);
        throw failure;
      }),
      failure,
    );
    assert.deepEqual(events, ['rolled back']);
    await transaction(dataSource, nested);
    assert.deepEqual(events, ['rolled back', 'committed']);
  });

  it('a throwing afterRollback callback does not mask the failure', async (t) => {
    const { typeorm } = await open(t, legacyFlagEntities);
    const events: string[] = [];
    await assert.rejects(
      legacyTransaction(typeorm, (tx) => {
        tx.afterRollback(() => {
          throw new Error('cleanup');
        });
        tx.afterRollback(() => {
          events.push('second');
        });
        return Promise.reject(failure);
      }),
      failure,
    );
    assert.deepEqual(events, ['second']);
  });

  it('a failing afterCommit callback of either side is no rollback', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    const events: string[] = [];
    await assert.rejects(
      legacyTransaction(typeorm, async (tx) => {
        tx.afterRollback(() => {
          events.push('rolled back');
        });
        await tx.manager.insert(LegacyFlag, flagRow('callback'));
        await transaction(dataSource, (inner) => {
          inner.afterCommit(() => {
            throw failure;
          });
          return Promise.resolve();
        });
        tx.afterCommit(() => {
          events.push('committed');
        });
      }),
      { code: 'transaction.after_commit_failed' },
    );
    assert.deepEqual(events, ['committed']);
    assert.equal(await flags.get('callback'), true);
  });

  it('attaching connects to nothing', async (t) => {
    const legacy = legacyEntities(legacyFlagEntities);
    const detach = await legacy.attach({
      dialect: matrixDriver(),
      database: 'app',
      versionFloor: '10.6',
      lease: () => Promise.reject(failure),
      transaction: () => Promise.reject(failure),
      current: () => undefined,
    });
    t.after(() => detach());
    const typeorm = legacy.getDataSource();
    assert.equal(typeorm.isInitialized, true);
    await assert.rejects(typeorm.getRepository(LegacyFlag).count(), failure);
  });

  it('a test transaction of the data layer rolls legacy writes back', async (t) => {
    const { dataSource, typeorm } = await open(t, legacyFlagEntities);
    const flags = legacyFlagStore(typeorm);
    await withTestTransaction(dataSource, async () => {
      await flags.set('in-test', true);
      assert.equal(await flags.get('in-test'), true);
    });
    assert.equal(await flags.get('in-test'), null);
  });

  it('detaching closes the data source and refuses further use', async (t) => {
    const { legacy, typeorm, detach } = await open(t, legacyFlagEntities);
    await detach();
    assert.equal(typeorm.isInitialized, false);
    assert.throws(() => legacy.getDataSource(), { code: 'legacy_entities.not_attached' });
  });
});
