/**
 * Tests for `locateExternal` where the app's build is broken: a dependency's
 * command still runs, a name the app claims too stays ambiguous, and a name
 * only the app could declare reports the broken manifest.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { locateExternal } from '../../src/cli/command-lookup.js';
import { tempDir } from '../../src/testing/index.js';

/** A project whose dependency declares `tool:hi`, with the built manifest `manifest`. */
function project(t: TestContext, manifest: string | undefined): string {
  const root = tempDir(t);
  const write = (path: string, text: string): void => {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, text);
  };
  write(
    'package.json',
    JSON.stringify({ name: 'app', type: 'module', dependencies: { tools: '1.0.0' } }),
  );
  write(
    'node_modules/tools/package.json',
    JSON.stringify({
      name: 'tools',
      jsails: { commands: [{ name: 'tool:hi', summary: 'Say hi', module: 'tools' }] },
    }),
  );
  if (manifest !== undefined) write('dist/.jsails/manifest.js', manifest);
  return root;
}

const EMPTY = 'modules: {}, pages: [], api: [], jobs: [], commands: [], components: [], hooks: {}';

const BROKEN: Readonly<Record<string, string>> = {
  truncated: 'export default {',
  'of another version': `export default { version: 999, ${EMPTY} };\n`,
};

describe('locateExternal', () => {
  it('runs a dependency command in an unbuilt app', async (t) => {
    const found = await locateExternal('tool:hi', project(t, undefined));
    assert.equal(found?.kind, 'dependency');
  });

  for (const [label, manifest] of Object.entries(BROKEN)) {
    it(`runs a dependency command beside a manifest ${label}`, async (t) => {
      const found = await locateExternal('tool:hi', project(t, manifest));
      assert.equal(found?.kind, 'dependency');
    });

    it(`keeps a name the app built too ambiguous beside a manifest ${label}`, async (t) => {
      const root = project(t, manifest);
      mkdirSync(join(root, 'dist', 'commands', 'tool'), { recursive: true });
      writeFileSync(join(root, 'dist', 'commands', 'tool', 'hi.js'), 'export default {};\n');
      await assert.rejects(locateExternal('tool:hi', root), { code: 'cli.ambiguous_command' });
    });

    it(`reports a manifest ${label} for a name only the app could declare`, async (t) => {
      await assert.rejects(locateExternal('report', project(t, manifest)), /manifest/);
    });
  }

  it('reads what the app declares from a manifest that loads', async (t) => {
    const file = "'commands/tool/hi.ts'";
    const manifest = `export default { version: 1, modules: { ${file}: () => undefined }, pages: [], api: [], jobs: [], commands: [{ name: 'tool:hi', file: ${file} }], components: [], hooks: {} };\n`;
    await assert.rejects(locateExternal('tool:hi', project(t, manifest)), {
      code: 'cli.ambiguous_command',
    });
  });
});
