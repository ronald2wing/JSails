/**
 * Tests for the recursive project watcher: event coalescing, ignore rules, and
 * teardown.
 */

import assert from 'node:assert/strict';
import type { FSWatcher } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { ChangeClass } from '../../src/dev/change-classify.js';
import { watchProject } from '../../src/dev/project-watcher.js';

/** A fake recursive watcher that exposes the event callback to the test. */
function fakeWatch() {
  let listener: ((event: string, filename: string | Buffer | null) => void) | undefined;
  let closed = 0;
  const watcher = {
    on(event: string, callback: (error: unknown) => void) {
      if (event === 'error') {
        errorListener = callback;
      }
      return watcher;
    },
    close() {
      closed += 1;
    },
  } as unknown as FSWatcher;
  let errorListener: ((error: unknown) => void) | undefined;

  const watch = ((_path: string, _options: unknown, callback: typeof listener) => {
    listener = callback;
    return watcher;
  }) as unknown as typeof import('node:fs').watch;

  return {
    watch,
    emit(event: string, filename: string | Buffer | null) {
      listener?.(event, filename);
    },
    emitError(error: unknown) {
      errorListener?.(error);
    },
    closed: () => closed,
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a watcher that records every reported class. */
function startWatcher(debounceMs = 5, pathApi?: Pick<typeof path, 'sep'>) {
  const h = fakeWatch();
  const changes: ChangeClass[] = [];
  const errors: unknown[] = [];
  const watcher = watchProject('/project', {
    onChange: (change) => changes.push(change),
    onError: (error) => errors.push(error),
    debounceMs,
    watch: h.watch,
    ...(pathApi === undefined ? {} : { pathApi }),
  });
  return { h, changes, errors, watcher };
}

describe('watchProject', () => {
  it('coalesces a burst into one change callback', async () => {
    const { h, changes, watcher } = startWatcher();

    h.emit('change', 'pages/a.tsx');
    h.emit('change', 'ui/styles.css');
    await wait(20);
    assert.deepEqual(changes, ['rebuild']);

    watcher.close();
  });

  it('reports each burst apart, by the most it asks for', async () => {
    const { h, changes, watcher } = startWatcher();

    h.emit('change', 'pages/a.tsx');
    h.emit('change', 'jsails.app.js');
    await wait(20);
    h.emit('change', 'pages/a.tsx');
    await wait(20);
    assert.deepEqual(changes, ['restart', 'rebuild']);

    watcher.close();
  });

  it('turns Windows-separated filenames into / ids before classifying them', async () => {
    const { h, changes, watcher } = startWatcher(5, path.win32);

    h.emit('change', 'public\\assets\\app.css');
    h.emit('change', 'node_modules\\x\\index.js');
    await wait(20);
    assert.deepEqual(changes, []);

    h.emit('change', 'pages\\a.tsx');
    await wait(20);
    assert.deepEqual(changes, ['rebuild']);

    watcher.close();
  });

  it('keeps a backslash in a POSIX filename as part of the name', async () => {
    const { h, changes, watcher } = startWatcher(5, path.posix);

    h.emit('change', 'dist\\a.js');
    await wait(20);
    assert.deepEqual(changes, ['restart']);

    watcher.close();
  });

  it('does not report an all-ignored burst', async () => {
    const { h, changes, watcher } = startWatcher();

    h.emit('change', 'node_modules/pkg/index.js');
    h.emit('change', 'dist/pages/index.js');
    h.emit('change', 'public/favicon.ico');
    await wait(20);
    assert.deepEqual(changes, []);

    watcher.close();
  });

  it('builds for an unnamed event, which may have been a source edit', async () => {
    const { h, changes, watcher } = startWatcher();

    h.emit('rename', null);
    await wait(20);
    assert.deepEqual(changes, ['rebuild']);

    watcher.close();
  });

  it('reports watcher errors and stops dispatching after close', async () => {
    const { h, changes, errors, watcher } = startWatcher();

    h.emitError(new Error('watch failed'));
    assert.equal(errors.length, 1);

    watcher.close();
    watcher.close();
    assert.equal(h.closed(), 1, 'close is idempotent');

    h.emit('change', 'pages/a.tsx');
    await wait(20);
    assert.deepEqual(changes, []);
  });
});
