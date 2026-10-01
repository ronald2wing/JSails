/**
 * `testRouteManifest(files)`: the route manifest of an app given in code, for
 * a test that assembles an app with `createApp` instead of building one.
 *
 * The runtime never walks a directory: the build manifest lists every route
 * file with a loader. A test hands the same thing in, one module (or loader)
 * per path below `pages/` or `api/`, and gets the manifest the routing plugin
 * would build from it, under the same route law.
 */

import { buildRouteManifest, type RouteManifest, type RouteSource } from '../routing/routes.js';

/**
 * One route file's module: the module namespace itself, or a loader of it.
 *
 * @public
 */
export type TestRouteModule = object | (() => Promise<unknown>);

/**
 * The route files of a test app, by path below their directory
 * (`'blog/[slug].tsx'`).
 *
 * @public
 */
export interface TestRouteFiles {
  readonly pages?: Readonly<Record<string, TestRouteModule>>;
  readonly api?: Readonly<Record<string, TestRouteModule>>;
}

function sources(dir: string, files: Readonly<Record<string, TestRouteModule>> = {}) {
  return Object.entries(files).map(([path, module]): RouteSource => ({
    path,
    module: {
      file: `${dir}/${path}`,
      load:
        typeof module === 'function'
          ? (module as () => Promise<unknown>)
          : () => Promise.resolve(module),
    },
  }));
}

/**
 * The route manifest of `files`.
 *
 * @throws `RouteManifestError` for the first problem the route law finds.
 * @public
 */
export function testRouteManifest(files: TestRouteFiles): RouteManifest {
  return buildRouteManifest({
    pages: sources('pages', files.pages),
    api: sources('api', files.api),
  });
}
