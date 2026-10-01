/**
 * Tests for `jsails dev` orchestration: the builds it starts, when the server
 * restarts or the browser only reloads, the serve-child environment, and
 * shutdown; and the serve child itself, which runs the web and worker roles in
 * one process.
 *
 * The orchestration runs against fake build, process and watcher seams: no
 * bundler and no serve process is started. The fakes record every build, spawn,
 * signal and watch request, so the tests assert on order, restarts and teardown.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import type { DevBuildOptions } from '../../src/cli/dev-package.js';
import type { AppLayout } from '../../src/kernel/load-app.js';
import type { BuildOutput } from '../../src/dev/build-output.js';
import type { ChangeClass } from '../../src/dev/change-classify.js';
import {
  DEV_GENERATION_ENV,
  generationFilePath,
  readGeneration,
} from '../../src/dev/generation.js';
import {
  DEV_CONFIG_ENV,
  DEV_CWD_ENV,
  runDev,
  type DevChild,
  type DevDeps,
  type DevSpawnOptions,
} from '../../src/dev/runtime.js';
import { waitFor } from '../../src/testing/index.js';
import { writeBuiltManifest } from '../fixtures/route-sources.js';

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

/** A fake child process: an EventEmitter plus a manually-triggered exit/error. */
class FakeChild implements DevChild {
  private readonly emitter = new EventEmitter();
  readonly pid: number;
  exitCode: number | null = null;

  constructor(pid: number) {
    this.pid = pid;
  }

  on(event: 'exit' | 'error', listener: (...args: any[]) => void): void {
    this.emitter.on(event, listener);
  }

  once(event: 'exit' | 'error', listener: (...args: any[]) => void): void {
    this.emitter.once(event, listener);
  }

  removeListener(event: 'exit' | 'error', listener: (...args: any[]) => void): void {
    this.emitter.removeListener(event, listener);
  }

  exit(code: number): void {
    this.exitCode = code;
    this.emitter.emit('exit', code, null);
  }

  fail(): void {
    this.emitter.emit('error', new Error('spawn failed'));
  }
}

interface SpawnRecord {
  command: string;
  args: readonly string[];
  options: DevSpawnOptions | undefined;
  child: FakeChild;
}

/** A build the test ends, with what it left in `dist/`. */
interface BuildRecord {
  readonly options: DevBuildOptions;
  /** End the build; a successful one left `output` (default: the last one's). */
  end(code?: number, output?: Partial<BuildOutput>): void;
  fail(error: Error): void;
}

interface Harness {
  deps: DevDeps;
  builds: BuildRecord[];
  /** The roots whose build output was read, in order. */
  outputsRead: string[];
  spawns: SpawnRecord[];
  killed: Array<{ pid: number; signal: string }>;
  signal: () => void;
  disposeCount: () => number;
  watched: () => { readonly root: string; readonly closed: number } | undefined;
  notifyChange: (change?: ChangeClass) => void;
  notifyWatcherError: (error: unknown) => void;
}

const createdDirs: string[] = [];

after(() => {
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Track a temp dir so the `after` hook can remove it. */
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jsails-dev-proj-'));
  createdDirs.push(dir);
  return dir;
}

/** The layout of an app whose config names no `rootDir` and no public directory. */
function conventionalLayout(configPath: string): AppLayout {
  const rootDir = dirname(configPath);
  return { rootDir, publicDir: join(rootDir, 'public') };
}

function createHarness(layoutOf: (configPath: string) => AppLayout = conventionalLayout): Harness {
  const builds: BuildRecord[] = [];
  const outputsRead: string[] = [];
  const spawns: SpawnRecord[] = [];
  const killed: Array<{ pid: number; signal: string }> = [];
  let output: BuildOutput = { server: 's0', client: 'c0' };
  let watcher:
    { root: string; closed: number; listeners: Parameters<DevDeps['watchProject']>[1] } | undefined;
  let nextPid = 1000;
  let resolveSignal!: () => void;
  let disposed = 0;
  const signalPromise = new Promise<void>((resolvePromise) => {
    resolveSignal = resolvePromise;
  });

  const deps: DevDeps = {
    spawn: (command, args, spawnOptions) => {
      const child = new FakeChild(nextPid);
      nextPid += 1;
      spawns.push({ command, args, options: spawnOptions, child });
      return child;
    },
    killGroup: (pid, signal) => {
      killed.push({ pid, signal });
      return true;
    },
    waitForShutdown: () => ({
      promise: signalPromise,
      abort: new AbortController().signal,
      dispose: () => {
        disposed += 1;
      },
    }),
    openBuild: () =>
      Promise.resolve(
        (options: DevBuildOptions) =>
          new Promise<number>((resolveBuild, reject) => {
            builds.push({
              options,
              end: (code = 0, left = {}) => {
                output = { ...output, ...left };
                resolveBuild(code);
              },
              fail: reject,
            });
            // A stopped build ends as a failed one.
            options.signal?.addEventListener('abort', () => resolveBuild(1));
          }),
      ),
    readLayout: (configPath) => Promise.resolve(layoutOf(configPath)),
    readOutput: (rootDir) => {
      outputsRead.push(rootDir);
      return output;
    },
    resolveServeChild: () => '/tools/serve-child.js',
    watchProject: (root, listeners) => {
      const record = { root, closed: 0, listeners };
      watcher = record;
      return {
        close: () => {
          record.closed += 1;
        },
      };
    },
    graceMs: 10,
  };

  return {
    deps,
    builds,
    outputsRead,
    spawns,
    killed,
    signal: () => resolveSignal(),
    disposeCount: () => disposed,
    watched: () => watcher,
    notifyChange: (change = 'rebuild') => watcher?.listeners.onChange(change),
    notifyWatcherError: (error) => watcher?.listeners.onError(error),
  };
}

/** Capture `console.error` output so tests can assert on actionable messages. */
function captureErrors(): { errors: string[]; restore: () => void } {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  return {
    errors,
    restore: () => {
      console.error = original;
    },
  };
}

/** Wait until `cond` holds, within the orchestration's budget. */
function until(label: string, cond: () => boolean): Promise<void> {
  return waitFor(cond, { timeoutMs: 5000, intervalMs: 0, label });
}

/** The `position`th build (from 0), once it started. */
async function buildOf(h: Harness, position: number): Promise<BuildRecord> {
  await until(`build ${position} to start`, () => h.builds.length > position);
  return h.builds[position]!;
}

/** The `position`th serve child (from 0), once it was spawned. */
async function serveOf(h: Harness, position: number): Promise<SpawnRecord> {
  await until(`serve child ${position} to spawn`, () => h.spawns.length > position);
  return h.spawns[position]!;
}

/** End a stopped child, as its process would. */
async function stopped(h: Harness, { child }: SpawnRecord): Promise<void> {
  await until('the serve child to be stopped', () =>
    h.killed.some((entry) => entry.pid === child.pid && entry.signal === 'SIGTERM'),
  );
  child.exit(0);
}

/** A project served after its first build. */
async function served(options: { readonly configPath?: string } = {}) {
  const dir = makeProject();
  const h = createHarness();
  const pending = runDev({ cwd: dir, ...options }, h.deps);
  (await buildOf(h, 0)).end();
  const serve = await serveOf(h, 0);
  return { dir, h, pending, serve, generation: () => readGeneration(generationFilePath(dir)) };
}

/** Everything already queued has run: a later build or spawn would have started. */
const settled = (): Promise<void> => new Promise((done) => setImmediate(() => setImmediate(done)));

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

describe('runDev: orchestration', () => {
  it('builds, then serves, and stops what it started on a signal', async () => {
    const dir = makeProject();
    const h = createHarness();
    const pending = runDev({ cwd: dir }, h.deps);

    const build = await buildOf(h, 0);
    assert.equal(build.options.rootDir, dir);
    assert.equal(h.watched()?.root, dir, 'the watcher is armed before the build reads the sources');
    assert.equal(h.spawns.length, 0, 'nothing is served before the build ends');
    build.end();

    const serve = await serveOf(h, 0);
    assert.equal(serve.command, process.execPath);
    assert.deepEqual(serve.args, ['/tools/serve-child.js']);
    assert.equal(serve.options?.cwd, dir);
    assert.equal(serve.options?.detached, true);
    // The baseline is written before the first spawn, so the child never boots
    // at a generation the parent has already moved past.
    assert.equal(readGeneration(generationFilePath(dir)), 0);

    h.signal();
    assert.equal(await pending, 0);
    assert.deepEqual(h.killed, [
      { pid: serve.child.pid, signal: 'SIGTERM' },
      { pid: serve.child.pid, signal: 'SIGKILL' },
    ]);
    assert.equal(h.disposeCount(), 1, 'signal listeners disposed exactly once');
    assert.equal(h.watched()?.closed, 1, 'the project watcher is closed exactly once');
  });

  it('builds, watches and reads the tree the app config names, and serves from the working directory', async () => {
    const dir = makeProject();
    const app = join(dir, 'app');
    const h = createHarness(() => ({ rootDir: app, publicDir: join(dir, 'static') }));
    const pending = runDev({ cwd: dir, configPath: 'config/jsails.app.js' }, h.deps);

    const build = await buildOf(h, 0);
    assert.equal(build.options.rootDir, app);
    assert.equal(build.options.publicDir, join(dir, 'static'));
    assert.equal(
      build.options.configDir,
      join(dir, 'config'),
      'the Vite config beside the app config',
    );
    assert.equal(h.watched()?.root, app);
    build.end();

    const serve = await serveOf(h, 0);
    assert.equal(serve.options?.cwd, dir);
    assert.deepEqual(h.outputsRead, [app]);

    h.signal();
    assert.equal(await pending, 0);
  });

  it('restarts the server and bumps the generation when its modules changed', async () => {
    const { h, pending, serve, generation, dir } = await served();
    h.notifyChange();
    (await buildOf(h, 1)).end(0, { server: 's1' });
    await until('the generation to bump', () => generation() === 1);
    await stopped(h, serve);

    // The replacement reads the bumped value, so a tab that reconnects after
    // the restart sees a generation it does not have and reloads.
    const replacement = await serveOf(h, 1);
    assert.equal(replacement.options?.env?.[DEV_GENERATION_ENV], generationFilePath(dir));
    assert.equal(generation(), 1);

    h.signal();
    assert.equal(await pending, 0);
  });

  it('only bumps the generation when just the client bundle changed', async () => {
    const { h, pending, generation } = await served();
    h.notifyChange();
    (await buildOf(h, 1)).end(0, { client: 'c1' });
    await until('the generation to bump', () => generation() === 1);

    // A reload is a browser concern; the process serving it is unchanged.
    assert.equal(h.spawns.length, 1, 'no new serve child was spawned');
    assert.equal(h.killed.length, 0, 'the serve child was not signalled');

    h.signal();
    assert.equal(await pending, 0);
  });

  it('does nothing when a build left what was there', async () => {
    const { h, pending, generation } = await served();
    h.notifyChange();
    (await buildOf(h, 1)).end();
    await settled();
    assert.equal(generation(), 0);
    assert.equal(h.killed.length, 0);

    h.signal();
    assert.equal(await pending, 0);
  });

  it('restarts for a module Node loads as it is, whatever the build left', async () => {
    const { h, pending, serve, generation } = await served();
    h.notifyChange('restart');
    (await buildOf(h, 1)).end();
    await stopped(h, serve);
    await serveOf(h, 1);
    assert.equal(generation(), 1);

    h.signal();
    assert.equal(await pending, 0);
  });

  it('runs one build at a time, and one more for what changed meanwhile', async () => {
    const { h, pending, serve } = await served();
    h.notifyChange();
    const second = await buildOf(h, 1);
    h.notifyChange('restart');
    h.notifyChange();
    h.notifyChange();
    await settled();
    assert.equal(h.builds.length, 2, 'builds never overlap');
    second.end();

    const third = await buildOf(h, 2);
    third.end();
    // The queued changes asked for a restart once; it is not lost to the later ones.
    await stopped(h, serve);
    await serveOf(h, 1);
    await settled();
    assert.equal(h.builds.length, 3, 'the queued bursts collapse into one build');

    h.signal();
    assert.equal(await pending, 0);
  });

  it('builds again for an edit that landed during the first build', async () => {
    const dir = makeProject();
    const h = createHarness();
    const pending = runDev({ cwd: dir }, h.deps);
    const first = await buildOf(h, 0);
    h.notifyChange();
    await settled();
    assert.equal(h.builds.length, 1);
    first.end();
    await serveOf(h, 0);
    (await buildOf(h, 1)).end();

    h.signal();
    assert.equal(await pending, 0);
  });

  it('keeps serving the last code when a build fails or does not run', async () => {
    const { h, pending, generation } = await served();
    const cap = captureErrors();
    try {
      h.notifyChange();
      (await buildOf(h, 1)).end(1, { server: 's1' });
      await until('the failure to be reported', () =>
        cap.errors.some((line) => line.includes('the build failed')),
      );
      h.notifyChange();
      (await buildOf(h, 2)).fail(new Error('no such package'));
      await until('the second failure to be reported', () =>
        cap.errors.some((line) => line.includes('no such package')),
      );
      assert.equal(generation(), 0);
      assert.equal(h.spawns.length, 1);

      // The next edit builds again.
      h.notifyChange();
      (await buildOf(h, 3)).end(0, { client: 'c1' });
      await until('the generation to bump', () => generation() === 1);
      h.signal();
      assert.equal(await pending, 0);
    } finally {
      cap.restore();
    }
  });

  it('stops a build in flight, and waits for it, when a signal arrives', async () => {
    const first = createHarness();
    const initial = runDev({ cwd: makeProject() }, first.deps);
    const build = await buildOf(first, 0);
    first.signal();
    assert.equal(await initial, 0);
    assert.equal(build.options.signal?.aborted, true);
    assert.equal(first.spawns.length, 0);
    assert.equal(first.disposeCount(), 1);

    const { h, pending } = await served();
    h.notifyChange();
    const later = await buildOf(h, 1);
    h.signal();
    assert.equal(await pending, 0);
    assert.equal(later.options.signal?.aborted, true);
    assert.equal(h.spawns.length, 1, 'no server is started while closing');
  });

  it('returns the build exit code when the first build fails', async () => {
    const h = createHarness();
    const cap = captureErrors();
    let code: number;
    try {
      const pending = runDev({ cwd: makeProject() }, h.deps);
      (await buildOf(h, 0)).end(2);
      code = await pending;
    } finally {
      cap.restore();
    }
    assert.equal(code, 2);
    assert.ok(cap.errors.some((line) => line.includes('initial build failed')));
    assert.equal(h.killed.length, 0);
    assert.equal(h.disposeCount(), 1);
    assert.equal(h.watched()?.closed, 1);
  });

  it('starts nothing when the project has nothing to build with', async () => {
    const h = createHarness();
    const missing = new Error('not installed');
    await assert.rejects(
      runDev({ cwd: makeProject() }, { ...h.deps, openBuild: () => Promise.reject(missing) }),
      missing,
    );
    assert.equal(h.spawns.length, 0);
    assert.equal(h.disposeCount(), 0, 'no signal handler installed');
    assert.equal(h.watched(), undefined, 'no project watcher created');
  });

  it('reports and exits non-zero when the serve child dies on its own', async () => {
    const { h, pending, serve } = await served();
    const cap = captureErrors();
    let code: number;
    try {
      serve.child.exit(1);
      code = await pending;
    } finally {
      cap.restore();
    }
    assert.equal(code, 1);
    assert.ok(cap.errors.some((line) => line.includes('the serve process exited unexpectedly')));
    assert.equal(h.disposeCount(), 1);
  });

  it('reports and exits non-zero when the project watcher errors', async () => {
    const { h, pending } = await served();
    const cap = captureErrors();
    let code: number;
    try {
      h.notifyWatcherError(new Error('watch failed'));
      code = await pending;
    } finally {
      cap.restore();
    }
    assert.equal(code, 1);
    assert.ok(cap.errors.some((line) => line.includes('file watcher failed')));
    assert.equal(h.watched()?.closed, 1);
  });
});

// ---------------------------------------------------------------------------
// serve-child environment
// ---------------------------------------------------------------------------

describe('runDev: serve child environment', () => {
  it('passes the requested config path and project cwd without redirecting HOME', async () => {
    const { dir, h, pending, serve } = await served({ configPath: 'custom.app.js' });
    const env = serve.options?.env;
    assert.equal(env?.[DEV_CWD_ENV], dir);
    assert.equal(env?.[DEV_CONFIG_ENV], resolve(dir, 'custom.app.js'));
    assert.equal(env?.HOME, process.env.HOME, 'HOME is inherited unchanged');
    assert.equal(env?.HOMEPATH, process.env.HOMEPATH, 'HOMEPATH is inherited unchanged');

    h.signal();
    assert.equal(await pending, 0);
  });

  it('defaults the config path to jsails.app.js when none is requested', async () => {
    const { dir, h, pending, serve } = await served();
    assert.equal(serve.options?.env?.[DEV_CONFIG_ENV], resolve(dir, 'jsails.app.js'));

    h.signal();
    assert.equal(await pending, 0);
  });
});

// ---------------------------------------------------------------------------
// serve-child guard: a deleted project directory fails controlled
// ---------------------------------------------------------------------------

describe('serve-child: guard against a deleted project directory', () => {
  it('fails controlled instead of throwing an unhandled stack', () => {
    const serveChild = join(import.meta.dirname, '../../src/dev/serve-child.js');
    const missingDir = join(tmpdir(), `jsails-dev-missing-${process.pid}`);

    const result = spawnSync(process.execPath, [serveChild], {
      env: { ...process.env, [DEV_CWD_ENV]: missingDir, [DEV_CONFIG_ENV]: 'jsails.app.js' },
      encoding: 'utf8',
    });

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /jsails dev:/, 'a controlled message is printed');
    assert.doesNotMatch(result.stderr, /ENOENT/, 'no raw errno leaks to stderr');
    assert.doesNotMatch(result.stderr, /at process\.chdir/, 'no unhandled stack trace');
  });
});

// ---------------------------------------------------------------------------
// serve-child: the web and worker roles in one process
// ---------------------------------------------------------------------------

/** A GET on a connection of its own, closed after the response. */
function getOnce(url: URL): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolveGet, reject) => {
    const request = httpGet(url, { agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () => resolveGet({ status: response.statusCode, body }));
    });
    request.on('error', reject);
  });
}

describe('serve-child: the whole app in one process', () => {
  // Under core's dist, so the app config resolves `jsails/*` and `zod` as an
  // installed app does.
  const appDir = mkdtempSync(join(fileURLToPath(new URL('../..', import.meta.url)), 'dev-roles-'));
  after(() => rmSync(appDir, { recursive: true, force: true }));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'dev-roles' }));
  writeFileSync(
    join(appDir, 'jsails.app.js'),
    `import { z } from 'zod';
import { createJobRegistry, defineJob, jobsPlugin, MemoryJobsAdapter } from 'jsails/jobs';

export default {
  host: '127.0.0.1',
  port: 0,
  extensions: [
    jobsPlugin({
      registry: createJobRegistry({
        record: defineJob(z.number(), (payload) => {
          process.stdout.write('ran ' + payload + '\\n');
        }),
      }),
      adapter: new MemoryJobsAdapter(),
    }),
  ],
};
`,
  );
  mkdirSync(join(appDir, 'api'));
  writeFileSync(
    join(appDir, 'api', 'record.js'),
    `import { defineApi, publicAccess, Respond } from 'jsails/api';
import { jobsToken } from 'jsails/jobs';

export default defineApi('/api/record', {
  access: publicAccess('dev serve-child test'),
  GET: async ({ services }) => {
    await services.get(jobsToken).dispatch('record', 7);
    return Respond.json({ dispatched: true });
  },
});
`,
  );
  writeBuiltManifest(appDir);

  it(
    'serves an app on the in-memory jobs adapter and runs the jobs its routes dispatch',
    { skip: process.platform === 'win32' && 'graceful signals are POSIX-only' },
    async () => {
      const serveChild = join(import.meta.dirname, '../../src/dev/serve-child.js');
      // The environment `jsails dev` resolves for its serve child.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'development',
        JSAILS_ENV: 'development',
        [DEV_CWD_ENV]: appDir,
        [DEV_CONFIG_ENV]: join(appDir, 'jsails.app.js'),
      };
      delete env.NODE_TEST_CONTEXT;
      delete env.VALKEY_URL;
      delete env.JSAILS_ENV_RESOLVED;
      const child = spawn(process.execPath, [serveChild], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const waiters: { pattern: RegExp; resolve: (match: RegExpMatchArray) => void }[] = [];
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        for (const waiter of [...waiters]) {
          const match = waiter.pattern.exec(stdout);
          if (match === null) continue;
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(match);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolveExit) => {
        child.on('close', (code) => resolveExit(code));
      });
      /** The first match of `pattern` on stdout, or a failure when the child exits first. */
      const line = (pattern: RegExp): Promise<RegExpMatchArray> =>
        Promise.race([
          new Promise<RegExpMatchArray>((resolveLine) => {
            const match = pattern.exec(stdout);
            if (match === null) waiters.push({ pattern, resolve: resolveLine });
            else resolveLine(match);
          }),
          exited.then((code) => {
            throw new Error(
              `the serve child exited (${code}) before ${pattern}: ${stdout}${stderr}`,
            );
          }),
        ]);
      try {
        const [, url] = await line(/^Serving at (\S+)$/m);
        const response = await getOnce(new URL('/api/record', url));
        assert.equal(response.status, 200, response.body);
        await line(/^ran 7$/m);
      } finally {
        child.kill('SIGTERM');
      }
      assert.equal(await exited, 0, stdout + stderr);
    },
  );
});
