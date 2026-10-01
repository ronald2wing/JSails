/**
 * `ModelQuery.shape`: a query states which of its methods shaped it, at any
 * depth of its conditions, and nothing it was not given.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import {
  dataHandle,
  JsailsDataSource,
  Q,
  query,
  resolveDatabaseConfig,
  type QueryShape,
} from '../../src/index.js';
import { MODELS, Post } from './fixtures/query-models.js';

const dataSource = new JsailsDataSource({
  config: resolveDatabaseConfig({ file: ':memory:' }, { env: {} }),
  models: MODELS,
});

const PLAIN: QueryShape = {
  model: Post,
  limited: false,
  skipping: false,
  locking: false,
  plainRows: false,
  loadsRelations: false,
  filtersRelations: false,
};

describe('ModelQuery.shape', () => {
  after(() => dataSource.close());

  it('of scalar conditions and an order is plain', () => {
    const scoped = query(Post)
      .where(Q.or({ status: 'live' }, Q.not({ views: { gt: 3 } })))
      .where({ publishedAt: null })
      .orderBy({ column: 'title' });
    assert.deepEqual(scoped.shape, PLAIN);
    assert.ok(Object.isFrozen(scoped.shape));
  });

  it('names each method that shaped the query', () => {
    const all = query(Post);
    const handle = dataHandle(dataSource, { models: [Post] });
    const shaped: readonly (readonly [string, { readonly shape: QueryShape }, object])[] = [
      ['limit', all.limit(3), { limited: true }],
      ['offset', all.limit(3).offset(1), { limited: true, skipping: true }],
      ['lock', all.lock(), { locking: true }],
      ['select', all.select('id'), { plainRows: true }],
      ['includes', all.includes({ author: true }), { loadsRelations: true }],
      ['whereHas', all.whereHas('author', { name: 'ada' }), { filtersRelations: true }],
      ['has', all.has('comments', '<', 2), { filtersRelations: true }],
      ['an owned query of a data handle', handle.query(Post), {}],
      ['a granted read of a data handle', handle.read(Post), { plainRows: true }],
    ];
    for (const [name, { shape }, expected] of shaped) {
      assert.deepEqual(shape, { ...PLAIN, ...expected }, name);
    }
  });
});
