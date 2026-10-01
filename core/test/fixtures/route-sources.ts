/**
 * Route sources and app manifests for fixture trees written to disk.
 *
 * The runtime never walks a directory: the build's project index lists the
 * route files and the manifest imports them. A test that writes compiled
 * route modules under a temporary root stands in for that index here, listing
 * the files of its `pages/` and `api/` directories with an import of each, so
 * the route law and the runtime see exactly what a built manifest hands them.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CODE_INDEX_FILE, CODE_INDEX_VERSION, emitCodeIndex } from '../../src/build/code-index.js';
import { walkSortedFiles } from '../../src/compiler/sorted-file-walk.js';
import {
  defineAppManifest,
  type AppManifest,
  type ManifestHooks,
  type ManifestRouteFile,
  type ModuleLoader,
  staticProjectLoader,
  type ProjectLoader,
} from '../../src/kernel/project-loader.js';
import {
  buildRouteManifest,
  type RouteManifest,
  type RouteModuleRef,
} from '../../src/routing/routes.js';
import type { RequestErrorHook } from '../../src/server/request-errors.js';
import { importFile } from '../../src/support/project-paths.server.js';

/** Where a fixture tree keeps its route files. */
export interface FixtureRouteOptions {
  /** The pages directory below the root (default `pages`). */
  readonly pagesDir?: string;
  /** The API directory below the root (default `api`). */
  readonly apiDir?: string;
  /** Route module extensions (default the compiled `.js`, `.mjs`). */
  readonly extensions?: readonly string[];
  /** The app's request-error hook, in place of an `app/error.js` in the tree. */
  readonly onError?: RequestErrorHook;
}

const COMPILED_EXTENSIONS: readonly string[] = ['.js', '.mjs'];

/** Every file below `dir` with one of `extensions`, as the build's walk lists it. */
function listFiles(dir: string, extensions: readonly string[]): readonly string[] {
  return walkSortedFiles(dir, { extensions: new Set(extensions) });
}

/** The route files of `root` and a loader per file, keyed by source id. */
function collect(
  root: string,
  options: FixtureRouteOptions,
): {
  readonly modules: Record<string, ModuleLoader>;
  readonly pages: readonly ManifestRouteFile[];
  readonly api: readonly ManifestRouteFile[];
  readonly hooks: ManifestHooks;
} {
  const extensions = options.extensions ?? COMPILED_EXTENSIONS;
  const modules: Record<string, ModuleLoader> = {};
  const files = (dir: string): readonly ManifestRouteFile[] =>
    listFiles(join(root, dir), extensions).map((path) => {
      const file = `${dir}/${path}`;
      const absolute = join(root, dir, path);
      modules[file] = () => importFile(absolute);
      return { path, file };
    });
  const pages = files(options.pagesDir ?? 'pages');
  const errorPage = pages.find(({ path }) => path === '_error.js');
  const { onError } = options;
  if (onError !== undefined) modules['app/error.ts'] = () => Promise.resolve({ default: onError });
  const error =
    onError === undefined
      ? files('app').find(({ path }) => path === 'error.js')
      : { file: 'app/error.ts' };
  return {
    pages: pages.filter((entry) => entry !== errorPage),
    api: files(options.apiDir ?? 'api'),
    modules,
    hooks: {
      ...(error === undefined ? {} : { error: error.file }),
      ...(errorPage === undefined ? {} : { errorPage: errorPage.file }),
    },
  };
}

/** The app manifest of the fixture tree under `root`: its route files and error hooks. */
export function fixtureManifest(root: string, options: FixtureRouteOptions = {}): AppManifest {
  const { modules, pages, api, hooks } = collect(root, options);
  return defineAppManifest({
    version: 1,
    modules,
    pages,
    api,
    jobs: [],
    commands: [],
    components: [],
    hooks,
  });
}

/** A project loader serving {@link fixtureManifest}. */
export function fixtureProject(root: string, options: FixtureRouteOptions = {}): ProjectLoader {
  return staticProjectLoader(fixtureManifest(root, options));
}

/** The route manifest the runtime builds for the fixture tree under `root`. */
export function fixtureRoutes(root: string, options: FixtureRouteOptions = {}): RouteManifest {
  const { modules, pages, api } = collect(root, options);
  const source = (entry: ManifestRouteFile) => {
    const load = modules[entry.file];
    if (load === undefined) throw new Error(`no loader for ${entry.file}`);
    return { path: entry.path, module: { file: entry.file, load } };
  };
  return buildRouteManifest({ pages: pages.map(source), api: api.map(source) });
}

const fileModules = new Map<string, RouteModuleRef>();

/**
 * The module reference of the compiled module at `absolute`, one per path,
 * as a manifest hands the runtime one loader per module.
 */
export function fileModule(absolute: string): RouteModuleRef {
  let ref = fileModules.get(absolute);
  if (ref === undefined) {
    ref = Object.freeze({ file: absolute, load: () => importFile(absolute) });
    fileModules.set(absolute, ref);
  }
  return ref;
}

/** A relative import specifier for a posix path, with URL-significant characters escaped. */
function specifierOf(relative: string): string {
  return relative.replace(/[%#?]/g, (character) => encodeURIComponent(character));
}

/**
 * Write `dist/.jsails/manifest.js` under `root`, listing the fixture tree's
 * route files where they are and its built commands (`dist/commands/`), as
 * the build writes it for a compiled app: a command that refuses an unbuilt
 * app (`build`, `serve`, `inspect`) then reads its routes from it in a child
 * process, and the dispatcher finds its commands there.
 */
export function writeBuiltManifest(root: string, options: FixtureRouteOptions = {}): void {
  const extensions = options.extensions ?? COMPILED_EXTENSIONS;
  const lines: string[] = [];
  const files = (dir: string): readonly ManifestRouteFile[] =>
    listFiles(join(root, dir), extensions).map((path) => {
      const file = `${dir}/${path}`;
      lines.push(
        `    ${JSON.stringify(file)}: () => import(${JSON.stringify(specifierOf(`../../${file}`))}),`,
      );
      return { path, file };
    });
  const pages = files(options.pagesDir ?? 'pages');
  const api = files(options.apiDir ?? 'api');
  const commands = listFiles(join(root, 'dist', 'commands'), COMPILED_EXTENSIONS).map((path) => {
    const file = `commands/${path.replace(/\.(m?)js$/, '.$1ts')}`;
    lines.push(
      `    ${JSON.stringify(file)}: () => import(${JSON.stringify(specifierOf(`../commands/${path}`))}),`,
    );
    return { name: path.replace(/\.m?js$/, '').replaceAll('/', ':'), file };
  });
  const manifest = join(root, 'dist', '.jsails');
  mkdirSync(manifest, { recursive: true });
  writeFileSync(
    join(manifest, 'manifest.js'),
    [
      'export default {',
      '  version: 1,',
      '  modules: {',
      ...lines,
      '  },',
      `  pages: ${JSON.stringify(pages)},`,
      `  api: ${JSON.stringify(api)},`,
      '  jobs: [],',
      `  commands: ${JSON.stringify(commands)},`,
      '  components: [],',
      '  hooks: {},',
      '};',
      '',
    ].join('\n'),
  );
}

/**
 * Write a `.jsails/index.json` under `root` that a tool reads before anything
 * else: checking it walks the source tree, so with a directory of the tree
 * locked the read fails with the file system's own `EACCES`, an error that is
 * not the framework's, as a tool reading the project must report.
 */
export function writeCodeIndexOver(root: string): void {
  mkdirSync(join(root, '.jsails'), { recursive: true });
  writeFileSync(
    join(root, '.jsails', CODE_INDEX_FILE),
    emitCodeIndex({
      version: CODE_INDEX_VERSION,
      fingerprint: '0'.repeat(64),
      routes: [],
      models: [],
      components: [],
      modules: [],
    }),
  );
}
