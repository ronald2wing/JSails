/**
 * Tests for the application manifest and its loaders: what a malformed
 * manifest is refused for, how a module reference resolves, and what an
 * unbuilt or a broken build answers.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { builtProjectLoader } from '../../src/kernel/built-project-loader.js';
import {
  defineAppManifest,
  EMPTY_APP_MANIFEST,
  ProjectErrors,
  resolveModuleRef,
  staticProjectLoader,
  type AppManifest,
} from '../../src/kernel/project-loader.js';
import { moduleRef } from '../../src/plugins/contract/module-ref.js';
import { tempDir } from '../../src/testing/index.js';

const load = (): Promise<unknown> => Promise.resolve({ default: 1 });

function manifest(parts: Partial<AppManifest> = {}): AppManifest {
  return {
    ...EMPTY_APP_MANIFEST,
    modules: { 'app/policies/post.tsx': load, 'commands/sync.ts': load },
    ...parts,
  };
}

function writeManifest(root: string, source: string): void {
  mkdirSync(join(root, 'dist', '.jsails'), { recursive: true });
  writeFileSync(join(root, 'dist', '.jsails', 'manifest.js'), source);
}

describe('defineAppManifest', () => {
  it('freezes the manifest and returns a checked one unchanged', () => {
    const checked = defineAppManifest(
      manifest({ commands: [{ name: 'sync', file: 'commands/sync.ts' }] }),
    );
    assert.ok(Object.isFrozen(checked));
    assert.ok(Object.isFrozen(checked.commands));
    assert.ok(Object.isFrozen(checked.modules));
    assert.equal(defineAppManifest(checked), checked);
  });

  it('refuses each malformed part by name, value-free', () => {
    const cases: readonly (readonly [string, unknown])[] = [
      ['not_an_object', null],
      ['version', manifest({ version: 2 as never })],
      ['modules', manifest({ modules: { 'app/zz-secret.ts': 'zz-secret' as never } })],
      ['pages', manifest({ pages: 'zz-secret' as never })],
      ['api', manifest({ api: [{ path: 1 } as never] })],
      ['jobs', manifest({ jobs: [null as never] })],
      [
        'components',
        manifest({ components: [{ id: 'x', file: 'app/policies/post.tsx' } as never] }),
      ],
      ['unknown_module', manifest({ commands: [{ name: 'x', file: 'commands/zz-secret.ts' }] })],
      ['models', manifest({ models: 'zz-secret' as never })],
      ['hooks', manifest({ hooks: { error: 'app/zz-secret.ts' } })],
      ['hooks', manifest({ hooks: { errorPage: 'toString' } })],
    ];
    for (const [problem, value] of cases) {
      assert.throws(
        () => defineAppManifest(value as AppManifest),
        (error: unknown) =>
          ProjectErrors.is(error, 'invalid_manifest') &&
          error.context.problem === problem &&
          !error.message.includes('zz-secret'),
        problem,
      );
    }
  });
});

describe('resolveModuleRef', () => {
  it('finds the app module of a reference, whatever its extension', async () => {
    const checked = defineAppManifest(manifest());
    const found = resolveModuleRef(checked, moduleRef('app/policies/post'));
    assert.equal(found.file, 'app/policies/post.tsx');
    assert.deepEqual(await found.load(), { default: 1 });
  });

  it('refuses a reference the build lists no module for', () => {
    assert.throws(
      () => resolveModuleRef(defineAppManifest(manifest()), moduleRef('app/policies/zz-secret')),
      (error: unknown) =>
        ProjectErrors.is(error, 'unknown_module_ref') && !error.message.includes('zz-secret'),
    );
  });
});

describe('project loaders', () => {
  it('serves one checked manifest from staticProjectLoader', async () => {
    const loader = staticProjectLoader(manifest());
    assert.equal(await loader.manifest(), await loader.manifest());
    await loader.close();
  });

  it('gives an unbuilt app the empty manifest', async (t) => {
    assert.equal(await builtProjectLoader(tempDir(t)).manifest(), EMPTY_APP_MANIFEST);
  });

  it('imports a built manifest once', async (t) => {
    const root = tempDir(t);
    writeManifest(
      root,
      "export default { version: 1, modules: { 'api/a.ts': async () => ({}) }, pages: [], api: [{ path: 'a.ts', file: 'api/a.ts' }], jobs: [], commands: [], components: [], hooks: {} };\n",
    );
    const loader = builtProjectLoader(root);
    const first = await loader.manifest();
    assert.deepEqual(first.api, [{ path: 'a.ts', file: 'api/a.ts' }]);
    assert.equal(await loader.manifest(), first);
  });

  it('wraps a manifest that does not evaluate, keeping its failure as the cause', async (t) => {
    const root = tempDir(t);
    writeManifest(root, "throw new Error('zz-secret');\n");
    await assert.rejects(builtProjectLoader(root).manifest(), (error: unknown) => {
      assert.ok(ProjectErrors.is(error, 'load_failed'));
      assert.doesNotMatch(error.message, /zz-secret/);
      assert.equal((error.cause as Error).message, 'zz-secret');
      return true;
    });
  });

  it('refuses a malformed built manifest', async (t) => {
    const root = tempDir(t);
    writeManifest(root, 'export default 1;\n');
    await assert.rejects(builtProjectLoader(root).manifest(), (error: unknown) =>
      ProjectErrors.is(error, 'invalid_manifest'),
    );
  });
});
