/**
 * Reading what the app's plugins contribute: which plugins a slot lists, in
 * which order, when their code is read and where it runs.
 */

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { describe, it, type TestContext } from 'node:test';

import { createApplication } from '../../../src/app/application.js';
import { withContext } from '../../../src/context/execution-context.js';
import { createLoadedApp } from '../../../src/kernel/load-app.js';
import type { PluginContributionReader } from '../../../src/plugins/contract/contribution-sources.js';
import { definePlugin } from '../../../src/plugins/contract/define-plugin.js';
import { lazy, type PluginInstance } from '../../../src/plugins/contract/instance.js';
import type { PluginSource } from '../../../src/plugins/plugin-source.js';
import { currentRequestFrame, frameKey } from '../../../src/server/current-frame.js';
import type { RequestFrame } from '../../../src/server/request-frame.js';
import { fixtureSource, resolvedPlugin, sourceManifest } from '../source-fixture.js';

/** A plugin contributing one job, and counting how often its module is read. */
function contributor(name: string, reads: string[]): PluginInstance {
  return definePlugin({
    name,
    jobs: lazy(async () => {
      reads.push(name);
      return { default: [{ job: name }] as never };
    }),
    setup: () => undefined,
  })();
}

/** Boot `plugins` after a plugin that keeps its contribution reader. */
async function readerOf(
  t: TestContext,
  plugins: readonly PluginInstance[],
  sources: readonly PluginSource[] = [],
): Promise<PluginContributionReader> {
  let reader: PluginContributionReader | undefined;
  const consumer = definePlugin({
    name: 'consumer',
    setup: ({ contributions }) => {
      reader = contributions;
    },
  })();
  const app = await createApplication(
    createLoadedApp(
      { rootDir: tmpdir(), port: 0, plugins: { use: [consumer, ...plugins], sources } },
      { cwd: tmpdir() },
    ),
    { env: { NODE_ENV: 'test' } },
  );
  t.after(() => app.close());
  assert.ok(reader !== undefined);
  return reader;
}

describe('contributions', () => {
  it('lists the plugins of a slot, set up before or after the reader, and reads none', async (t) => {
    const reads: string[] = [];
    const reader = await readerOf(t, [contributor('alpha', reads), contributor('beta', reads)]);
    const sources = reader.of('jobs');
    assert.deepEqual(
      sources.map(({ plugin, gated }) => [plugin, gated]),
      [
        ['alpha', false],
        ['beta', false],
      ],
    );
    assert.deepEqual(reader.of('schedules'), []);
    assert.deepEqual(reads, []);
    const opened = await sources[0]!.open();
    assert.deepEqual(opened.values, [{ job: 'alpha' }]);
    assert.deepEqual(reads, ['alpha']);
  });

  it('lists a plugin of a source as gated, after the plugins of the app config', async (t) => {
    const supplied = resolvedPlugin(sourceManifest('acme', ['jobs.define']), () =>
      contributor('acme', []),
    );
    const reader = await readerOf(t, [contributor('alpha', [])], [fixtureSource([supplied])]);
    assert.deepEqual(
      reader.of('jobs').map(({ plugin, gated }) => [plugin, gated]),
      [
        ['alpha', false],
        ['acme', true],
      ],
    );
  });

  it('runs a gated plugin outside the request frame, and a plugin of the app config in it', async (t) => {
    const frames: unknown[] = [];
    const reading = (name: string): PluginInstance =>
      definePlugin({
        name,
        jobs: lazy(async () => {
          frames.push(currentRequestFrame());
          return { default: [] };
        }),
        setup: () => undefined,
      })();
    const reader = await readerOf(
      t,
      [reading('alpha')],
      [
        fixtureSource([
          resolvedPlugin(sourceManifest('acme', ['jobs.define']), () => reading('acme')),
        ]),
      ],
    );
    const frame = {} as RequestFrame;
    await withContext(frameKey, frame, async () => {
      for (const source of reader.of('jobs')) {
        const opened = await source.open();
        frames.push(opened.run(() => currentRequestFrame()));
      }
    });
    assert.deepEqual(frames, [frame, frame, undefined, undefined]);
  });
});
