/**
 * Row scopes on a real database, on the run's driver: for generated scopes
 * and rows, the rows a compiled scope selects are exactly those
 * `evaluateRowScope` admits (so a subset of them, with no divergence), alone
 * and negated. The domain holds every scalar column type, nulls, text whose
 * order differs between UTF-16 and code points, and cases a collation would
 * fold. What the two could read differently is refused at compile time, and
 * the tenant policy applies to a compiled scope as to any predicate.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { canonicalRowScope, evaluateRowScope, rowScope, type RowScope } from 'jsails/security';
import { forEachSeed, type SeededRandom } from 'jsails/testing';

import { createEngine, type Engine, type Row } from '../../src/engine/index.js';
import {
  compileRowScope,
  createStatementCatalog,
  decodeRow,
  encodeInsertRows,
  executeStatement,
  ir,
  runWithTenant,
  StatementErrors,
  type StatementCatalog,
  type Values,
} from '../../src/index.js';
import { column, defineModel } from '../../src/model/index.js';
import { pushSchema } from '../../src/schema/index.js';
import { forEachDriver, lastInFirstOut } from '../../src/testing/index.js';
import { matrixEngineConfig } from '../conformance/engine/fixtures/matrix-engine.js';
import { Author, MODELS as TENANT_MODELS, Post } from './fixtures/tenant-models.js';

class Scoped {
  declare id: number;
  declare name: string | null;
  declare body: string | null;
  declare count: number | null;
  declare ratio: number | null;
  declare big: bigint | null;
  declare flag: boolean | null;
  declare at: Date | null;
  declare day: string | null;
  declare clock: string | null;
  declare key: string | null;
  declare price: string | null;
  declare data: { readonly a: number } | null;
}

defineModel(Scoped, {
  table: 'rs_scoped',
  columns: {
    name: column.string(40, { nullable: true }),
    body: column.text({ nullable: true }),
    count: column.integer({ nullable: true }),
    ratio: column.float({ nullable: true }),
    big: column.bigint({ nullable: true }),
    flag: column.boolean({ nullable: true }),
    at: column.timestamp({ nullable: true }),
    day: column.date({ nullable: true }),
    clock: column.time({ nullable: true }),
    key: column.uuid({ nullable: true }),
    price: column.decimal(10, 2, { nullable: true }),
    data: column.json({ nullable: true }),
  },
});

const MODELS = [...TENANT_MODELS, Scoped];

const VALUES = {
  name: ['', 'a', 'A', 'b', 'é', 'e', 'a ', '%', '￮', '\u{1f600}'],
  body: ['', 'x', 'X', 'x\ny', "it's", '\u{1f600}', '￮'],
  count: [-1, 0, 1, 2147483647],
  ratio: [-0.5, 0, 0.1, 1e10],
  big: [-1n, 0n, 2n ** 53n + 1n],
  flag: [true, false],
  at: [new Date(0), new Date(1), new Date('2026-01-02T03:04:05.006Z')],
  day: ['2025-12-31', '2026-01-01'],
  clock: ['00:00:00.000', '23:59:59.999'],
  key: ['00000000-0000-4000-8000-000000000001', 'ffffffff-0000-4000-8000-000000000002'],
  price: ['0.00', '1.50', '10.00', '9.00'],
} as const;

type Compared = keyof typeof VALUES;
const COMPARED = Object.keys(VALUES) as Compared[];
const READ = ['id', ...COMPARED];
const ORDERED = ['lt', 'lte', 'gt', 'gte'] as const;

type Operator = (field: string, value: unknown) => RowScope<Scoped>;

function generatedScope(random: SeededRandom, depth: number): RowScope<Scoped> {
  const kind = depth === 0 ? random.int(0, 4) : random.int(0, 7);
  if (kind < 4) {
    const field = random.pick(COMPARED);
    const values: readonly unknown[] = VALUES[field];
    if (kind === 0) return rowScope.isNull<Scoped>(random.pick([field, 'data' as Compared]));
    if (kind === 1) {
      const some = random.shuffle(values).slice(0, random.int(0, 4));
      return rowScope.in(field, some as never[]);
    }
    const ordered = kind === 3 && field !== 'flag' && field !== 'price';
    const op = random.pick<'eq' | 'ne' | (typeof ORDERED)[number]>(
      ordered ? ORDERED : ['eq', 'ne'],
    );
    return (rowScope[op] as Operator)(field, random.pick(values));
  }
  if (kind === 4) return rowScope.not(generatedScope(random, depth - 1));
  const items = Array.from({ length: random.int(1, 4) }, () => generatedScope(random, depth - 1));
  const [first, ...rest] = items as [RowScope<Scoped>, ...RowScope<Scoped>[]];
  return kind === 5 ? rowScope.or(first, ...rest) : rowScope.and(first, ...rest);
}

function generatedRow(random: SeededRandom): Values<Scoped> {
  const entries = COMPARED.map((field) => [
    field,
    random.int(0, 5) === 0 ? null : random.pick<unknown>(VALUES[field]),
  ]);
  return {
    ...(Object.fromEntries(entries) as Values<Scoped>),
    data: random.int(0, 2) === 0 ? null : { a: 1 },
  };
}

interface Fixture {
  readonly engine: Engine;
  readonly catalog: StatementCatalog;
  insert<T>(
    model: typeof Scoped | typeof Post | typeof Author,
    rows: readonly Values<T>[],
  ): Promise<void>;
  select<T extends object>(
    model: typeof Scoped | typeof Post,
    table: string,
    scope?: RowScope<T>,
  ): Promise<T[]>;
}

async function fixture(t: Parameters<typeof matrixEngineConfig>[0]): Promise<Fixture> {
  const ordered = lastInFirstOut(t);
  const config = await matrixEngineConfig(ordered);
  await pushSchema({ config, models: MODELS }, { environment: 'development' });
  const engine = await createEngine(config);
  ordered.after(() => engine.close());
  const catalog = createStatementCatalog({ dialect: engine.dialect, models: MODELS });
  const run = async (statement: Parameters<typeof executeStatement>[2]) => {
    const conn = await engine.lease();
    try {
      return await executeStatement(conn, catalog, statement);
    } finally {
      await conn.release();
    }
  };
  return {
    engine,
    catalog,
    async insert(model, rows) {
      const codecs = catalog.codecs(model);
      const encoded = encodeInsertRows(codecs, rows);
      await run(ir.insert(codecs.spec.table, encoded.columns, encoded.rows));
    },
    async select<T extends object>(
      model: typeof Scoped | typeof Post,
      table: string,
      scope?: RowScope<T>,
    ) {
      const codecs = catalog.codecs(model);
      // A stored JSON value cannot be decoded on every driver yet (DAT-02's
      // entry in data.json): a scope asks only whether the column is null.
      const read = (row: Row): object =>
        model === Scoped
          ? { ...decodeRow(codecs, row, READ), data: row.data === null ? null : { a: 1 } }
          : decodeRow(codecs, row);
      const result = await run(
        ir.select(table, scope === undefined ? {} : { where: compileRowScope(codecs, scope) }),
      );
      return result.rows.map((row) => read(row) as T);
    },
  };
}

forEachDriver('row scopes on the database', () => {
  it('selects exactly the rows memory admits, with zero divergence', async (t) => {
    const f = await fixture(t);
    await forEachSeed(
      t,
      async (random) => {
        await f.insert<Scoped>(
          Scoped,
          Array.from({ length: 12 }, () => generatedRow(random)),
        );
        const rows = await f.select<Scoped>(Scoped, 'rs_scoped');
        for (let round = 0; round < 40; round += 1) {
          const scope = generatedScope(random, 3);
          for (const each of [scope, rowScope.not(scope)]) {
            const selected = (await f.select<Scoped>(Scoped, 'rs_scoped', each)).map(
              (row) => row.id,
            );
            const admitted = rows.filter((row) => evaluateRowScope(each, row)).map((row) => row.id);
            assert.deepEqual(
              selected.sort((a, b) => a - b),
              admitted.sort((a, b) => a - b),
              canonicalRowScope(each),
            );
          }
        }
      },
      { fixed: [1, 2, 42] },
    );
  });

  it('keeps the tenant policy on a statement a scope is part of', async (t) => {
    const f = await fixture(t);
    const post = (title: string): Values<Post> => ({ title, slug: 'one', status: 'live' });
    await runWithTenant(1, () => f.insert<Post>(Post, [post('first')]));
    await runWithTenant(2, () => f.insert<Post>(Post, [post('second')]));
    const everyRow = rowScope.not(rowScope.or<Post>());
    const own = await runWithTenant(1, () => f.select<Post>(Post, 'st_posts', everyRow));
    assert.deepEqual(
      own.map((row) => row.title),
      ['first'],
    );
    assert.deepEqual(await f.select<Post>(Post, 'st_posts', everyRow), []);
  });

  it('refuses a scope the database could read differently', async (t) => {
    const f = await fixture(t);
    const codecs = f.catalog.codecs(Scoped);
    const refused = (problem: string, scope: RowScope<Scoped>): void => {
      assert.throws(
        () => compileRowScope(codecs, scope),
        (error: unknown) =>
          StatementErrors.is(error, 'invalid_scope') && error.context.problem === problem,
        problem,
      );
    };
    refused('not_a_scope', { op: 'isNull', field: 'name' });
    refused('non_canonical_value', rowScope.eq<Scoped, 'price'>('price', '1.5'));
    refused(
      'non_canonical_value',
      rowScope.not(rowScope.in<Scoped, 'key'>('key', ['FFFFFFFF-0000-4000-8000-000000000002'])),
    );
    refused('unordered_column', rowScope.lt<Scoped, 'price'>('price', '2'));
    assert.throws(
      () => compileRowScope(codecs, rowScope.eq('data' as never, 'x' as never)),
      (error: unknown) => StatementErrors.is(error, 'unsupported_predicate'),
    );
    assert.throws(
      () => compileRowScope(codecs, rowScope.eq('missing' as never, 'x' as never)),
      (error: unknown) => StatementErrors.is(error, 'unknown_column'),
    );
    assert.throws(() => compileRowScope(codecs, rowScope.eq<Scoped, 'count'>('count', 0.5)));
    assert.deepEqual(compileRowScope(codecs, rowScope.isNull<Scoped>('name'), 's'), {
      op: 'null',
      column: { table: 's', column: 'name' },
    });
  });
});
