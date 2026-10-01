/**
 * The app stages a command opens: what the process says about the plugins the
 * graph left out.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import type { DefinedCommandNeeds } from '../../src/cli/define-command.js';
import { openStages } from '../../src/cli/stages.js';

const dir = mkdtempSync(join(tmpdir(), 'jsails-stages-'));
after(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(
  join(dir, 'jsails.app.js'),
  `export default {
  port: 0,
  plugins: {
    activation: { mode: 'managed' },
    sources: [
      {
        name: 'fixtures',
        resolve: async () => ({
          plugins: [],
          issues: [
            { plugin: 'acme', code: 'load_failed' },
            { plugin: 'other', code: 'not_granted', permission: 'mail.send' },
          ],
        }),
      },
    ],
  },
};
`,
);

/** The plugin warnings of opening `needs`, which a process emits a turn later. */
async function warningsOf(needs: DefinedCommandNeeds): Promise<readonly string[]> {
  const warnings: string[] = [];
  const listener = (warning: Error): void => {
    if ((warning as { readonly code?: string }).code === 'JSAILS_PLUGIN_SKIPPED') {
      warnings.push(warning.message);
    }
  };
  process.on('warning', listener);
  try {
    const stages = await openStages(needs, {
      cwd: dir,
      configPath: 'jsails.app.js',
      env: { NODE_ENV: 'test' },
    });
    await stages.close();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('warning', listener);
  }
  return warnings;
}

describe('openStages', () => {
  const stages: readonly (readonly [string, DefinedCommandNeeds])[] = [
    ['plugins', 'plugins'],
    ['services', { services: [] }],
    ['kernel', { kernel: ['worker'] }],
  ];
  for (const [stage, needs] of stages) {
    it(`warns once of each plugin the graph left out (${stage})`, async () => {
      assert.deepEqual(await warningsOf(needs), [
        'plugin acme was left out: load_failed',
        'plugin other was left out: not_granted (mail.send)',
      ]);
    });
  }

  it('resolves no plugin for a command that needs the app only', async () => {
    assert.deepEqual(await warningsOf('app'), []);
  });
});
