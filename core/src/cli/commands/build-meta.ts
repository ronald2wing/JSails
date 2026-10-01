/**
 * `build:meta` — the pre-`tsc` generation step, run by the project's own
 * `@jsails/dev` install.
 *
 * The project index (`@jsails/dev`) is the only thing that scans a project:
 * it indexes the tree once, fails on any diagnostic (a duplicate route or
 * component id names both files), and writes the build manifest
 * (`.jsails/manifest.ts`, which the app's `tsc` compiles), the route
 * register, the code index, the model registry and the symbol tables. `@jsails/dev`
 * is a development dependency of the app, not of the framework, so core never
 * imports it: like `jsails jamal`, this command resolves the package from the
 * project root and calls its `runBuildMeta`. Without the package it prints
 * the install line and exits 1.
 *
 * The command takes no app config: it is a pure source-to-source transform over
 * the project tree. `--dir <path>` relocates the project root (defaults to the
 * current working directory).
 */

import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import { defineErrors, type ErrorRegistry } from '../../errors/registry.js';
import { importFile } from '../../support/project-paths.server.js';
import type { CommandModule } from '../descriptor.js';
import type { BUILD_DIR_OPTIONS } from '../manifest.js';
import { writeFailure } from '../report.js';

/** The package that implements the step. */
export const DEV_PACKAGE = '@jsails/dev';

/**
 * What `@jsails/dev` exports as `runBuildMeta`: run the step for one project
 * and return its exit code. Lines go to `stdout`/`stderr` unterminated.
 *
 * @internal
 */
export type BuildMetaRunner = (options: {
  readonly rootDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}) => Promise<number>;

const BUILD_META_ERRORS = {
  dev_not_installed: {
    kind: 'unavailable',
    message: '@jsails/dev is not installed in this project',
    suggestion: 'Install it: npm install --save-dev @jsails/dev',
  },
  invalid_dev_package: {
    kind: 'internal',
    message: 'the installed @jsails/dev package does not export runBuildMeta',
    suggestion: 'Install the @jsails/dev version that matches jsails',
  },
} as const;

/**
 * `jsails build:meta`'s codes, `build_meta.*`: the project's `@jsails/dev`
 * install is missing or is not one this framework can drive.
 */
export const BuildMetaErrors: ErrorRegistry<'build_meta', typeof BUILD_META_ERRORS> = defineErrors(
  'build_meta',
  BUILD_META_ERRORS,
);

/** Options for {@link runMetaCommand}. */
interface MetaCommandOptions {
  /** Project root to scan. Defaults to the current working directory. */
  readonly dir?: string;
  /** The environment a failure report reads `JSAILS_DEBUG` from. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The `runBuildMeta` of the `@jsails/dev` installed for the project at `rootDir`. */
async function resolveRunner(rootDir: string): Promise<BuildMetaRunner> {
  let entry: string;
  try {
    entry = createRequire(join(rootDir, 'package.json')).resolve(DEV_PACKAGE);
  } catch (error) {
    throw new BuildMetaErrors.Error('dev_not_installed', {}, { cause: error });
  }
  const module = await importFile<{ readonly runBuildMeta?: unknown }>(entry);
  if (typeof module.runBuildMeta !== 'function') {
    throw new BuildMetaErrors.Error('invalid_dev_package');
  }
  return module.runBuildMeta as BuildMetaRunner;
}

/**
 * Run the `build:meta` step. Returns 0 on success, 1 on a scan/write failure
 * or a missing `@jsails/dev`. Every message is value-free: a diagnostic names
 * project-relative files, never source text.
 */
export async function runMetaCommand(options: MetaCommandOptions = {}): Promise<number> {
  const rootDir = resolve(options.dir ?? process.cwd());
  const env = options.env ?? {};
  try {
    const run = await resolveRunner(rootDir);
    return await run({
      rootDir,
      env,
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
    });
  } catch (error) {
    await writeFailure(error, (line) => console.error(line), { label: 'build:meta', env });
    return 1;
  }
}

/** `jsails build:meta`. */
export const buildMetaCommand: CommandModule<typeof BUILD_DIR_OPTIONS, 'environment'> = {
  run: (context) =>
    runMetaCommand({ dir: resolve(context.cwd, context.values.dir ?? '.'), env: context.env }),
};
