/**
 * The `@jsails/dev` a project installs: the build, sync, type-check, lint
 * and `.jsails` layout steps core's commands run (the `.jsails` compiler lives
 * there).
 *
 * `@jsails/dev` is a development dependency of the app, not of the framework,
 * so core never imports it: like `jsails jamal`, a command resolves the
 * package from the project root. Without it the command prints the install
 * line and exits 1.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { importFile } from '../support/project-paths.server.js';

/** The package that implements the steps. */
export const DEV_PACKAGE = '@jsails/dev';

const DEV_PACKAGE_ERRORS = {
  not_installed: {
    kind: 'unavailable',
    message: '@jsails/dev is not installed in this project',
    suggestion: 'Install it: npm install --save-dev @jsails/dev',
  },
  incompatible: {
    kind: 'internal',
    message: 'the installed @jsails/dev package does not export what this command runs',
    suggestion: 'Install the @jsails/dev version that matches jsails',
  },
} as const;

/** The codes of driving the project's `@jsails/dev`, `dev_package.*`. */
export const DevPackageErrors: ErrorRegistry<'dev_package', typeof DEV_PACKAGE_ERRORS> =
  defineErrors('dev_package', DEV_PACKAGE_ERRORS);

/** What `@jsails/dev`'s steps are run with. Lines are unterminated. */
export interface DevStepOptions {
  readonly rootDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** What `@jsails/dev`'s lint runs with. */
export interface DevLintOptions extends DevStepOptions {
  /** Apply the fixes ESLint proposes. */
  readonly fix?: boolean;
}

/** What `@jsails/dev`'s build runs with. */
export interface DevBuildOptions extends DevStepOptions {
  /**
   * The app's public directory, where the client bundle is written below
   * `assets/`. Defaults to `<rootDir>/public`.
   */
  readonly publicDir?: string;
  /** The directory the project's Vite config is in. Defaults to `rootDir`. */
  readonly configDir?: string;
  /** Build the server modules and the test files only. */
  readonly test?: boolean;
  /** Stops the build. */
  readonly signal?: AbortSignal;
}

/** Where `jsails convert` runs and prints. */
export interface DevConvertOptions {
  readonly cwd: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** What the package does for core's commands; the `run*` steps resolve an exit code. */
export interface DevPackage {
  readonly runBuild: (options: DevBuildOptions) => Promise<number>;
  readonly runSync: (options: DevStepOptions) => Promise<number>;
  readonly runTypecheck: (options: DevStepOptions) => Promise<number>;
  readonly runLint: (options: DevLintOptions) => Promise<number>;
  readonly runConvert: (component: string, options: DevConvertOptions) => Promise<number>;
  /** The files of the folder a single-file component splits into, or `undefined`. */
  readonly planComponentFolder: (
    source: string,
    file: string,
  ) => Promise<readonly { readonly path: string; readonly text: string }[] | undefined>;
  /** Whether the project syncs `.jsails` sidecars, which a component folder needs. */
  readonly syncsSidecars: (rootDir: string) => Promise<boolean>;
}

const STEPS = [
  'runBuild',
  'runSync',
  'runTypecheck',
  'runLint',
  'runConvert',
  'planComponentFolder',
  'syncsSidecars',
] as const;

/**
 * The `@jsails/dev` installed for the project at `rootDir`.
 *
 * @throws `dev_package.not_installed`, `dev_package.incompatible`.
 */
export async function importDevPackage(rootDir: string): Promise<DevPackage> {
  let entry: string;
  try {
    entry = createRequire(join(rootDir, 'package.json')).resolve(DEV_PACKAGE);
  } catch (error) {
    throw new DevPackageErrors.Error('not_installed', {}, { cause: error });
  }
  const module = await importFile<Partial<Record<(typeof STEPS)[number], unknown>>>(entry);
  if (STEPS.some((step) => typeof module[step] !== 'function')) {
    throw new DevPackageErrors.Error('incompatible');
  }
  return module as DevPackage;
}
