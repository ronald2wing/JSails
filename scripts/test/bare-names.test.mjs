/** Tests for the starter verification's bare-name scan. */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { STARTER_PRESETS } from '../check-access.mjs';
import {
  checkBareNames,
  checkFixtureBareNames,
  guardScript,
  tableNames,
} from '../verify-starter/bare-names.mjs';
import { FIXTURES } from '../verify-starter/fixtures.mjs';

const root = mkdtempSync(join(tmpdir(), 'jsails-bare-names-'));
after(() => rmSync(root, { recursive: true, force: true }));

function app(files) {
  const dir = mkdtempSync(join(root, 'app-'));
  const symbols = [
    'export default {',
    '  version: 1,',
    "  symbols: [{ name: 'useState', sides: 'both', from: 'preact/hooks', load: () => import('preact/hooks') }],",
    '};',
    '',
  ].join('\n');
  for (const [path, text] of Object.entries({ 'dist/symbols.js': symbols, ...files })) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('a built app with every name imported passes', async () => {
  const dir = app({
    'dist/a.js': "import { useState } from 'preact/hooks';\nuseState();\n",
    'public/assets/app.js': 'function useState() {} useState();\n',
  });
  assert.equal(await checkBareNames(dir), '1 names, none free in 3 modules');
  assert.deepEqual(await tableNames(dir), ['useState']);
});

test('a name left free fails, naming the module', async () => {
  const dir = app({ 'dist/pages/a.js': 'useState();\n', 'public/assets/app.js': 'useState();\n' });
  await assert.rejects(
    checkBareNames(dir),
    /dist\/pages\/a\.js: useState.*assets\/app\.js: useState/,
  );
});

test('a compiled .mjs module is scanned too', async () => {
  const dir = app({ 'dist/jobs/a.job.mjs': 'useState();\n' });
  await assert.rejects(checkBareNames(dir), /dist\/jobs\/a\.job\.mjs: useState/);
});

test('every preset is scanned, and every one with an app is assembled under the guard', async () => {
  const presets = (fixtures) => fixtures.map((fixture) => fixture.preset.slice(2)).sort();
  assert.deepEqual(presets(FIXTURES), [...STARTER_PRESETS, 'cli'].sort());
  const assembling = FIXTURES.filter((fixture) => fixture.assembles);
  assert.deepEqual(presets(assembling), [...STARTER_PRESETS].sort());

  const built = FIXTURES.map((fixture) => ({ ...fixture, dir: app({ 'dist/a.js': '1;\n' }) }));
  const guarded = [];
  const guard = async (script, fixture) => {
    assert.match(script, /"useState"/);
    guarded.push(fixture);
    return { stdout: 'BARE_NAMES_OK' };
  };
  const summary = await checkFixtureBareNames(built, guard);
  assert.equal(summary.split('; ').length, FIXTURES.length);
  assert.deepEqual(presets(guarded), [...STARTER_PRESETS].sort());

  writeFileSync(join(built.at(-1).dir, 'dist/a.js'), 'useState();\n');
  await assert.rejects(checkFixtureBareNames(built, guard), /dist\/a\.js: useState/);
  await assert.rejects(
    checkFixtureBareNames(built, async () => ({ stdout: '' })),
    /the bare-name guard of jsails-verify-fixture did not finish/,
  );
});

test('the stage runs once every fixture is checked', () => {
  const index = readFileSync(new URL('../verify-starter/index.mjs', import.meta.url), 'utf8');
  for (const { checkStage } of FIXTURES) assert.ok(index.includes(`'${checkStage}'`), checkStage);
  assert.match(
    index,
    /run\('bare-names', \{ after: FIXTURES\.map\(\(fixture\) => fixture\.checkStage\) \}, \(\) =>\s+checkFixtureBareNames\(FIXTURES,/,
  );
});

test('an app that was not built fails', async () => {
  const dir = mkdtempSync(join(root, 'unbuilt-'));
  await assert.rejects(checkBareNames(dir), /was not built/);
});

test('the guard script holds the names of the table', async () => {
  assert.match(guardScript(await tableNames(app({}))), /\["useState"\]/);
});
