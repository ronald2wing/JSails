import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ceilingCovers, compileCeiling } from '../../../src/plugins/permissions/index.js';

describe('permission ceilings', () => {
  it('accepts registered permissions and id:* for scoped ones', () => {
    const ceiling = compileCeiling(['mail.send', 'net.fetch:*', 'data.read:Post'])!;
    assert.ok(ceilingCovers(ceiling, 'mail.send'));
    assert.ok(ceilingCovers(ceiling, 'net.fetch:api.example.com'));
    assert.ok(ceilingCovers(ceiling, 'data.read:Post'));
    assert.ok(!ceilingCovers(ceiling, 'data.read:User'));
    assert.ok(!ceilingCovers(ceiling, 'http.routes'));
    assert.ok(!ceilingCovers(ceiling, 'net.fetch'));
  });

  for (const entries of [
    ['mail.send:*'],
    ['unknown.permission'],
    ['net.fetch'],
    ['mail.send', 'mail.send'],
    'mail.send',
    [1],
    Array.from({ length: 201 }, (_, index) => `net.fetch:h${index}.example.com`),
  ]) {
    it(`refuses the ceiling ${JSON.stringify(entries).slice(0, 40)}`, () => {
      assert.equal(compileCeiling(entries), undefined);
    });
  }
});
