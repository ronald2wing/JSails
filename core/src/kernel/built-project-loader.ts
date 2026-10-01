/**
 * The project loader of a built app, and the route manifest read through one.
 *
 * {@link builtProjectLoader} imports the compiled manifest of a built app
 * (`dist/.jsails/manifest.js`, which the app's `tsc` compiles from the
 * generated `.jsails/manifest.ts`) once; a project with no build has the
 * empty manifest, exactly as an empty tree has no routes. {@link
 * loadRouteManifest} applies the route law to a loader's files.
 *
 * The file system side (`built-manifest.server.ts`) and the route law load
 * with the first call, so importing this module, and with it
 * `jsails/kernel`, loads neither. Server-only: the loader imports a file.
 */

import type { RouteManifest } from '../routing/routes.js';
import {
  defineAppManifest,
  EMPTY_APP_MANIFEST,
  manifestRouteSources,
  ProjectErrors,
  type AppManifest,
  type ProjectLoader,
} from './project-loader.js';

/**
 * The route manifest of `loader`'s application, as the routing plugin builds
 * it: what introspection (`jsails inspect`, `explain`, `describe`, the MCP
 * tools) reports.
 *
 * @public
 */
export async function loadRouteManifest(loader: ProjectLoader): Promise<RouteManifest> {
  const [{ buildRouteManifest }, manifest] = await Promise.all([
    import('../routing/routes.js'),
    loader.manifest(),
  ]);
  return buildRouteManifest(manifestRouteSources(manifest));
}

/**
 * The loader of a built app: imports `dist/.jsails/manifest.js` under
 * `rootDir` on the first call and returns the same manifest after. An app
 * with no build has {@link EMPTY_APP_MANIFEST}; a command that must not run
 * without one refuses it first (`jsails serve`, `jsails build`).
 *
 * @throws (from `manifest()`) `project.load_failed` when the module does not
 *   evaluate, `project.invalid_manifest` when its default export is malformed.
 * @public
 */
export function builtProjectLoader(rootDir: string): ProjectLoader {
  let pending: Promise<AppManifest> | undefined;
  const load = async (): Promise<AppManifest> => {
    const { importBuiltManifest } = await import('./built-manifest.server.js');
    let module: { readonly default?: unknown } | undefined;
    try {
      module = await importBuiltManifest(rootDir);
    } catch (error) {
      throw new ProjectErrors.Error('load_failed', {}, { cause: error });
    }
    if (module === undefined) return EMPTY_APP_MANIFEST;
    return defineAppManifest(module.default as AppManifest);
  };
  return Object.freeze({
    manifest(): Promise<AppManifest> {
      if (pending === undefined) {
        const loading = load();
        pending = loading;
        loading.catch(() => {
          // A failed import is retried on the next call; its caller sees the failure.
          if (pending === loading) pending = undefined;
        });
      }
      return pending;
    },
    close: () => Promise.resolve(),
  });
}
