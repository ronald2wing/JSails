/**
 * The data of a plugin the app config declares: the models it contributes. The
 * gated context answers the same question from grants, through the same
 * functions. The contribution reader loads on first call, so listing a plugin
 * does not cost it.
 */

import type { ServiceRegistry } from '../../extensions/services.js';
import { PluginErrors } from '../contract/errors.js';
import type { PluginInstance, PluginModel } from '../contract/instance.js';
import { pluginDataToken, type PluginData, type PluginDataScope } from './plugin-data.js';

/** The model classes `instance` contributes. */
export async function contributedModels(instance: PluginInstance): Promise<readonly PluginModel[]> {
  const { loadPluginContribution } = await import('../contract/contributions.js');
  const schema = await loadPluginContribution(instance, 'schema');
  return schema?.models ?? [];
}

/** Open `scope` through the application's data layer. */
export async function openDataScope(
  registry: ServiceRegistry,
  scope: PluginDataScope,
): Promise<object> {
  const service = registry.tryGet(pluginDataToken);
  if (service === undefined) {
    throw new PluginErrors.Error('data_unavailable', { plugin: scope.plugin });
  }
  return service.open(scope);
}

/** The data surface of a plugin the app config declares: the models it contributes. */
export function openPluginData(instance: PluginInstance, registry: ServiceRegistry): PluginData {
  return Object.freeze({
    open: async () =>
      openDataScope(registry, {
        plugin: instance.name,
        owned: await contributedModels(instance),
        read: [],
        write: [],
      }),
  });
}
