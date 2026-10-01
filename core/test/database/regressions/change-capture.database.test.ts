/**
 * Critic prediction "live capture silently drops set-form writes", on every
 * driver: a set-form write (`Model.update(criteria, set)`,
 * `repository.increment`) carries no entity to read a key off, and still has to
 * reach live subscribers. It is reported as an `invalidate` of its collection,
 * with no further read.
 */

import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, it } from 'node:test';

import { BaseEntity, Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

import type { JsailsDataSource } from '../../../src/database/data-source.js';
import type { LiveChange } from '../../../src/live/change-record.js';
import { openMatrixDataSource } from './matrix-database.js';

function makeCounter() {
  @Entity('regression_counters')
  class Counter extends BaseEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({ type: 'varchar', length: 100 })
    label!: string;

    @Column({ type: 'integer', default: 0 })
    hits!: number;
  }
  return Counter;
}

function capture(dataSource: JsailsDataSource, target: unknown, changes: LiveChange[]): void {
  dataSource.liveCapture.listen((batch) => changes.push(...batch), {
    targets: () => new Set([target]),
    onError: (error) => {
      throw error;
    },
  });
}

describe('live change capture of set-form writes', () => {
  it('a record save is captured by its key', async (t) => {
    const Counter = makeCounter();
    const dataSource = await openMatrixDataSource(t, { entities: [Counter] });
    const counter = await Counter.create({ label: 'before' }).save();
    const changes: LiveChange[] = [];
    capture(dataSource, Counter, changes);

    counter.label = 'after';
    await counter.save();
    await nextTurn();

    assert.deepEqual(changes, [
      { collection: 'regression_counters', op: 'upsert', key: [counter.id] },
    ]);
  });

  it('Model.update(criteria, set) is captured', async (t) => {
    const Counter = makeCounter();
    const dataSource = await openMatrixDataSource(t, { entities: [Counter] });
    const counter = await Counter.create({ label: 'before' }).save();
    const changes: LiveChange[] = [];
    capture(dataSource, Counter, changes);

    await Counter.update({ id: counter.id }, { label: 'after' });
    await nextTurn();

    assert.deepEqual(
      changes,
      [{ collection: 'regression_counters', op: 'invalidate' }],
      'the committed update reached no live subscriber',
    );
  });

  it('repository.increment is captured', async (t) => {
    const Counter = makeCounter();
    const dataSource = await openMatrixDataSource(t, { entities: [Counter] });
    const counter = await Counter.create({ label: 'counted' }).save();
    const changes: LiveChange[] = [];
    capture(dataSource, Counter, changes);

    await dataSource.getRepository(Counter).increment({ id: counter.id }, 'hits', 1);
    await nextTurn();

    assert.deepEqual(
      changes,
      [{ collection: 'regression_counters', op: 'invalidate' }],
      'the committed increment reached no live subscriber',
    );
  });
});
