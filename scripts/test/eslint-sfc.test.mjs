/**
 * Tests for the `.jsails` lint fragment (`eslint/sfc.mjs`): in the
 * repository config a component's shadow under `.jsails/sfc` is linted, with
 * the typed rules, the shipped promise rules and `no-unnecessary-condition`, while the rest of
 * `.jsails/`, the bridges and the script companions stay ignored
 * (docs/design/sfc.md §4.2: ESLint cannot re-include a file below an ignored
 * directory, so the pattern ignores `.jsails/*` and takes `sfc/` back).
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ESLint } from 'eslint';

import { repoRoot } from '../workspaces.mjs';

const eslint = new ESLint({ cwd: repoRoot });
const at = (file) => join(repoRoot, file);

describe('the .jsails lint fragment', () => {
  it('lints the shadows and ignores the rest of .jsails/', async () => {
    for (const file of [
      'website/.jsails/sfc/pages/index.jsails.tsx',
      'core/templates/starter/.jsails/sfc/ui/card/card.jsails.tsx',
    ]) {
      assert.equal(await eslint.isPathIgnored(at(file)), false, file);
    }
    for (const file of [
      'website/.jsails/sfc/pages/index.d.jsails.ts',
      'website/.jsails/sfc/ui/card.jsails.script.ts',
      'website/.jsails/sfc/pages/index.jsails.map.json',
      'website/.jsails/register.d.ts',
      'website/.jsails/autoload.server.ts',
      'website/.jsails/index.json',
    ]) {
      assert.equal(await eslint.isPathIgnored(at(file)), true, file);
    }
  });

  it('gives a shadow the typed rules, the shipped promise rules and no-unnecessary-condition', async () => {
    const { rules } = await eslint.calculateConfigForFile(
      at('website/.jsails/sfc/pages/index.jsails.tsx'),
    );
    assert.deepEqual(rules['@typescript-eslint/no-floating-promises'], [2, { ignoreVoid: false }]);
    assert.equal(rules['no-void']?.[0], 2);
    assert.equal(rules['jsails/no-silent-rejection-handler']?.[0], 2);
    assert.equal(rules['@typescript-eslint/no-unnecessary-type-assertion']?.[0], 2);
    assert.equal(rules['@typescript-eslint/no-unnecessary-condition']?.[0], 2);
  });
});
