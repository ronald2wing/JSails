/**
 * Building a project in this process: what the build child runs, and what a
 * tool that builds many apps calls. The project's tree is `rootDir`; its Vite
 * config may sit elsewhere (beside an app config that names another root), and
 * its public directory is the app's. The caller's `NODE_ENV` is the bundler's
 * (Vite reads and writes it), so an app's own `jsails build` runs this in a
 * process of its own under `production` (`run-build.ts`).
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { BuildErrors } from './build-errors.js';
import { jsails, PLUGIN_NAME, TEST_MODE, type JsailsPluginOptions } from './jsails-plugin.js';

/** The Vite configs a project may have, in the order Vite looks for them. */
const CONFIG_FILES = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts'];

/**
 * Options of {@link buildProject}.
 *
 * @internal
 */
export interface BuildProjectOptions {
  readonly rootDir: string;
  /**
   * The app's public directory, handed to Vite as its `publicDir` over the
   * config's: the client bundle is written below it.
   */
  readonly publicDir?: string;
  /** The directory the project's Vite config is looked for in. Defaults to `rootDir`. */
  readonly configDir?: string;
  /** Build the server modules and the test files only. */
  readonly test?: boolean;
  /**
   * Build without the project's Vite config, with `jsails()` alone and these
   * options: for a tool whose environment does not hold the config's plugins.
   */
  readonly standalone?: JsailsPluginOptions;
  readonly logLevel?: 'info' | 'warn' | 'error' | 'silent';
}

/**
 * Build the project under `rootDir` with its Vite config, looked for in
 * `configDir` (a project without one is built with `jsails()` alone).
 *
 * @throws `build.index_failed`, after every diagnostic was printed;
 *   `build.plugin_missing` when the config does not use `jsails()`; whatever
 *   the bundler fails with.
 * @internal
 */
export async function buildProject(options: BuildProjectOptions): Promise<void> {
  const { createBuilder } = await import('vite');
  const { rootDir, standalone, publicDir } = options;
  const configDir = options.configDir ?? rootDir;
  const configFile =
    standalone === undefined
      ? CONFIG_FILES.map((file) => join(configDir, file)).find((file) => existsSync(file))
      : undefined;
  const builder = await createBuilder({
    root: rootDir,
    mode: options.test === true ? TEST_MODE : 'production',
    logLevel: options.logLevel ?? 'warn',
    ...(publicDir === undefined ? {} : { publicDir }),
    ...(configFile === undefined
      ? { configFile: false, plugins: [jsails(standalone)] }
      : { configFile, configLoader: 'native' }),
  });
  if (!builder.config.plugins.some((plugin) => plugin.name === PLUGIN_NAME)) {
    throw new BuildErrors.Error('plugin_missing');
  }
  await builder.buildApp();
}
