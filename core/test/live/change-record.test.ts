/**
 * Tests for the live layer's change record: `isLiveChange` gates what a reader
 * of a shared feed accepts from another process, so a malformed record must
 * fail closed; `keyScalars` is the one JSON form of a primary key; and the
 * record's type has no place for a row, a sequence or a time.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  invalidation,
  isLiveChange,
  keyScalars,
  type LiveChange,
} from '../../src/live/change-record.js';

describe('LiveChange', () => {
  it('has the collection, the operation and the key, and no other field', () => {
    // Compiles only while these are all the fields there are.
    const fields: Readonly<Record<keyof Required<LiveChange>, true>> = {
      collection: true,
      op: true,
      key: true,
    };
    type RowField = Extract<keyof LiveChange, 'row' | 'rows' | 'sequence' | 'id' | 'at'>;
    const none: [RowField] extends [never] ? true : false = true;
    assert.equal(none, true);
    assert.deepEqual(Object.keys(fields), ['collection', 'op', 'key']);
  });

  it('invalidation names the collection only', () => {
    const change = invalidation('posts');
    assert.deepEqual(change, { collection: 'posts', op: 'invalidate' });
    assert.ok(Object.isFrozen(change));
    assert.ok(isLiveChange(change));
  });
});

describe('isLiveChange', () => {
  it('accepts a keyed upsert and delete, and an unkeyed invalidate', () => {
    for (const change of [
      { collection: 'posts', op: 'upsert', key: [42] },
      { collection: 'posts', op: 'delete', key: ['a', 7, true] },
      { collection: 'posts', op: 'invalidate' },
    ]) {
      assert.equal(isLiveChange(change), true, JSON.stringify(change));
    }
  });

  it('accepts what survives JSON', () => {
    const change: LiveChange = { collection: 'posts', op: 'upsert', key: ['9007199254740993'] };
    assert.ok(isLiveChange(JSON.parse(JSON.stringify(change))));
  });

  it('rejects anything else', () => {
    for (const value of [
      null,
      undefined,
      42,
      'change',
      [],
      {},
      { collection: '', op: 'invalidate' },
      { collection: 7, op: 'invalidate' },
      { collection: 'posts', op: 'insert', key: [1] },
      { collection: 'posts', op: 'upsert' },
      { collection: 'posts', op: 'upsert', key: [] },
      { collection: 'posts', op: 'upsert', key: 1 },
      { collection: 'posts', op: 'delete', key: [{ id: 1 }] },
      { collection: 'posts', op: 'delete', key: [Number.NaN] },
      { collection: 'posts', op: 'invalidate', key: [1] },
    ]) {
      assert.equal(isLiveChange(value), false, JSON.stringify(value));
    }
  });
});

describe('keyScalars', () => {
  it('writes every key value as a JSON scalar, in order', () => {
    const key = keyScalars([
      7,
      'a',
      true,
      9007199254740993n,
      new Date('2026-01-02T03:04:05.678Z'),
      new Uint8Array([1, 2, 255]),
    ]);
    assert.deepEqual(key, [7, 'a', true, '9007199254740993', '2026-01-02T03:04:05.678Z', 'AQL/']);
    assert.ok(Object.isFrozen(key));
  });

  it('is undefined for a value with no JSON form, and for no value', () => {
    for (const values of [
      [],
      [undefined],
      [null],
      [1, { id: 1 }],
      [Number.NaN],
      [Symbol('id')],
      [new Date(Number.NaN)],
    ]) {
      assert.equal(keyScalars(values), undefined);
    }
  });
});
