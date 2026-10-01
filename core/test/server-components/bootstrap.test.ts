/**
 * Tests for `loadManifestComponents`: the server components a build manifest
 * lists are loaded through the manifest's own module loaders and paired with
 * the id the build assigned, and a module missing its listed export is
 * refused. The server-components plugin reads them from the project loader
 * its setup context carries, never from a directory.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runExtensions } from '../../src/extensions/extension.js';
import {
  defineAppManifest,
  staticProjectLoader,
  type AppManifest,
} from '../../src/kernel/project-loader.js';
import { loadManifestComponents } from '../../src/server-components/bootstrap.js';
import {
  serverComponentsPlugin,
  serverComponentsToken,
} from '../../src/server-components/extension.js';

const TASK_LIST = {
  render() {
    return null;
  },
  actions: { add() {} },
  writableKeys: ['title'],
};

/** A manifest listing `components/task-list.tsx`, whose module exports `exports`. */
function manifestWith(exports: Record<string, unknown>, exportName = 'taskList'): AppManifest {
  return defineAppManifest({
    version: 1,
    modules: { 'components/task-list.tsx': () => Promise.resolve(exports) },
    pages: [],
    api: [],
    jobs: [],
    commands: [],
    components: [{ id: 'task-list', file: 'components/task-list.tsx', exportName }],
    hooks: {},
  });
}

describe('loadManifestComponents', () => {
  it('pairs each listed export with its build-assigned id', async () => {
    const entries = await loadManifestComponents(manifestWith({ taskList: TASK_LIST }));

    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.id, 'task-list');
    assert.equal(entries[0]?.definition, TASK_LIST);
  });

  it('returns no entries for a manifest without components', async () => {
    const manifest = defineAppManifest({
      version: 1,
      modules: {},
      pages: [],
      api: [],
      jobs: [],
      commands: [],
      components: [],
      hooks: {},
    });
    assert.deepEqual(await loadManifestComponents(manifest), []);
  });

  it('refuses a module that does not export its listed definition', async () => {
    await assert.rejects(
      () => loadManifestComponents(manifestWith({ other: TASK_LIST })),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, 'component_registry.missing_export');
        return true;
      },
    );
  });
});

describe('serverComponentsPlugin manifest entries', () => {
  it('reads the entries from the project loader of its setup context', async () => {
    const runtime = await runExtensions([serverComponentsPlugin()], {
      rootDir: process.cwd(),
      project: staticProjectLoader(manifestWith({ taskList: TASK_LIST })),
    });
    try {
      assert.deepEqual(runtime.services.get(serverComponentsToken).describe().components, [
        { name: 'task-list', actions: ['add'], writableKeys: ['title'] },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it('announces generated components before setup and lists them after', async () => {
    const plugin = serverComponentsPlugin();
    assert.deepEqual(plugin.describe!(), { needsLive: true, generatedComponents: true });

    const runtime = await runExtensions([plugin], {
      rootDir: process.cwd(),
      project: staticProjectLoader(manifestWith({ taskList: TASK_LIST })),
    });
    try {
      assert.deepEqual(plugin.describe!().components, [
        { name: 'task-list', actions: ['add'], writableKeys: ['title'] },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
