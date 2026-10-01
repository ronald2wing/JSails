/**
 * The bare names of a generated app after its build (stage `bare-names`).
 *
 * `checkBareNames` reads the app's symbol table (the list the build writes to
 * `dist/symbols.js`, whose import loads no provider) and parses every module
 * the build emitted (`dist/` and the client bundle in
 * `public/assets/`): a name of the table that one leaves free was not injected
 * and would be a `ReferenceError`. `guardScript` assembles the app in a process
 * that throws when a catalog name is assigned to `globalThis`, and requires the
 * process to end with the globals it started with. `checkFixtureBareNames` does
 * both for every fixture.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repoRoot, toPosix } from '../workspaces.mjs';

/** The parser and scope walker the build itself injects with. */
async function loadScopeWalker() {
  const require = createRequire(join(repoRoot, 'core', 'package.json'));
  const [{ parseSync }, { collectUnmatchedIdentifiers }] = await Promise.all([
    import(pathToFileURL(require.resolve('rolldown/utils')).href),
    import(
      pathToFileURL(join(repoRoot, 'core', 'dist', 'src', 'compiler', 'scope-walker.js')).href
    ),
  ]);
  return (code) =>
    collectUnmatchedIdentifiers(parseSync('module.js', code, { sourceType: 'module' }).program);
}

/** The modules below `dir`, as paths relative to it. */
function modulesOf(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((path) =>
    /\.m?js$/.test(path),
  );
}

/** The names of the app's symbol table, as its build listed them. */
export async function tableNames(appDir) {
  const file = join(appDir, 'dist', 'symbols.js');
  if (!existsSync(file)) throw new Error('the app has no dist/symbols.js: it was not built');
  const { default: table } = await import(pathToFileURL(file).href);
  return table.symbols.map((symbol) => symbol.name);
}

/** Fail on a name of the symbol table a built module leaves free. */
export async function checkBareNames(appDir) {
  const names = new Set(await tableNames(appDir));
  if (names.size === 0) throw new Error('the symbol table is empty');
  const freeIdentifiers = await loadScopeWalker();
  const failures = [];
  let modules = 0;
  for (const output of ['dist', 'public/assets']) {
    for (const path of modulesOf(join(appDir, output))) {
      modules += 1;
      const free = freeIdentifiers(readFileSync(join(appDir, output, path), 'utf8'));
      for (const name of free)
        if (names.has(name)) failures.push(`${output}/${toPosix(path)}: ${name}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`names left free after the build: ${failures.join(', ')}`);
  }
  return `${names.size} names, none free in ${modules} modules`;
}

/**
 * The dependencies of core that put names of their own on `globalThis`: zod its
 * registry, TypeORM its metadata storage (when first read) and tslib's helpers.
 */
const GLOBAL_DEPENDENCIES = ['zod', 'typeorm'];

/** Script lines that load those dependencies as core resolves them, before a baseline is taken. */
export const LOAD_GLOBAL_DEPENDENCIES = `
    const [{ createRequire }, { pathToFileURL }] = await Promise.all([
      import('node:module'),
      import('node:url'),
    ]);
    const { resolve } = createRequire(import.meta.resolve('jsails'));
    for (const dependency of ${JSON.stringify(GLOBAL_DEPENDENCIES)}) {
      const module = await import(pathToFileURL(resolve(dependency)).href);
      module.getMetadataArgsStorage?.();
    }
`;

/**
 * The environment the guard script runs in. The AWS SDK (a disk of
 * `@jsails/filesystem`) defines a global of its own unless told not to.
 */
export const GUARD_ENV = Object.freeze({
  NODE_ENV: 'test',
  JSAILS_ENV: 'test',
  AWS_LAMBDA_NODEJS_NO_GLOBAL_AWSLAMBDA: 'true',
});

/**
 * A script run inside the fixture with `node --input-type=module`: assemble the
 * app, with every name of its table (`names`) refused on `globalThis`.
 */
export function guardScript(names) {
  return `${LOAD_GLOBAL_DEPENDENCIES}
    for (const name of ${JSON.stringify(names)}) {
      if (name in globalThis) throw new Error('already a global: ' + name);
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get: () => undefined,
        set: () => {
          throw new Error('assigned to globalThis: ' + name);
        },
      });
    }
    const before = Object.getOwnPropertyNames(globalThis);
    const { createTestApp } = await import('jsails/testing');
    const app = await createTestApp({ configPath: 'jsails.app.js' });
    await app.close();
    const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.includes(name));
    if (added.length > 0) throw new Error('globals added: ' + added.join(', '));
    console.log('BARE_NAMES_OK');
  `;
}

/**
 * Scan what every fixture built, and assemble each that has an app under the
 * guard: `runGuard(script, fixture)` runs it inside the fixture and resolves
 * with its `stdout`.
 */
export async function checkFixtureBareNames(fixtures, runGuard) {
  const checked = [];
  for (const fixture of fixtures) {
    const scanned = await checkBareNames(fixture.dir);
    if (fixture.assembles) {
      const { stdout } = await runGuard(guardScript(await tableNames(fixture.dir)), fixture);
      if (!stdout.includes('BARE_NAMES_OK')) {
        throw new Error(`the bare-name guard of ${fixture.name} did not finish`);
      }
    }
    checked.push(
      `${basename(fixture.dir)}: ${scanned}${fixture.assembles ? ', assembled clean' : ''}`,
    );
  }
  return checked.join('; ');
}
