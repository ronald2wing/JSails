/**
 * The plugin across real processes, through the CLI: `jsails serve` and
 * `jsails work` of one app over the memory transport are each refused with
 * `kernel.adapter_not_shared` before anything starts, instead of dispatching
 * jobs no worker will ever see. `work` is the command this package's
 * manifest declares, found as an installed app finds it.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';

const cliPath = fileURLToPath(import.meta.resolve('jsails/package.json')).replace(
  /package\.json$/,
  'dist/src/cli/bin.cjs',
);

// Under this package's dist, so the app resolves both packages as an installed one does.
const fixture = mkdtempSync(join(fileURLToPath(new URL('../..', import.meta.url)), 'two-process-'));
after(() => rmSync(fixture, { recursive: true, force: true }));

writeFileSync(
  join(fixture, 'package.json'),
  JSON.stringify({ name: 'two-process', type: 'module', dependencies: { '@jsails/jobs': '*' } }),
);
writeFileSync(
  join(fixture, 'jsails.app.js'),
  `export default { host: '127.0.0.1', port: 0, plugins: { use: ['@jsails/jobs'] } };\n`,
);
mkdirSync(join(fixture, 'dist', 'jobs'), { recursive: true });
writeFileSync(
  join(fixture, 'dist', 'jobs', 'ping.job.js'),
  [
    `import { defineJob } from '@jsails/jobs';`,
    `import { z } from 'jsails/zod';`,
    `export default defineJob({ name: 'ping', schema: z.null(), handle: () => undefined });`,
    '',
  ].join('\n'),
);
writeFileSync(
  join(fixture, 'dist', 'manifest.js'),
  [
    'export default {',
    '  version: 1,',
    `  modules: { 'jobs/ping.job.ts': () => import('./jobs/ping.job.js') },`,
    '  pages: [],',
    '  api: [],',
    `  jobs: [{ name: 'ping', file: 'jobs/ping.job.ts' }],`,
    '  commands: [],',
    '  components: [],',
    '  hooks: {},',
    '};',
    '',
  ].join('\n'),
);

/** Run the compiled CLI in the fixture app to its end. */
function cli(
  ...args: string[]
): Promise<{ readonly code: number | null; readonly output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', JSAILS_ENV: 'test' };
  delete env['NODE_TEST_CONTEXT'];
  delete env['VALKEY_URL'];
  delete env['JSAILS_ENV_RESOLVED'];
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: fixture,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      output += chunk;
    });
  }
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('serve and work of one app over the memory transport', () => {
  test('are each refused before anything starts', async () => {
    const web = await cli('serve');
    assert.equal(web.code, 1, web.output);
    assert.match(web.output, /transport jobs is process-local, .*\(worker is elsewhere\)/);
    assert.doesNotMatch(web.output, /Serving at/);
    const worker = await cli('work');
    assert.equal(worker.code, 1, worker.output);
    assert.match(worker.output, /transport jobs is process-local, .*\(web is elsewhere\)/);
    assert.doesNotMatch(worker.output, /Worker started/);
  });

  test('a command that would dispatch into nowhere is refused', async () => {
    const dispatch = await cli('queue:dispatch', 'ping');
    assert.equal(dispatch.code, 1, dispatch.output);
    assert.match(dispatch.output, /keeps its jobs inside one process/);
  });
});
