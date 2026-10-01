/**
 * The code the `.jsails` compiler generates passes the standard lint presets
 * (docs/design/sfc.md §4.2): every corpus app, linted through its shadows
 * with `@eslint/js` recommended and typescript-eslint's `strictTypeChecked`
 * and `stylisticTypeChecked` at their defaults, has no message in generated
 * code. An app on those presets therefore sees only what its own code says;
 * a message in a gap (an unused generated parameter, an empty generated
 * props type, a live mount's useless `null`) would reach it as a compiler bug
 * it cannot act on.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CORPUS_APP } from '../sfc/corpus.js';
import { ISLAND_APP } from '../sfc/island-corpus.js';
import { LIVE_APP } from '../sfc/live-corpus.js';
import { eslintConfig, lint, lintFixture } from './lint-fixture.js';

const CONFIG = eslintConfig(['strictTypeChecked', 'stylisticTypeChecked'], { js: true });

const CORPORA = { app: CORPUS_APP, islands: ISLAND_APP, live: LIVE_APP } as const;

describe('generated code under the standard presets', () => {
  for (const [name, corpus] of Object.entries(CORPORA)) {
    it(`leaves no message in generated code of the ${name} corpus`, async (t) => {
      const root = lintFixture(t, {
        'eslint.config.js': CONFIG,
        ...Object.fromEntries(corpus.map((file) => [file.path, file.source])),
      });
      const result = await lint(root, { patterns: [] });
      assert.deepEqual(result.untyped, []);
      assert.equal(result.failed, 0);
      assert.deepEqual(result.generated, []);
      assert.ok(
        result.messages.every(
          (message) => message.origin === 'source' && message.position !== null,
        ),
      );
    });
  }
});
