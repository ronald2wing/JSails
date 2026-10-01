import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { patternsOverlap } from '../../src/server/pattern-overlap.js';
import { patternSegments } from '../../src/server/route-meta.js';

describe('patternSegments', () => {
  it('splits outside braces only', () => {
    assert.deepEqual(patternSegments('/a/:x{b/c{1,2}}/d'), ['a', ':x{b/c{1,2}}', 'd']);
    assert.deepEqual(patternSegments('/a/:x{b/c'), ['a', ':x{b/c']);
    assert.deepEqual(patternSegments('/a}/b'), ['a}', 'b']);
  });
});

describe('patternsOverlap', () => {
  for (const [left, right] of [
    ['/', '/'],
    ['/a/b', '/a/b'],
    ['/a/:id', '/a/b'],
    ['/:x/b', '/a/:y'],
    ['/a/*', '/a'],
    ['/a/*', '/a/b/c'],
    ['/*', '/a'],
    ['/*', '/'],
    ['/:slug{.+}', '/a/b/c'],
    ['/a/:id?', '/a'],
    ['/a/:id?', '/a/b'],
    ['/a/*', '/:x/b/:y'],
    ['/:n{[0-9]+}', '/word'],
    ['/:x{admin/settings}', '/admin/settings'],
    ['/api/account/:x{settings/.+}', '/api/account/settings/billing'],
    ['/a/:x{b/c}/d', '/a/b/c/d'],
    ['/a/:x{[0-9]{2}/c}/d', '/a/12/c/d'],
    ['/a/:x{[0-9]{2}}/b', '/a/12/b'],
    ['/a/:x{b/c', '/a/b/c'],
    ['/:x/b:y', '/a/billing'],
    ['/:x/b*', '/a/billing'],
    ['/a/b|c', '/a/y'],
  ] as const) {
    it(`${left} meets ${right}`, () => {
      assert.equal(patternsOverlap(left, right), true);
      assert.equal(patternsOverlap(right, left), true);
    });
  }

  for (const [left, right] of [
    ['/', '/a'],
    ['/a', '/b'],
    ['/a/b', '/a'],
    ['/a/:id', '/a'],
    ['/a/:id', '/a/b/c'],
    ['/a/*', '/b/*'],
    ['/:slug{.+}', '/'],
    ['/:x/b', '/a/c'],
    ['/a/:x{b/c}', '/b/b/c'],
    ['/a/:x{[0-9]+}/edit', '/a/1/view'],
  ] as const) {
    it(`${left} and ${right} share no path`, () => {
      assert.equal(patternsOverlap(left, right), false);
      assert.equal(patternsOverlap(right, left), false);
    });
  }
});
