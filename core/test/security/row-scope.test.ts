/**
 * Row scopes in memory: the evaluator against a reference that knows only
 * truth tables, on generated scopes and records; the canonical text, which is
 * shared only by scopes that decide alike; three-valued logic on null,
 * missing and mistyped columns; and what the builders refuse.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  canonicalRowScope,
  evaluateRowScope,
  isRowScope,
  rowScope,
  RowScopeErrors,
  type RowScope,
} from '../../src/security/row-scope.js';
import { forEachSeed, type SeededRandom } from '../../src/testing/seeded-random.js';

interface Row {
  id: number;
  size: bigint | null;
  ownerId: string | null;
  pinned: boolean | null;
  at: Date | null;
}

type Column = keyof Row;

const VALUES: { readonly [K in Column]: readonly Exclude<Row[K], null>[] } = {
  id: [-1, 0, 2, 3.5],
  size: [-1n, 0n, 2n ** 53n + 1n],
  ownerId: ['', 'a', 'B', 'é', '￮', '\u{1f600}'],
  pinned: [true, false],
  at: [new Date(0), new Date(1), new Date('2026-01-02T03:04:05.006Z')],
};
const COLUMNS = Object.keys(VALUES) as Column[];
const COMPARISONS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] as const;

function generatedRow(random: SeededRandom): Partial<Row> {
  const row: Record<string, unknown> = {};
  for (const column of COLUMNS) {
    const kind = random.int(0, 8);
    if (kind === 0) continue;
    row[column] = kind === 1 ? null : random.pick<unknown>(VALUES[column]);
  }
  return row;
}

/** A condition on a row with its reference verdict: true, false or unknown. */
interface Case {
  readonly scope: RowScope<Row>;
  readonly expected: (row: Partial<Row>) => boolean | undefined;
}

/** The order of two values of a column, strings by their code points. */
function reference(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string') {
    const points = (text: string): number[] => Array.from(text, (c) => c.codePointAt(0) as number);
    const [left, right] = [points(a), points(b)];
    const at = left.findIndex((point, index) => point !== right[index]);
    if (at === -1) return left.length - right.length;
    return at >= right.length ? 1 : (left[at] as number) - (right[at] as number);
  }
  const [left, right] = [Number(a), Number(b)];
  return left - right;
}

const VERDICTS: { readonly [K in (typeof COMPARISONS)[number]]: (order: number) => boolean } = {
  eq: (order) => order === 0,
  ne: (order) => order !== 0,
  lt: (order) => order < 0,
  lte: (order) => order <= 0,
  gt: (order) => order > 0,
  gte: (order) => order >= 0,
};

function generatedCase(random: SeededRandom, depth: number): Case {
  const kind = depth === 0 ? random.int(0, 3) : random.int(0, 6);
  if (kind < 3) {
    const column = random.pick(COLUMNS);
    if (kind === 1) {
      return {
        scope: rowScope.isNull<Row>(column),
        expected: (row) => (row[column] === undefined ? undefined : row[column] === null),
      };
    }
    if (kind === 2) {
      const values = random.shuffle<unknown>(VALUES[column]).slice(0, random.int(0, 3));
      return {
        scope: rowScope.in(column, values as never[]),
        expected: (row) => {
          if (values.length === 0) return false;
          const actual = row[column];
          if (actual === undefined || actual === null) return undefined;
          return values.some((value) => reference(actual, value) === 0);
        },
      };
    }
    const ops = column === 'pinned' ? (['eq', 'ne'] as const) : COMPARISONS;
    const op = random.pick<(typeof COMPARISONS)[number]>(ops);
    const value = random.pick<unknown>(VALUES[column]);
    const build = rowScope[op] as (field: string, value: unknown) => RowScope<Row>;
    return {
      scope: build(column, value),
      expected: (row) => {
        const actual = row[column];
        if (actual === undefined || actual === null) return undefined;
        return VERDICTS[op](reference(actual, value));
      },
    };
  }
  if (kind === 3) {
    const item = generatedCase(random, depth - 1);
    return {
      scope: rowScope.not(item.scope),
      expected: (row) => {
        const truth = item.expected(row);
        return truth === undefined ? undefined : !truth;
      },
    };
  }
  const items = Array.from({ length: random.int(1, 4) }, () => generatedCase(random, depth - 1));
  const [first, ...rest] = items.map((item) => item.scope) as [RowScope<Row>, ...RowScope<Row>[]];
  const deciding = kind === 4;
  return {
    scope: deciding ? rowScope.or(first, ...rest) : rowScope.and(first, ...rest),
    expected: (row) => {
      const truths = items.map((item) => item.expected(row));
      if (truths.includes(deciding)) return deciding;
      return truths.includes(undefined) ? undefined : !deciding;
    },
  };
}

describe('evaluateRowScope', () => {
  it('equals the reference semantics, unknown hiding a row like false', async (t) => {
    await forEachSeed(t, (random) => {
      for (let round = 0; round < 300; round += 1) {
        const { scope, expected } = generatedCase(random, 4);
        for (let each = 0; each < 5; each += 1) {
          const row = generatedRow(random);
          assert.equal(
            evaluateRowScope(scope, row as Row),
            expected(row) === true,
            canonicalRowScope(scope),
          );
        }
      }
    });
  });

  it('answers unknown for a null, missing or mistyped column, negated or not', () => {
    const scope = rowScope.eq<Row, 'ownerId'>('ownerId', 'u1');
    for (const row of [
      {},
      { ownerId: null },
      { ownerId: 1 },
      { ownerId: ['u1'] },
      { ownerId: { toString: () => 'u1' } },
      { ownerId: new String('u1') },
    ]) {
      assert.equal(evaluateRowScope(scope, row as never), false);
      assert.equal(evaluateRowScope(rowScope.not(scope), row as never), false);
    }
    assert.equal(evaluateRowScope(rowScope.not(rowScope.isNull<Row>('at')), {} as never), false);
    assert.equal(
      evaluateRowScope(rowScope.lt<Row, 'at'>('at', new Date(1)), { at: 0 } as never),
      false,
    );
    assert.equal(evaluateRowScope(rowScope.gte<Row, 'id'>('id', 0), { id: NaN } as never), false);
  });

  it('decides a class instance by its properties, and no scope holds a non-object', () => {
    class Post {
      ownerId = 'u1';
    }
    const scope = rowScope.eq<Post, 'ownerId'>('ownerId', 'u1');
    assert.equal(evaluateRowScope(scope, new Post()), true);
    for (const record of [null, undefined, 'u1', 1]) {
      assert.equal(evaluateRowScope(scope, record as never), false);
    }
  });

  it('refuses an object of a scope shape that rowScope did not build', () => {
    const forged = { op: 'eq', field: 'ownerId', value: 'u1' } as unknown as RowScope<Row>;
    assert.equal(isRowScope(forged), false);
    for (const use of [
      () => evaluateRowScope(forged, { ownerId: 'u1' } as Row),
      () => canonicalRowScope(forged),
      () => rowScope.not(forged),
      () => rowScope.or(forged),
    ]) {
      assert.throws(
        use,
        (error: unknown) =>
          RowScopeErrors.is(error, 'invalid_scope') && error.context.problem === 'not_a_scope',
      );
    }
  });

  it('keeps a Date it was built with, whatever happens to the original', () => {
    const at = new Date(5);
    const scope = rowScope.eq<Row, 'at'>('at', at);
    at.setTime(9);
    assert.equal(evaluateRowScope(scope, { at: new Date(5) } as Row), true);
    assert.ok(Object.isFrozen(scope));
  });
});

describe('canonicalRowScope', () => {
  it('gives scopes of one text one meaning, over generated scopes', async (t) => {
    await forEachSeed(t, (random) => {
      const rows = Array.from({ length: 40 }, () => generatedRow(random) as Row);
      const meaning = new Map<string, string>();
      for (let round = 0; round < 600; round += 1) {
        const { scope } = generatedCase(random, 2);
        const text = canonicalRowScope(scope);
        const decided = rows.map((row) => Number(evaluateRowScope(scope, row))).join('');
        assert.equal(meaning.get(text) ?? decided, decided, text);
        meaning.set(text, decided);
      }
    });
  });

  it('ignores the order, repetition and nesting of items', () => {
    const a = rowScope.eq<Row, 'ownerId'>('ownerId', 'a');
    const b = rowScope.isNull<Row>('at');
    const c = rowScope.in<Row, 'id'>('id', [2, 1, 2]);
    const text = canonicalRowScope(rowScope.and(a, b, c));
    assert.equal(text, 'and(eq(ownerId,"a"),in(id,n1,n2),isNull(at))');
    assert.equal(canonicalRowScope(rowScope.and(c, rowScope.and(b, a), a)), text);
    assert.equal(canonicalRowScope(rowScope.not(rowScope.not(a))), canonicalRowScope(a));
    assert.equal(canonicalRowScope(rowScope.or(a)), canonicalRowScope(a));
    assert.equal(
      canonicalRowScope(rowScope.in<Row, 'ownerId'>('ownerId', ['a'])),
      'eq(ownerId,"a")',
    );
  });

  it('tells values of different types, and text that looks like syntax, apart', () => {
    const texts = [
      rowScope.eq('x' as never, '1' as never),
      rowScope.eq('x' as never, 1 as never),
      rowScope.eq('x' as never, 1n as never),
      rowScope.eq('x' as never, true as never),
      rowScope.eq('x' as never, new Date(1) as never),
      rowScope.eq('x' as never, 'a"),eq(y,"b' as never),
      rowScope.in('x' as never, ['a', 'b'] as never),
      rowScope.in('x' as never, ['a","b'] as never),
      rowScope.or(),
    ].map((scope) => canonicalRowScope(scope));
    assert.equal(new Set(texts).size, texts.length);
    assert.equal(
      canonicalRowScope(rowScope.eq<Row, 'id'>('id', -0)),
      canonicalRowScope(rowScope.eq<Row, 'id'>('id', 0)),
    );
  });
});

describe('rowScope', () => {
  const build = rowScope as unknown as Record<string, (...args: unknown[]) => unknown>;
  const refused: readonly (readonly [string, string, () => unknown])[] = [
    ['invalid_field', 'no name', () => build.eq?.('', 1)],
    ['invalid_field', 'a path', () => build.eq?.('a.b', 1)],
    ['invalid_field', 'what every record inherits', () => build.isNull?.('constructor')],
    ['invalid_field', 'not a string', () => build.isNull?.(1)],
    ['invalid_value', 'null', () => build.eq?.('a', null)],
    ['invalid_value', 'undefined', () => build.eq?.('a', undefined)],
    ['invalid_value', 'NaN', () => build.eq?.('a', NaN)],
    ['invalid_value', 'an infinity', () => build.lt?.('a', Infinity)],
    ['invalid_value', 'an invalid date', () => build.eq?.('a', new Date(NaN))],
    ['invalid_value', 'an object', () => build.eq?.('a', { instant: 1 })],
    ['invalid_value', 'a lone surrogate', () => build.eq?.('a', '\ud800')],
    ['invalid_value', 'an ordered boolean', () => build.lt?.('a', true)],
    ['invalid_value', 'a hole in a list', () => build.in?.('a', new Array(1))],
    ['invalid_list', 'no list', () => build.in?.('a', 'b')],
    ['empty_and', 'and of nothing', () => build.and?.()],
    ['not_a_scope', 'a plain item', () => build.and?.({ op: 'isNull', field: 'a' })],
    ['not_a_scope', 'nothing negated', () => build.not?.(undefined)],
  ];
  for (const [problem, what, make] of refused) {
    it(`refuses ${what}: ${problem}`, () => {
      assert.throws(
        make,
        (error: unknown) =>
          RowScopeErrors.is(error, 'invalid_scope') && error.context.problem === problem,
      );
    });
  }

  it('refuses a scope nested too deep', () => {
    let scope: RowScope<Row> = rowScope.isNull<Row>('at');
    assert.throws(() => {
      for (let depth = 0; depth < 64; depth += 1) scope = rowScope.not(scope);
    }, /too_deep/);
    assert.equal(evaluateRowScope(rowScope.or<Row>(), { id: 1 } as Row), false);
  });
});
