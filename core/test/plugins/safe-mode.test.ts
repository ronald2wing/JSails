import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readSafeMode, SAFE_MODE_ENV } from '../../src/plugins/safe-mode.js';

describe('readSafeMode', () => {
  it('is off when the variable is unset or plainly off', () => {
    assert.equal(readSafeMode({}), false);
    for (const value of ['', '0', 'false', 'FALSE', ' 0 ']) {
      assert.equal(readSafeMode({ [SAFE_MODE_ENV]: value }), false, JSON.stringify(value));
    }
  });

  it('is on for every other value, since it only takes code out of a process', () => {
    for (const value of ['1', 'true', 'yes', 'on', 'off', 'no']) {
      assert.equal(readSafeMode({ [SAFE_MODE_ENV]: value }), true, value);
    }
  });
});
