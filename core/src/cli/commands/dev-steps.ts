/**
 * `jsails sync`, `jsails typecheck` and `jsails lint`: the development steps
 * the project's own `@jsails/dev` implements. They read the project tree and
 * take no app config.
 */

import { resolve } from 'node:path';

import { DevPackageErrors, importDevPackage, type DevPackage } from '../dev-package.js';
import type { CommandInvocation, CommandModule } from '../descriptor.js';
import type { BUILD_DIR_OPTIONS, LINT_OPTIONS } from '../manifest.js';
import { writeFailure } from '../report.js';

type StepContext =
  CommandInvocation<typeof BUILD_DIR_OPTIONS> | CommandInvocation<typeof LINT_OPTIONS>;

/** Run one step of the project's `@jsails/dev`. */
async function runStep(
  context: StepContext,
  step: 'runSync' | 'runTypecheck' | 'runLint',
  label: string,
): Promise<number> {
  const rootDir = resolve(context.cwd, context.values.dir ?? '.');
  let dev: DevPackage;
  try {
    dev = await importDevPackage(rootDir);
  } catch (error) {
    // `sync` runs from `prepare`, also in an install without the development
    // dependencies, where there is no editor to write declarations for.
    if (step === 'runSync' && DevPackageErrors.is(error, 'not_installed')) {
      context.stdout('jsails sync: @jsails/dev is not installed; nothing to sync');
      return 0;
    }
    await writeFailure(error, (line) => context.stderr(line), { label, env: context.env });
    return 1;
  }
  try {
    return await dev[step]({
      rootDir,
      env: context.env,
      stdout: context.stdout,
      stderr: context.stderr,
      ...('fix' in context.values && context.values.fix === true ? { fix: true } : {}),
    });
  } catch (error) {
    await writeFailure(error, (line) => context.stderr(line), { label, env: context.env });
    return 1;
  }
}

/** `jsails sync`. */
export const syncCommand: CommandModule<typeof BUILD_DIR_OPTIONS, 'environment'> = {
  run: (context) => runStep(context, 'runSync', 'sync'),
};

/** `jsails typecheck`. */
export const typecheckCommand: CommandModule<typeof BUILD_DIR_OPTIONS, 'environment'> = {
  run: (context) => runStep(context, 'runTypecheck', 'typecheck'),
};

/** `jsails lint`. */
export const lintCommand: CommandModule<typeof LINT_OPTIONS, 'environment'> = {
  run: (context) => runStep(context, 'runLint', 'lint'),
};
