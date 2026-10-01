import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createServiceToken } from '../../../src/extensions/services.js';
import { declarationNeeds } from '../../../src/plugins/capability/declarations.js';
import { envVar } from '../../../src/plugins/contract/option-schemas.js';

const NOTHING = {
  env: undefined,
  declaresSubstrate: false,
  contributes: [],
  requires: [],
  provides: [],
} as const;

describe('declarationNeeds', () => {
  it('needs nothing of a plugin that declares nothing', () => {
    assert.deepEqual(declarationNeeds('shop', NOTHING), { permissions: [], refused: [] });
  });

  it('asks one permission per variable, slot, required and provided service', () => {
    const mail = createServiceToken('mail', { permission: 'mail.send' });
    const needs = declarationNeeds('shop', {
      env: { SHOP_KEY: envVar.secret(), SHOP_URL: envVar.string() },
      declaresSubstrate: false,
      contributes: ['schema', 'jobs', 'schedules'],
      requires: [mail],
      provides: [createServiceToken('shop.cart')],
    });
    assert.deepEqual(needs, {
      permissions: [
        'env.read:SHOP_KEY',
        'env.read:SHOP_URL',
        'data.own',
        'jobs.define',
        'jobs.schedule',
        'mail.send',
        'services.provide',
      ],
      refused: [],
    });
  });

  it('asks services.replace for a name outside the plugin own', () => {
    const needs = declarationNeeds('shop', { ...NOTHING, provides: [createServiceToken('mail')] });
    assert.deepEqual(needs.permissions, ['services.provide', 'services.replace']);
  });

  it('refuses what no permission allows', () => {
    const needs = declarationNeeds('shop', {
      ...NOTHING,
      declaresSubstrate: true,
      contributes: ['release'],
      requires: [createServiceToken('database')],
    });
    assert.deepEqual([...needs.refused].sort(), ['release', 'service', 'substrate']);
  });
});
