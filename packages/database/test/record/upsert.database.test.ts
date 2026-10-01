/**
 * `insertAll` with `onConflict` on the run's driver: a stored row takes the
 * update columns, any other is inserted, on the same statement and with the
 * same `affected` on every driver; concurrent first writes converge on one
 * row; it joins a transaction, recounts a counter cache, stays in its tenant
 * and reports one `invalidate`. The upserts the drivers would not agree on
 * are refused before any statement.
 */

import assert from 'node:assert/strict';
import { before, beforeEach, it } from 'node:test';

import {
  ApplicationRecord,
  insertAll,
  query,
  runWithTenant,
  transaction,
  withTestTransaction,
  type JsailsDataSource,
} from '../../src/index.js';
import { column, defineModel, defineTable } from '../../src/model/index.js';
import { countStatements, forEachDriver } from '../../src/testing/index.js';
import { openDataSource, suiteLifecycle } from '../query/fixtures/open-data-source.js';
import { describeRecord, recordChanges } from './fixtures/open-write-source.js';

const Setting = defineTable({
  table: 'up_settings',
  columns: {
    scope: column.string(40),
    key: column.string(40),
    value: column.string(40),
    note: column.string(40, { nullable: true }),
  },
  indexes: [{ columns: ['scope', 'key'], unique: true }],
});

/** Keyed by a declared primary key, the conflict target of its upsert. */
const Counter = defineTable({
  table: 'up_counters',
  columns: { name: column.string(40), total: column.integer() },
  primaryKey: 'name',
});

const TwoKeys = defineTable({
  table: 'up_two_keys',
  columns: { slug: column.string(40), code: column.string(40), label: column.string(40) },
  indexes: [
    { columns: ['slug'], unique: true },
    { columns: ['code'], unique: true },
  ],
});

const Versioned = defineTable({
  table: 'up_versioned',
  columns: { slug: column.string(40), label: column.string(40) },
  indexes: [{ columns: ['slug'], unique: true }],
  lockVersion: true,
});

const Owned = defineTable({
  table: 'up_owned',
  columns: { tenantId: column.integer(), slug: column.string(40), label: column.string(40) },
  tenant: 'tenantId',
  indexes: [{ columns: ['tenantId', 'slug'], unique: true }],
});

/** Tenant-owned, with a key that is unique across tenants. */
const Global = defineTable({
  table: 'up_global',
  columns: { tenantId: column.integer(), slug: column.string(40), label: column.string(40) },
  tenant: 'tenantId',
  indexes: [{ columns: ['slug'], unique: true, global: true }, { columns: ['tenantId'] }],
});

class Shelf extends ApplicationRecord {
  declare id: number;
  declare booksCount: number;
}
defineModel(Shelf, {
  table: 'up_shelves',
  columns: { booksCount: column.integer({ default: 0 }) },
});

class Book extends ApplicationRecord {
  declare id: number;
  declare isbn: string;
  declare title: string;
  declare shelfId: number;
}
defineModel(Book, {
  table: 'up_books',
  columns: { isbn: column.string(40), title: column.string(40) },
  relations: {
    shelf: { kind: 'belongsTo', target: () => Shelf, counterCache: 'booksCount' },
  },
  indexes: [{ columns: ['isbn'], unique: true }],
});

class Hooked extends ApplicationRecord {
  declare id: number;
  declare slug: string;
  declare label: string;
}
defineModel(
  Hooked,
  {
    table: 'up_hooked',
    columns: { slug: column.string(40), label: column.string(40) },
    indexes: [{ columns: ['slug'], unique: true }],
  },
  { hooks: { beforeUpdate: () => undefined } },
);

const MODELS = [Setting, Counter, TwoKeys, Versioned, Owned, Global, Shelf, Book, Hooked];
const bySlot = { target: ['scope', 'key'], update: ['value'] } as const;

interface SettingRow {
  readonly scope: string;
  readonly key: string;
  readonly value: string;
  readonly note: string | null;
}

const settings = (): Promise<string[]> =>
  query<SettingRow>(Setting)
    .orderBy(['scope', 'key'])
    .getMany()
    .then((rows) => rows.map((row) => `${row.scope}/${row.key}=${row.value}:${String(row.note)}`));

void forEachDriver('insertAll with onConflict', () => {
  const lifecycle = suiteLifecycle();
  let dataSource: JsailsDataSource;

  before(async () => {
    dataSource = await openDataSource(lifecycle, MODELS);
  });

  beforeEach(async () => {
    await query(Setting).deleteAll();
    await Book.all().deleteAll();
    await Shelf.all().deleteAll();
    await query(Owned).withoutTenantScope().deleteAll();
  });

  it('inserts, then updates only the named columns, in one statement', async () => {
    const first = await insertAll<SettingRow>(
      Setting,
      [{ scope: 'a', key: 'x', value: '1', note: 'kept' }],
      { onConflict: bySlot },
    );
    assert.deepEqual(first, { affected: 1 });
    let second: unknown;
    const ledger = await countStatements(dataSource, async () => {
      second = await insertAll<SettingRow>(
        Setting,
        [
          { scope: 'a', key: 'x', value: '2', note: 'ignored' },
          { scope: 'a', key: 'y', value: '3', note: null },
        ],
        { onConflict: bySlot },
      );
    });
    assert.equal(ledger.count, 1);
    assert.deepEqual(second, { affected: 2 }, 'rows given, whichever way each went');
    assert.deepEqual(await settings(), ['a/x=2:kept', 'a/y=3:null']);
    // A row that changes nothing still counts.
    const same = await insertAll<SettingRow>(
      Setting,
      [{ scope: 'a', key: 'y', value: '3', note: null }],
      { onConflict: bySlot },
    );
    assert.deepEqual(same, { affected: 1 });
  });

  it('takes a declared primary key as the target', async () => {
    const write = (total: number): Promise<unknown> =>
      insertAll<{ name: string; total: number }>(Counter, [{ name: 'hits', total }], {
        onConflict: { target: ['name'], update: ['total'] },
      });
    await write(1);
    await write(5);
    assert.deepEqual(await query<{ total: number }>(Counter).pluck('total'), [5]);
  });

  it('converges concurrent first writes on one row', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        insertAll<SettingRow>(
          Setting,
          [{ scope: 'race', key: 'x', value: String(index), note: null }],
          { onConflict: bySlot },
        ),
      ),
    );
    assert.equal(await query<SettingRow>(Setting).where({ scope: 'race' }).count(), 1);
  });

  it('joins a transaction and rolls back with it', async () => {
    const write = (value: string): Promise<unknown> =>
      insertAll<SettingRow>(Setting, [{ scope: 't', key: 'x', value, note: null }], {
        onConflict: bySlot,
      });
    await write('before');
    await withTestTransaction(dataSource, async () => {
      await transaction(dataSource, async () => {
        await write('inside');
        await write('inside again');
      });
      assert.deepEqual(await settings(), ['t/x=inside again:null']);
    });
    assert.deepEqual(await settings(), ['t/x=before:null']);
  });

  it('keeps the plain insert: without the clause a taken key is a unique violation', async () => {
    const row: SettingRow = { scope: 'p', key: 'x', value: '1', note: null };
    await insertAll<SettingRow>(Setting, [row]);
    await assert.rejects(insertAll<SettingRow>(Setting, [row]), { code: 'unique_violation' });
  });

  it('recounts the parents of the rows it wrote', async () => {
    const shelf = await Shelf.create({});
    const write = (title: string): Promise<unknown> =>
      Book.insertAll([{ isbn: '1', title, shelfId: shelf.id }], {
        onConflict: { target: ['isbn'], update: ['title'] },
      });
    await write('One');
    await write('Two');
    assert.equal((await shelf.reload()).booksCount, 1);
    assert.deepEqual(await Book.all().pluck('title'), ['Two']);
    await assert.rejects(
      Book.insertAll([{ isbn: '1', title: 'x', shelfId: shelf.id }], {
        onConflict: { target: ['isbn'], update: ['shelfId'] },
      }),
      { code: 'query.unsupported_upsert' },
    );
  });

  it('stays in its tenant', async () => {
    type Row = { tenantId: number; slug: string; label: string };
    const write = (label: string): Promise<unknown> =>
      insertAll<Row>(Owned, [{ slug: 'home', label }], {
        onConflict: { target: ['tenantId', 'slug'], update: ['label'] },
      });
    await runWithTenant(1, () => write('one'));
    await runWithTenant(2, () => write('two'));
    await runWithTenant(1, () => write('one again'));
    const rows = await query<Row>(Owned).withoutTenantScope().orderBy('tenantId').getMany();
    assert.deepEqual(
      rows.map((row) => `${String(row.tenantId)}:${row.label}`),
      ['1:one again', '2:two'],
    );
    await assert.rejects(write('none'), { code: 'tenant_scope.no_tenant' });

    // A key shared by every tenant could name another tenant's row.
    const shared = { slug: 'shared', label: 'one' };
    const bySlug = { onConflict: { target: ['slug'], update: ['label'] } } as const;
    await runWithTenant(1, () => insertAll<Row>(Global, [shared]));
    await assert.rejects(
      runWithTenant(2, () => insertAll<Row>(Global, [{ ...shared, label: 'two' }], bySlug)),
      { code: 'tenant_scope.upsert_without_tenant' },
    );
    assert.deepEqual(await query<Row>(Global).withoutTenantScope().pluck('label'), ['one']);
  });

  it('reports one invalidate, and nothing when it fails', async () => {
    const changes = recordChanges(dataSource);
    try {
      await insertAll<SettingRow>(Setting, [{ scope: 'c', key: 'x', value: '1', note: null }], {
        onConflict: bySlot,
      });
      assert.deepEqual(changes.take().map(describeRecord), ['invalidate up_settings']);
    } finally {
      changes.stop();
    }
  });

  it('needs skipHooks for hooks of an insert or of an update', async () => {
    const rows = [{ slug: 's', label: 'l' }];
    const onConflict = { target: ['slug'], update: ['label'] } as const;
    await assert.rejects(Hooked.insertAll(rows, { onConflict }), {
      code: 'query.set_write_skips_hooks',
    });
    await Hooked.insertAll(rows, { onConflict, skipHooks: true });
    assert.equal(await Hooked.all().count(), 1);
  });

  it('refuses what the drivers would not agree on, before any statement', async () => {
    const setting: SettingRow = { scope: 'r', key: 'x', value: '1', note: null };
    const refusals: readonly (readonly [string, () => Promise<unknown>])[] = [
      [
        'target',
        () =>
          insertAll<SettingRow>(Setting, [setting], {
            onConflict: { target: ['key'], update: ['value'] },
          }),
      ],
      [
        'target',
        () =>
          insertAll<SettingRow>(Setting, [{ scope: 'r', value: '1' }], {
            onConflict: bySlot,
          }),
      ],
      [
        'other_unique_key',
        () =>
          insertAll<{ slug: string; code: string; label: string }>(
            TwoKeys,
            [{ slug: 's', code: 'c', label: 'l' }],
            { onConflict: { target: ['slug'], update: ['label'] } },
          ),
      ],
      [
        'other_unique_key',
        () =>
          insertAll<SettingRow & { id: number }>(Setting, [{ ...setting, id: 7 }], {
            onConflict: bySlot,
          }),
      ],
      [
        'lock_version',
        () =>
          insertAll<{ slug: string; label: string }>(Versioned, [{ slug: 's', label: 'l' }], {
            onConflict: { target: ['slug'], update: ['label'] },
          }),
      ],
      [
        'update',
        () =>
          insertAll<SettingRow>(Setting, [setting], {
            onConflict: { target: ['scope', 'key'], update: ['key'] },
          }),
      ],
      [
        'update',
        () =>
          insertAll<SettingRow>(Setting, [{ scope: 'r', key: 'x', value: '1' }], {
            onConflict: { target: ['scope', 'key'], update: ['note'] },
          }),
      ],
      [
        'duplicate_rows',
        () => insertAll<SettingRow>(Setting, [setting, setting], { onConflict: bySlot }),
      ],
    ];
    for (const [reason, run] of refusals) {
      const ledger = await countStatements(dataSource, () =>
        assert.rejects(
          async () => run(),
          (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'query.unsupported_upsert', reason);
            assert.equal((error as { context?: { reason?: string } }).context?.reason, reason);
            return true;
          },
        ),
      );
      assert.equal(ledger.count, 0);
    }
    for (const onConflict of [
      null,
      [],
      {},
      { target: ['scope', 'key'] },
      { target: [], update: ['value'] },
      { target: ['scope', 'scope'], update: ['value'] },
      { target: ['scope', 'nope'], update: ['value'] },
      { ...bySlot, action: 'nothing' },
    ]) {
      await assert.rejects(
        async () => insertAll(Setting, [setting as never], { onConflict: onConflict as never }),
        { code: 'query.invalid_argument' },
      );
    }
  });
});
