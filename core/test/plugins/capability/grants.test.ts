import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGrants, effectiveGrants } from '../../../src/plugins/capability/grants.js';
import { compileCeiling } from '../../../src/plugins/permissions/index.js';

const DECLARED = ['http.routes', 'mail.send', 'net.fetch:a.example.com', 'net.fetch:b.example.com'];

describe('effectiveGrants', () => {
  it('keeps what the manifest declares and the record grants', () => {
    const grants = effectiveGrants({
      declared: DECLARED,
      recorded: ['mail.send', 'net.fetch:b.example.com', 'data.own'],
      ceiling: undefined,
    });
    assert.deepEqual(grants.permissions, ['mail.send', 'net.fetch:b.example.com']);
    assert.equal(grants.has('data.own'), false, 'a record cannot grant what is not declared');
    assert.deepEqual(grants.scopes('net.fetch'), ['b.example.com']);
  });

  it('keeps only what the ceiling covers', () => {
    const grants = effectiveGrants({
      declared: DECLARED,
      recorded: DECLARED,
      ceiling: compileCeiling(['net.fetch:*']),
    });
    assert.deepEqual(grants.permissions, ['net.fetch:a.example.com', 'net.fetch:b.example.com']);
  });

  it('reads no wildcard in a record', () => {
    const grants = effectiveGrants({
      declared: DECLARED,
      recorded: ['net.fetch:*', '*', 'net.fetch'],
      ceiling: undefined,
    });
    assert.deepEqual(grants.permissions, []);
  });
});

describe('createGrants', () => {
  it('drops a permission the registry does not know', () => {
    assert.deepEqual(createGrants(['database.read', 'net.fetch', 'mail.send']).permissions, [
      'mail.send',
    ]);
  });
});
