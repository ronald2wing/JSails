/**
 * CLI-internal development runtime: build, watch, and serve one app.
 *
 * `runDev` orchestrates a JSails app's development loop:
 *
 * 1. An initial build by the project's own `@jsails/dev` (the one `jsails
 *    build` runs, without the asset pass and the export), then the app is
 *    served through `serve-child.js`. Like `jsails build`, it builds the tree
 *    the app config names (its `rootDir` and public directory), read once when
 *    the loop starts.
 * 2. A recursive `fs.watch` on that root classifies each change
 *    (`change-classify.ts`). A settled burst starts one build; edits that land
 *    during a build start exactly one more, which sees all of them.
 * 3. What the build wrote decides what happens next (`build-output.ts`): changed
 *    server modules restart the child, a changed client bundle only bumps the
 *    build generation so the browser reloads, and an unchanged output does
 *    nothing. A failed build is printed and the running server keeps its code.
 *
 * The serve-child chdirs back to the project and reads the app config path
 * from the environment, so neither the config path nor the project path is
 * ever shell-interpolated.
 *
 * Every serve child runs in its own detached process group. `runDev` owns them
 * and tears them down — bounded SIGTERM grace then SIGKILL — on SIGINT/SIGTERM
 * or an unexpected exit; a build in flight is stopped and waited for. Only the
 * process groups created here are signalled, never the caller's session. The
 * SIGTERM/SIGKILL pass is a graceful signal on POSIX; on Windows the owned
 * trees are force-terminated (`taskkill.exe /T /F`), so no graceful-shutdown
 * claim is made there.
 */

import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

import { readBuildOutput, type BuildOutput } from './build-output.js';
import type { ChangeClass } from './change-classify.js';
import { DEV_GENERATION_ENV, generationFilePath, writeGeneration } from './generation.js';
import { watchProject, type ProjectWatcher } from './project-watcher.js';

import { DEFAULT_APP_CONFIG_PATH } from '../app/config/defaults.js';
import type { AppLayout } from '../kernel/load-app.js';
import { importDevPackage, type DevBuildOptions } from '../cli/dev-package.js';
import { killOwnedProcessTree } from '../cli/owned-process-tree.js';
import { waitForShutdownSignal, type ShutdownSignal } from '../cli/shutdown.js';

/** Environment variable carrying the project cwd into the serve child. */
export const DEV_CWD_ENV = 'JSAILS_DEV_CWD';
/** Environment variable carrying the app config path into the serve child. */
export const DEV_CONFIG_ENV = 'JSAILS_DEV_CONFIG';

/**
 * Grace period between the SIGTERM and the SIGKILL pass when tearing children
 * down. At least the app's default shutdown timeout so the serve child has time
 * to close its own transport cleanly.
 */
const SHUTDOWN_GRACE_MS = 5000;

/** Options for {@link runDev}. */
export interface DevOptions {
  /** App config module, resolved against `cwd`. Defaults to `jsails.app.js`. */
  readonly configPath?: string;
  /**
   * The working directory, which the config path resolves against and the
   * serve child runs in. Defaults to `process.cwd()`.
   */
  readonly cwd?: string;
}

/** A minimal child-process handle returned by {@link DevDeps.spawn}. */
export interface DevChild {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  on(event: 'exit' | 'error', listener: (...args: any[]) => void): void;
  once(event: 'exit' | 'error', listener: (...args: any[]) => void): void;
  removeListener(event: 'exit' | 'error', listener: (...args: any[]) => void): void;
}

/** Options accepted by {@link DevDeps.spawn}. */
export interface DevSpawnOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly detached?: boolean;
  readonly stdio?: unknown;
}

/**
 * Dependency seam for {@link runDev}. Tests inject fakes so no bundler and no
 * serve process is started; the defaults are the real ones.
 */
export interface DevDeps {
  /** Spawn a child process; defaults to `node:child_process.spawn`. */
  spawn(command: string, args: readonly string[], options?: DevSpawnOptions): DevChild;
  /** Terminate the owned process tree `pid` leads; defaults to the platform-aware kill. */
  killGroup(pid: number, signal: NodeJS.Signals): boolean;
  /** Install SIGINT/SIGTERM handlers that resolve on the first signal. */
  waitForShutdown(): ShutdownSignal;
  /** Where the app's tree is, from the config at `configPath` (absolute). */
  readLayout(configPath: string, cwd: string): Promise<AppLayout>;
  /** The build of the project's `@jsails/dev`, resolving its exit code. */
  openBuild(rootDir: string): Promise<(options: DevBuildOptions) => Promise<number>>;
  /** Digest what the last build wrote. */
  readOutput(rootDir: string): BuildOutput;
  /** Resolve the serve-child entry module. */
  resolveServeChild(): string;
  /** Start the recursive project watcher. */
  watchProject(
    rootDir: string,
    listeners: {
      readonly onChange: (change: ChangeClass) => void;
      readonly onError: (error: unknown) => void;
    },
  ): ProjectWatcher;
  /** SIGTERM-to-SIGKILL grace, defaulting to {@link SHUTDOWN_GRACE_MS}. */
  readonly graceMs?: number;
}

/** The real `child_process.spawn` adapter, always detached with inherited stdio. */
function defaultSpawn(
  command: string,
  args: readonly string[],
  options: DevSpawnOptions = {},
): DevChild {
  const child = spawnProcess(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached ?? true,
    stdio: (options.stdio ?? 'inherit') as 'inherit',
    shell: false,
  });
  return adaptChild(child);
}

/** Present a `ChildProcess` through the minimal {@link DevChild} surface. */
function adaptChild(child: ChildProcess): DevChild {
  return {
    get pid() {
      return child.pid;
    },
    get exitCode() {
      return child.exitCode;
    },
    on(event, listener) {
      child.on(event, listener);
    },
    once(event, listener) {
      child.once(event, listener);
    },
    removeListener(event, listener) {
      child.removeListener(event, listener);
    },
  };
}

/** Terminate the owned process tree `pid` leads, swallowing a vanished group. */
function defaultKillGroup(pid: number, signal: NodeJS.Signals): boolean {
  return killOwnedProcessTree(pid, signal);
}

/** Resolve the serve-child entry next to this module. */
function defaultResolveServeChild(): string {
  return join(import.meta.dirname, 'serve-child.js');
}

const defaultDevDeps: DevDeps = {
  spawn: defaultSpawn,
  killGroup: defaultKillGroup,
  waitForShutdown: waitForShutdownSignal,
  readLayout: async (configPath, cwd) => {
    const { loadAppLayout } = await import('../kernel/load-app.js');
    return loadAppLayout({ configPath, cwd });
  },
  openBuild: async (rootDir) => (await importDevPackage(rootDir)).runBuild,
  readOutput: readBuildOutput,
  resolveServeChild: defaultResolveServeChild,
  watchProject: (rootDir, listeners) => watchProject(rootDir, listeners),
};

/**
 * Run the development toolchain to completion. Resolves `0` on a clean
 * signal-initiated shutdown, or a non-zero exit code on failure. The caller
 * owns printing the result; this function prints its own actionable errors.
 *
 * @throws `dev_package.*` when the project has no `@jsails/dev` to build with.
 */
export async function runDev(
  options: DevOptions = {},
  deps: Partial<DevDeps> = {},
): Promise<number> {
  const d: DevDeps = { ...defaultDevDeps, ...deps };

  const cwd = resolve(options.cwd ?? process.cwd());
  const configPath = resolve(cwd, options.configPath ?? DEFAULT_APP_CONFIG_PATH);
  const { rootDir, publicDir } = await d.readLayout(configPath, cwd);
  const runBuild = await d.openBuild(rootDir);

  const serveChild = d.resolveServeChild();
  const graceMs = d.graceMs ?? SHUTDOWN_GRACE_MS;
  const signal = d.waitForShutdown();
  const stopBuild = new AbortController();
  const running = new Set<DevChild>();
  let projectWatcher: ProjectWatcher | undefined;
  let serve: DevChild | undefined;
  let closing = false;
  let restarting = false;
  let failServe: ((name: string) => void) | undefined;
  const serveFailure = new Promise<string>((resolveFailure) => {
    failServe = resolveFailure;
  });

  // The generation tells a browser whether the page it shows came from the
  // current build. It is written to a file because the serve child is replaced
  // on every restart and must read the value the parent last wrote.
  const generationPath = generationFilePath(cwd);
  let generation = 0;
  const bumpGeneration = (): void => {
    generation += 1;
    writeGeneration(generationPath, generation);
  };

  const build = (): Promise<number> =>
    runBuild({
      rootDir,
      publicDir,
      configDir: dirname(configPath),
      env: process.env,
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
      signal: stopBuild.signal,
    });

  const startServe = (): DevChild => {
    const child = spawnTracked(d, running, process.execPath, [serveChild], {
      cwd,
      env: serveEnv(cwd, configPath, generationPath),
    });
    serve = child;
    const fail = (): void => {
      if (serve === child && !restarting && !closing) {
        failServe?.('serve');
      }
    };
    child.once('exit', fail);
    child.once('error', fail);
    return child;
  };

  const restartServe = async (): Promise<void> => {
    restarting = true;
    try {
      if (serve !== undefined) await stopChild(d, serve, graceMs);
      if (!closing) startServe();
    } finally {
      restarting = false;
    }
  };

  // One build at a time. Changes that land during one, the first included, are
  // kept for one more, which sees all of them.
  let output: BuildOutput | undefined;
  let building: Promise<void> | undefined;
  let queued: ChangeClass | undefined;
  const rebuild = async (change: ChangeClass): Promise<void> => {
    const code = await build();
    if (closing) return;
    if (code !== 0) {
      console.error('jsails dev: the build failed; the server keeps its last code');
      return;
    }
    const previous = output;
    output = d.readOutput(rootDir);
    const restart = change === 'restart' || output.server !== previous?.server;
    if (!restart && output.client === previous?.client) return;
    bumpGeneration();
    if (restart) await restartServe();
  };
  const onChange = (change: ChangeClass): void => {
    if (closing) return;
    if (building !== undefined || output === undefined) {
      queued = queued === 'restart' ? queued : change;
      return;
    }
    building = rebuild(change)
      .catch((error: unknown) => {
        // The next edit tries again; the running server keeps its code.
        console.error(
          `jsails dev: the build failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      })
      .finally(() => {
        building = undefined;
        drain();
      });
  };
  const drain = (): void => {
    const next = queued;
    queued = undefined;
    if (next !== undefined) onChange(next);
  };

  try {
    // Before the first build reads the sources, so no edit falls between.
    projectWatcher = d.watchProject(rootDir, {
      onChange,
      onError: (error) => {
        console.error(
          `jsails dev: file watcher failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
        failServe?.('file watcher');
      },
    });

    const aborted = signal.promise.then(() => 'aborted' as const);
    const initial = build();
    const outcome = await Promise.race([initial, aborted]);
    if (outcome === 'aborted') {
      stopBuild.abort();
      await initial;
      return 0;
    }
    if (outcome !== 0) {
      console.error('jsails dev: the initial build failed');
      return outcome;
    }
    output = d.readOutput(rootDir);

    // Write the baseline before the first spawn so the child never starts at a
    // generation the parent has already moved past.
    writeGeneration(generationPath, generation);
    startServe();
    drain();

    console.log('Dev server ready. The browser reloads when the build changes.');

    const ended = await Promise.race([signal.promise.then(() => 'signal' as const), serveFailure]);
    closing = true;

    if (ended === 'signal') {
      return 0;
    }
    console.error(`jsails dev: the ${ended} process exited unexpectedly`);
    return 1;
  } finally {
    closing = true;
    projectWatcher?.close();
    signal.dispose();
    stopBuild.abort();
    await building;
    await shutdownAll(d, running, graceMs);
  }
}

/** Stop one serve child, escalating to SIGKILL after the grace period. */
function stopChild(d: DevDeps, child: DevChild, graceMs: number): Promise<void> {
  if (child.exitCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveStop) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolveStop();
    };

    child.once('exit', finish);
    child.once('error', finish);
    if (child.pid === undefined) {
      finish();
      return;
    }
    d.killGroup(child.pid, 'SIGTERM');
    timer = setTimeout(() => {
      d.killGroup(child.pid as number, 'SIGKILL');
      finish();
    }, graceMs);
  });
}

/** Spawn a detached child and track it in `running` until it exits or errors. */
function spawnTracked(
  d: DevDeps,
  running: Set<DevChild>,
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): DevChild {
  const child = d.spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: 'inherit',
  });
  running.add(child);
  child.once('exit', () => running.delete(child));
  child.once('error', () => running.delete(child));
  return child;
}

/** Environment passed to the serve child: project cwd, config path, generation file. */
function serveEnv(cwd: string, configPath: string, generationPath: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [DEV_CWD_ENV]: cwd,
    [DEV_CONFIG_ENV]: configPath,
    [DEV_GENERATION_ENV]: generationPath,
  };
}

/** SIGTERM every owned group, wait the grace period, then SIGKILL stragglers. */
async function shutdownAll(d: DevDeps, running: Set<DevChild>, graceMs: number): Promise<void> {
  for (const child of [...running]) {
    if (child.pid !== undefined) {
      d.killGroup(child.pid, 'SIGTERM');
    }
  }
  await waitForRunningEmpty(running, graceMs);
  for (const child of [...running]) {
    if (child.pid !== undefined) {
      d.killGroup(child.pid, 'SIGKILL');
    }
  }
}

/** Resolve when `running` is empty or the grace period elapses, whichever first. */
function waitForRunningEmpty(running: Set<DevChild>, timeoutMs: number): Promise<void> {
  return new Promise((resolveWait) => {
    if (running.size === 0) {
      resolveWait();
      return;
    }
    const interval = setInterval(() => {
      if (running.size === 0) {
        clearInterval(interval);
        clearTimeout(timer);
        resolveWait();
      }
    }, 25);
    const timer = setTimeout(() => {
      clearInterval(interval);
      resolveWait();
    }, timeoutMs);
  });
}
