/**
 * `runWorkerProcess`: the worker role of an app in one process, over a fake
 * application and fake signals, and the refusal of an app whose worker role
 * has no unit of its own, over a real one that connects nothing.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import type { Application, CreateApplicationOptions } from '../../src/app/application.js';
import type { ResolvedAppConfig } from '../../src/app/config/index.js';
import type { ShutdownSignal } from '../../src/cli/shutdown.js';
import {
  runWorkerProcess,
  type WorkerProcessDeps,
  type WorkerProcessOptions,
} from '../../src/cli/worker-process.js';
import type { ServiceRegistry } from '../../src/extensions/services.js';
import { KernelStageErrors } from '../../src/kernel/errors.js';
import { createLoadedApp } from '../../src/kernel/load-app.js';
import { valkeyPlugin } from '../../src/valkey/plugin.js';

const fixturesRoot = mkdtempSync(
  join(fileURLToPath(new URL('..', import.meta.url)), 'worker-process-fixture-'),
);

after(() => {
  rmSync(fixturesRoot, { recursive: true, force: true });
});

/** A directory holding a `package.json` that names the app `name`. */
function packageDir(dirName: string, name: string): string {
  const dir = join(fixturesRoot, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
  return dir;
}

function makeSignal(events?: string[]) {
  let disposed = 0;
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const signal: ShutdownSignal = {
    promise,
    abort: new AbortController().signal,
    dispose: () => {
      events?.push('dispose');
      disposed += 1;
    },
  };
  return {
    signal,
    resolve: () => resolve(),
    disposeCount: () => disposed,
  };
}

/** A fake application, recording what the worker process did with it. */
function makeFakeApp(
  options: {
    units?: readonly string[];
    dedicatedUnits?: readonly string[];
    startError?: Error;
  } = {},
) {
  const events: string[] = [];
  const created: (CreateApplicationOptions | undefined)[] = [];
  const closeSignals: (AbortSignal | undefined)[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const deps: WorkerProcessDeps = {
    createApplication: async (_source, createOptions) => {
      events.push('create');
      created.push(createOptions);
      return {
        services: FAKE_SERVICES,
        units: options.units ?? ['jobs.producer', 'jobs.worker'],
        dedicatedUnits: options.dedicatedUnits ?? ['jobs.worker'],
        start: async () => {
          events.push('start');
          if (options.startError !== undefined) throw options.startError;
          markStarted();
        },
        close: async (closeOptions?: { signal?: AbortSignal }) => {
          events.push('close');
          closeSignals.push(closeOptions?.signal);
        },
      } as unknown as Application;
    },
  };
  return { deps, events, created, closeSignals, started };
}

/** The registry of the fake application; nothing reads it. */
const FAKE_SERVICES = {} as unknown as ServiceRegistry;

/** Options that drop progress lines. */
function options(): WorkerProcessOptions {
  return { stdout: () => undefined };
}

/** The app the process is handed; the fake application factory never reads it. */
const FAKE_SOURCE = {} as unknown as ResolvedAppConfig;

describe('runWorkerProcess', () => {
  it('creates the app for the worker role, starts it, and closes it under the abort signal', async () => {
    const fake = makeFakeApp();
    const sig = makeSignal(fake.events);
    const pending = runWorkerProcess(FAKE_SOURCE, options(), {
      ...fake.deps,
      waitForShutdown: () => {
        fake.events.push('signal-install');
        return sig.signal;
      },
    });
    await fake.started;
    assert.deepEqual(fake.created, [{ roles: ['worker'], purpose: 'worker' }]);
    assert.ok(!fake.events.includes('close'), 'the app stays open while working');

    sig.resolve();
    assert.equal(await pending, 0);
    assert.deepEqual(fake.events, ['signal-install', 'create', 'start', 'close', 'dispose']);
    assert.deepEqual(fake.closeSignals, [sig.signal.abort]);
  });

  it('refuses an app with no unit for the worker role before starting anything', async () => {
    const fake = makeFakeApp({ units: [], dedicatedUnits: [] });
    const sig = makeSignal();
    await assert.rejects(
      runWorkerProcess(FAKE_SOURCE, options(), {
        ...fake.deps,
        waitForShutdown: () => sig.signal,
      }),
      (error: unknown) => KernelStageErrors.is(error, 'no_units'),
    );
    assert.ok(!fake.events.includes('start'));
    assert.equal(fake.closeSignals.length, 1, 'the app is closed');
    assert.equal(sig.disposeCount(), 1);
  });

  it('refuses a worker whose only unit is a connection every role runs, before it connects', async () => {
    const dir = packageDir('work-valkey-only', 'work-valkey-only');
    const sig = makeSignal();
    let created: Application | undefined;
    await assert.rejects(
      runWorkerProcess(
        // Nothing listens on port 1: starting the valkey unit would fail to
        // connect, so the refusal must come before any unit starts.
        createLoadedApp(
          { rootDir: dir, plugins: { use: [valkeyPlugin({ url: 'redis://127.0.0.1:1' })] } },
          { cwd: dir },
        ),
        options(),
        {
          createApplication: async (source, options) => {
            const { createApplication } = await import('../../src/app/application.js');
            created = await createApplication(source, options);
            return created;
          },
          waitForShutdown: () => sig.signal,
        },
      ),
      (error: unknown) =>
        KernelStageErrors.is(error, 'no_units') && error.context.role === 'worker',
    );
    assert.deepEqual(created?.units, ['valkey']);
    assert.deepEqual(created?.dedicatedUnits, []);
    assert.equal(sig.disposeCount(), 1);
  });

  it('closes the app and disposes the signal when a unit fails to start', async () => {
    const fake = makeFakeApp({ startError: new Error('worker failed to start') });
    const sig = makeSignal();
    await assert.rejects(
      runWorkerProcess(FAKE_SOURCE, options(), {
        ...fake.deps,
        waitForShutdown: () => sig.signal,
      }),
      /worker failed to start/,
    );
    assert.equal(fake.closeSignals.length, 1);
    assert.equal(sig.disposeCount(), 1);
  });

  it('runs beforeStart with the services before any unit starts, and starts nothing when it throws', async () => {
    const fake = makeFakeApp();
    const sig = makeSignal();
    const seen: ServiceRegistry[] = [];
    const lines: string[] = [];
    const pending = runWorkerProcess(
      FAKE_SOURCE,
      {
        stdout: (line) => lines.push(line),
        beforeStart: (services) => {
          assert.ok(!fake.events.includes('start'));
          seen.push(services);
        },
      },
      { ...fake.deps, waitForShutdown: () => sig.signal },
    );
    await fake.started;
    sig.resolve();
    assert.equal(await pending, 0);
    assert.deepEqual(seen, [FAKE_SERVICES]);
    assert.deepEqual(lines, [
      'Worker started (jobs.producer, jobs.worker). Waiting for shutdown signal.',
    ]);

    const refused = makeFakeApp();
    await assert.rejects(
      runWorkerProcess(
        FAKE_SOURCE,
        {
          ...options(),
          beforeStart: () => {
            throw new Error('refused before start');
          },
        },
        { ...refused.deps, waitForShutdown: () => makeSignal().signal },
      ),
      /refused before start/,
    );
    assert.deepEqual(refused.events, ['create', 'close']);
  });
});
