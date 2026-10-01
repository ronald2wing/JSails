/**
 * Tests for `planComponentFolder`, the split behind `jsails make --mfc`: a
 * generator's template comes out as the folder `jsails convert` would make,
 * which joins back to the same bytes and lowers without a diagnostic.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planComponentFolder } from '../../src/index.js';
import { joinSfc } from '../../src/sfc/layout.js';
import { lowerSfc } from '../../src/sfc/lower.js';
import { renderSfcTemplate } from '../sfc/core-runtime.js';

describe('planComponentFolder', () => {
  it('splits each generator template into a folder that joins back and lowers clean', async () => {
    const cases = [
      { type: 'page', shell: 'route-layout', component: 'pages/form-card.jsails' },
      { type: 'page', shell: 'ui-layout', component: 'pages/form-card.jsails' },
      { type: 'page', shell: 'standalone', component: 'pages/form-card.jsails' },
      { type: 'server-component', shell: 'standalone', component: 'components/form-card.jsails' },
    ] as const;
    for (const { type, shell, component } of cases) {
      const source = renderSfcTemplate(type, 'FormCard', shell);
      const files = await planComponentFolder(source, component);
      assert.ok(files !== undefined);
      const stem = component.slice(0, -'.jsails'.length);
      assert.deepEqual(
        files.map((file) => file.path),
        [`${stem}/form-card.jsails`, `${stem}/form-card.ts`],
      );
      const folder = { template: files[0]?.text ?? '', script: files[1]?.text ?? '' };
      const joined = joinSfc(folder, component);
      assert.ok(joined.ok);
      assert.equal(joined.source, source);
      const lowering = lowerSfc(folder, component);
      assert.deepEqual(lowering.diagnostics, []);
      assert.notEqual(lowering.shadow, null);
    }
  });

  it('plans nothing for a component that does not split', async () => {
    const twoStyles = '<template><p>x</p></template>\n<style>p{}</style>\n<style>a{}</style>\n';
    assert.equal(await planComponentFolder(twoStyles, 'ui/x.jsails'), undefined);
  });
});
