/**
 * Data migration definitions, offline: what `defineDataMigration` refuses,
 * the frozen shape it returns, and the run order `orderDataMigrations`
 * computes (dependencies first, otherwise declaration order) with its
 * refusals of a repeated name, an unknown dependency and a cycle.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { orderDataMigrations } from '../../src/schema/data-migrations.js';
import { defineDataMigration, isDataMigration, SchemaErrors } from '../../src/schema/index.js';

function migration(name: string, dependencies: readonly string[] = []) {
  return defineDataMigration({ name, dependencies, up() {} });
}

describe('defineDataMigration', () => {
  it('freezes a checked definition with its defaults', () => {
    const defined = migration('2026_backfill.slugs');
    assert.ok(Object.isFrozen(defined));
    assert.ok(isDataMigration(defined));
    assert.equal(defined.transactional, true);
    assert.deepEqual(defined.dependencies, []);
    assert.equal(isDataMigration({ ...defined }), true, 'the brand is an own property');
    assert.equal(isDataMigration({ name: 'x', up() {} }), false);
  });

  it('refuses a malformed definition, naming only the field', () => {
    for (const [spec, field] of [
      [null, 'spec'],
      [{ name: '', up() {} }, 'name'],
      [{ name: 'has space', up() {} }, 'name'],
      [{ name: '_leading', up() {} }, 'name'],
      [{ name: 'x'.repeat(129), up() {} }, 'name'],
      [{ name: 'ok' }, 'up'],
      [{ name: 'ok', up() {}, transactional: 'yes' }, 'transactional'],
      [{ name: 'ok', up() {}, dependencies: 'other' }, 'dependencies'],
      [{ name: 'ok', up() {}, dependencies: ['bad name'] }, 'dependencies'],
    ] as const) {
      assert.throws(
        () => defineDataMigration(spec as never),
        (error: unknown) =>
          SchemaErrors.is(error, 'invalid_data_migration') && error.context.field === field,
        field,
      );
    }
  });
});

describe('orderDataMigrations', () => {
  it('runs dependencies first and keeps declaration order otherwise', () => {
    const ordered = orderDataMigrations([
      migration('c', ['b']),
      migration('a'),
      migration('b', ['a']),
      migration('d'),
    ]);
    assert.deepEqual(
      ordered.map((entry) => entry.name),
      ['a', 'b', 'c', 'd'],
    );
  });

  it('refuses what cannot be ordered', () => {
    for (const [list, code] of [
      [[{ name: 'raw', up() {} }], 'invalid_data_migration'],
      [[migration('a'), migration('a')], 'duplicate_data_migration'],
      [[migration('a', ['missing'])], 'unknown_dependency'],
      [[migration('a', ['b']), migration('b', ['a'])], 'dependency_cycle'],
      [[migration('a', ['a'])], 'dependency_cycle'],
    ] as const) {
      assert.throws(
        () => orderDataMigrations(list),
        (error: unknown) => SchemaErrors.is(error, code),
        code,
      );
    }
  });
});
