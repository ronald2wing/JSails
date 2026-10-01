/**
 * Running the build child. The bundler runs in a process of its own: it bundles
 * under `NODE_ENV=production` whatever environment the command resolved, what
 * it loads is gone once the build ends, and no module of the build is in the
 * ES module cache of the process that then imports the built app.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/**
 * What `@jsails/dev` is told to build.
 *
 * @internal
 */
export interface RunBuildOptions {
  readonly rootDir: string;
  /**
   * The app's public directory, where the client bundle is written below the
   * folder the Vite `base` names. Defaults to the Vite config's `publicDir`,
   * or `<rootDir>/public`.
   */
  readonly publicDir?: string;
  /** The directory the project's Vite config is in. Defaults to `rootDir`. */
  readonly configDir?: string;
  /** Build the server modules and the test files only. */
  readonly test?: boolean;
  /** The environment of the command that asked. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Each line of the build's output, unterminated. */
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  /** Stops the child. */
  readonly signal?: AbortSignal;
}

/** Hand every line of `stream` to `write`; resolves once it has ended. */
async function relay(stream: Readable, write: (line: string) => void): Promise<void> {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on('line', write);
  await once(lines, 'close');
}

/**
 * Build the project and resolve the child's exit code, 1 for one that a signal
 * ended or that did not start.
 *
 * @internal
 */
export async function runBuild(options: RunBuildOptions): Promise<number> {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./build-child.js', import.meta.url)),
      options.rootDir,
      ...(options.test === true ? ['--test'] : []),
      ...(options.publicDir === undefined ? [] : ['--public-dir', options.publicDir]),
      ...(options.configDir === undefined ? [] : ['--config-dir', options.configDir]),
    ],
    {
      cwd: options.rootDir,
      env: { ...options.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  const exited = new Promise<number>((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
  const [code] = await Promise.all([
    exited,
    relay(child.stdout, options.stdout),
    relay(child.stderr, options.stderr),
  ]);
  return code;
}
