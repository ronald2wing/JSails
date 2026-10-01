/**
 * `enclosingTransaction(model)`: found inside the transaction a statement on
 * the model would join (a savepoint's and a test transaction's included) and
 * nowhere else, without opening anything; and its `afterEnd`, which reports
 * once how the work that registered it ended.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ApplicationRecord,
  detached,
  enclosingTransaction,
  JsailsDataSource,
  resolveDatabaseConfig,
  transaction,
  withTestTransaction,
  type TransactionEnd,
} from '../../src/index.js';
import { column, defineModel } from '../../src/model/index.js';
import { createTestDataSource } from '../../src/testing/index.js';

class Widget extends ApplicationRecord {
  declare id: number;
  declare name: string;
}
defineModel(Widget, { table: 'e_widgets', columns: { name: column.string(40) } });

class Gadget extends ApplicationRecord {
  declare id: number;
}
defineModel(Gadget, { table: 'e_gadgets', columns: {} });

/** Register `name` on the enclosing transaction; its end lands in `ends` as `name:end`. */
function watch(ends: string[], name: string): void {
  const found = enclosingTransaction(Widget);
  assert.ok(found !== undefined);
  found.afterEnd((end: TransactionEnd) => {
    ends.push(`${name}:${end}`);
  });
}

const FAILURE = new Error('boom');
const fail = (): never => {
  throw FAILURE;
};

describe('enclosingTransaction', () => {
  it('is found only where a statement on the model would join a transaction', async (t) => {
    assert.equal(enclosingTransaction(Widget), undefined, 'a model nothing binds');
    const widgets = await createTestDataSource([Widget]);
    t.after(() => widgets.close());
    const gadgets = await createTestDataSource([Gadget]);
    t.after(() => gadgets.close());
    assert.equal(enclosingTransaction(Widget), undefined);
    let leftover: Promise<unknown> | undefined;
    let finish = (): void => undefined;
    const ended = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await transaction(widgets, async () => {
      assert.ok(enclosingTransaction(Widget));
      assert.equal(enclosingTransaction(Gadget), undefined, "another data source's");
      assert.equal(
        detached(() => enclosingTransaction(Widget)),
        undefined,
      );
      await transaction(widgets, () => assert.ok(enclosingTransaction(Widget)));
      leftover = ended.then(() => enclosingTransaction(Widget));
    });
    finish();
    assert.equal(await leftover, undefined, 'the transaction ended');
    await withTestTransaction(widgets, () => assert.ok(enclosingTransaction(Widget)));
    assert.throws(() => enclosingTransaction(class NotAModel {}), {
      code: 'data_source.not_a_model',
    });
  });

  it('opens nothing', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'enclosing-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'app.sqlite');
    const unopened = new JsailsDataSource({
      config: resolveDatabaseConfig({ file }, { env: {} }),
      models: [Widget],
    });
    t.after(() => unopened.close());
    const other = await createTestDataSource([Gadget]);
    t.after(() => other.close());
    await transaction(other, () => assert.equal(enclosingTransaction(Widget), undefined));
    assert.equal(existsSync(file), false);
  });

  it('reports the outermost commit, and a savepoint with it', async (t) => {
    const dataSource = await createTestDataSource([Widget]);
    t.after(() => dataSource.close());
    const ends: string[] = [];
    await transaction(dataSource, async () => {
      watch(ends, 'outer');
      await transaction(dataSource, () => watch(ends, 'kept'));
      await assert.rejects(
        transaction(dataSource, () => {
          watch(ends, 'undone');
          fail();
        }),
        FAILURE,
      );
      assert.deepEqual(ends, ['undone:rolled_back']);
    });
    assert.deepEqual(ends, ['undone:rolled_back', 'outer:committed', 'kept:committed']);
  });

  it('reports a rollback, a released savepoint included', async (t) => {
    const dataSource = await createTestDataSource([Widget]);
    t.after(() => dataSource.close());
    const ends: string[] = [];
    await assert.rejects(
      transaction(dataSource, async () => {
        await transaction(dataSource, () => watch(ends, 'released'));
        fail();
      }),
      FAILURE,
    );
    assert.deepEqual(ends, ['released:rolled_back']);
  });

  it('under a test transaction, commits with its own transactions and rolls back at the end', async (t) => {
    const dataSource = await createTestDataSource([Widget]);
    t.after(() => dataSource.close());
    const ends: string[] = [];
    await withTestTransaction(dataSource, async () => {
      watch(ends, 'test');
      await transaction(dataSource, () => watch(ends, 'app'));
      assert.deepEqual(ends, ['app:committed']);
    });
    assert.deepEqual(ends, ['app:committed', 'test:rolled_back']);
  });

  it('refuses a callback that is not a function', async (t) => {
    const dataSource = await createTestDataSource([Widget]);
    t.after(() => dataSource.close());
    await transaction(dataSource, () => {
      assert.throws(() => enclosingTransaction(Widget)?.afterEnd('later' as never), {
        code: 'transaction.invalid_arguments',
        context: { argument: 'callback' },
      });
    });
  });
});
