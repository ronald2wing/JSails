/**
 * Tests for the content highlighter: a fence highlights the same on a starved
 * machine as on an idle one, since tokenizing has no time limit.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { highlightCode } from '../src/highlight.js';

const CODE =
  "startClient().catch((error: unknown) => {\n  console.error('jsails: client startup failed', error);\n});\n";

describe('highlightCode', () => {
  it('highlights the same when every clock read finds a second gone', async (t) => {
    const idle = await highlightCode(CODE, 'ts');
    let now = Date.now();
    t.mock.method(Date, 'now', () => (now += 1000));
    const starved = await highlightCode(CODE, 'ts');
    t.mock.restoreAll();
    assert.equal(starved, idle);
    assert.match(idle, /=&gt;|=>/);
  });
});
