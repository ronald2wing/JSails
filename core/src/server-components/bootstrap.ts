/**
 * `loadManifestComponents(manifest)`: the server components of an
 * application's build manifest, as registry entries.
 *
 * The build's project index lists every module under `components/` with the
 * id it assigns (`componentIdFor`: the path below `components/`, kebab-cased)
 * and the export that holds its definition. This function loads each module
 * through the manifest's own loader and pairs the export with its id; the
 * server-components plugin builds the application's registry from the
 * result, so nothing is registered into shared module state and an app never
 * lists its components by hand.
 *
 * Server-only: reached through the server-components extension and
 * introspection, never a browser-safe entry.
 */

import { manifestModule, type AppManifest } from '../kernel/project-loader.js';
import { ComponentRegistryErrors, type ComponentEntry } from './registry.js';

/**
 * Load the server components `manifest` lists and return their entries, in
 * manifest order. A module that does not export its listed definition fails
 * with `component_registry.missing_export`; the definitions themselves are
 * validated when the registry is built.
 *
 * @public
 */
export async function loadManifestComponents(
  manifest: AppManifest,
): Promise<readonly ComponentEntry[]> {
  return Promise.all(
    manifest.components.map(async ({ id, file, exportName }) => {
      const namespace = (await manifestModule(manifest, file).load()) as Record<string, unknown>;
      if (!Object.hasOwn(namespace, exportName)) {
        throw new ComponentRegistryErrors.Error('missing_export', { id });
      }
      return { id, definition: namespace[exportName] as ComponentEntry['definition'] };
    }),
  );
}
