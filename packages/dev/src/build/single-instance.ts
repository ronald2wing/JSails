/**
 * One Preact on the server, and the framework's packages wherever the app has
 * none.
 *
 * The server build leaves every package external, so Node resolves `preact`
 * from the app and the framework's own `preact` from where `jsails` really
 * lies. Installed, those are one file. With a `file:` linked `jsails` they are
 * two copies: hooks of the app's copy would run under the framework's
 * renderer and throw. So an import of a package that holds the renderer's
 * state ({@link SINGLE}) is rewritten to the framework's copy whenever the
 * app's is another file.
 *
 * And the build writes imports of the framework's bare names (`useState`,
 * `signal`) into every module, from packages the framework depends on and the
 * app may not install (the CLI preset, under a package manager that does not
 * hoist). An import of a framework dependency the app cannot resolve is
 * rewritten to the framework's copy. Everything else keeps its bare
 * specifier, so the output can move, and an app's own version of a package
 * the framework also uses stays the app's.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { loadBuildToolkit } from 'jsails/build';

/** Packages whose module state the renderer shares: never two copies. */
const SINGLE: ReadonlySet<string> = new Set(['preact', '@preact/signals']);

/** The package an import specifier names, or `undefined` for a path, builtin or virtual id. */
function packageOf(specifier: string): string | undefined {
  if (!/^[@a-z0-9]/i.test(specifier) || specifier.includes(':')) return undefined;
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

/** The directory Node finds package `name` in from `from`, or `undefined`. */
function packageDirectory(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Answers what an import of a specifier by the app at `rootDir` is rewritten
 * to, or `undefined` when it stays as it is.
 *
 * @internal
 */
export async function sharedSpecifiers(
  rootDir: string,
): Promise<(specifier: string) => string | undefined> {
  const { realPath, resolveFrameworkImport } = await loadBuildToolkit();
  const framework = dirname(resolveFrameworkImport('jsails/package.json').path);
  const manifest = JSON.parse(readFileSync(join(framework, 'package.json'), 'utf8')) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  const dependencies = new Set(Object.keys(manifest.dependencies ?? {}));
  const decided = new Map<string, boolean>();
  const rewritten = (name: string): boolean => {
    const known = decided.get(name);
    if (known !== undefined) return known;
    const own = packageDirectory(rootDir, name);
    const theirs =
      own !== undefined && SINGLE.has(name) ? packageDirectory(framework, name) : undefined;
    const rewrite =
      own === undefined || (theirs !== undefined && realPath(own) !== realPath(theirs));
    decided.set(name, rewrite);
    return rewrite;
  };
  return (specifier) => {
    const name = packageOf(specifier);
    if (name === undefined || !dependencies.has(name) || !rewritten(name)) return undefined;
    return resolveFrameworkImport(specifier).url;
  };
}
