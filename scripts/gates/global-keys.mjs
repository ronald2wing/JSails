/**
 * The framework puts nothing on `globalThis`: a fresh process that imports
 * every subpath of the `jsails` package ends with the string-keyed globals it
 * started with, and so does one that assembles the static starter, its server
 * modules built by `@jsails/dev`, while every name of its symbol table is refused on
 * `globalThis`. No compiled module of that app leaves a name of the table
 * free, so nothing needs a global to run.
 *
 * The names two dependencies of core define themselves (zod, TypeORM) are part
 * of the baseline. Symbol keys (`Symbol.for`) are not names: the execution context and the
 * caches that two copies of the framework share are there on purpose.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildStarter } from '../check-access.mjs';
import { exitStatus, run as runProcess } from '../subprocess.mjs';
import {
  GUARD_ENV,
  LOAD_GLOBAL_DEPENDENCIES,
  checkBareNames,
  guardScript,
  tableNames,
} from '../verify-starter/bare-names.mjs';

export const name = 'global-keys';
export const description =
  'importing every jsails subpath and assembling the static starter add no key to globalThis, and its build leaves no bare name free';
export const needsBuild = true;

/** Where the starter is generated: inside the checkout, so it resolves the workspaces. */
const STARTER_DIR = join('test-results', 'global-keys', 'starter');

/** The subpaths `core/package.json` exports, as specifiers. */
export function subpaths(manifest) {
  return Object.keys(manifest.exports)
    .filter((key) => !key.endsWith('.json') && !key.includes('*'))
    .map((key) => manifest.name + key.slice(1));
}

/** A script that imports `specifiers` one by one and names each one's new globals. */
export function importScript(specifiers) {
  return `${LOAD_GLOBAL_DEPENDENCIES}
    let known = new Set(Object.getOwnPropertyNames(globalThis));
    for (const specifier of ${JSON.stringify(specifiers)}) {
      await import(specifier);
      const names = Object.getOwnPropertyNames(globalThis);
      for (const name of names) {
        if (!known.has(name)) console.log('ADDED ' + specifier + ' ' + name);
      }
      known = new Set(names);
    }
    console.log('IMPORTS_OK');
  `;
}

async function runScript(script, cwd) {
  const outcome = await runProcess(process.execPath, ['--input-type=module', '--eval', script], {
    cwd,
    env: { ...process.env, ...GUARD_ENV },
    capture: true,
  });
  return { status: exitStatus(outcome), output: outcome.output.trim() };
}

export async function run({ repoRoot }) {
  const failures = [];
  const core = join(repoRoot, 'core');
  const manifest = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8'));
  const imports = await runScript(importScript(subpaths(manifest)), core);
  if (imports.status !== 0 || !imports.output.includes('IMPORTS_OK')) {
    failures.push(`the subpaths do not import: ${imports.output.slice(-1000)}`);
  }
  for (const [, specifier, key] of imports.output.matchAll(/^ADDED (\S+) (.+)$/gm)) {
    failures.push(`importing ${specifier} adds globalThis.${key}`);
  }

  const dir = await buildStarter(repoRoot, 'starter', join(repoRoot, STARTER_DIR));
  try {
    await checkBareNames(dir);
  } catch (error) {
    failures.push(error.message);
  }
  const assembled = await runScript(guardScript(await tableNames(dir)), dir);
  if (assembled.status !== 0 || !assembled.output.includes('BARE_NAMES_OK')) {
    failures.push(`the static starter does not assemble clean: ${assembled.output.slice(-1000)}`);
  }
  return failures;
}
