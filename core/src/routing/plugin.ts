/**
 * First-party `routing` plugin: builds the {@link RouteManifest} from the
 * application's build manifest and publishes it under a typed service token
 * so the pipeline can resolve it from the registry after the plugins run.
 *
 * `routingPlugin()` configures a plugin named `routing` on the
 * `definePlugin` contract. It takes no options: the route directories are a
 * convention the build's project index applies, so the runtime never reads a
 * directory.
 *
 * Setup reads the manifest from the setup context's project loader, maps its
 * `pages/` and `api/` files with `buildRouteManifest` (the same route law the
 * build reported against), and provides the result under
 * {@link routeManifestToken}. It opens nothing and returns no cleanup: the
 * manifest is static.
 */

import { definePlugin, type PluginFactory } from '../plugins/contract/define-plugin.js';
import { loadRouteManifest } from '../kernel/built-project-loader.js';
import { routeManifestToken } from './token.js';

/**
 * The first-party `routing` plugin. Its setup provides the manifest under
 * {@link routeManifestToken}.
 */
export const routingPlugin: PluginFactory<undefined> = definePlugin({
  name: 'routing',
  provides: [routeManifestToken],
  async setup({ project, services }) {
    services.provide(routeManifestToken, await loadRouteManifest(project));
  },
});
