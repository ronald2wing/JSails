/**
 * The data surface of a plugin's setup context: the contract between the
 * kernel, which knows what a plugin was granted, and the data layer, which
 * knows how to hand out no more than that.
 *
 * The data layer's plugin provides a {@link PluginDataService} under
 * {@link pluginDataToken}. `context.data.open()` passes it the models the
 * plugin owns and, for a gated plugin, the model names its grants cover; the
 * service answers with its own handle, which core treats as opaque
 * (`pluginData` of `@jsails/database` gives it its type). The models of gated
 * plugins reach the data layer as {@link PluginModelSource}s, through the
 * substrate context, because an app's own model list cannot name them.
 */

import { createServiceToken, type ServiceToken } from '../../extensions/services.js';
import type { PluginModel } from '../contract/instance.js';

/**
 * A plugin's access to data: `open` gives the data layer's handle on the
 * models the plugin owns and those its grants name, and nothing else. Opening
 * it connects nothing. Calls fail with `plugin.data_unavailable` in an
 * application without the data layer, and with `plugin.not_permitted` for a
 * gated plugin that holds no data permission.
 *
 * @public
 */
export interface PluginData {
  open(): Promise<object>;
}

/**
 * What one plugin may reach.
 *
 * @public
 */
export interface PluginDataScope {
  /** The plugin, by instance name. */
  readonly plugin: string;
  /** The model classes it owns: read and write. */
  readonly owned: readonly PluginModel[];
  /** Names of other models whose rows it may read (`data.read:<Model>`). */
  readonly read: readonly string[];
  /** Names of other models it may read and write (`data.write:<Model>`). */
  readonly write: readonly string[];
}

/**
 * What the data layer provides under {@link pluginDataToken}.
 *
 * @public
 */
export interface PluginDataService {
  open(scope: PluginDataScope): Promise<object>;
}

/**
 * The models of one gated plugin, for the data layer to bind: each table must
 * start with `tablePrefix`, the prefix of the plugin's manifest. `load`
 * imports the plugin's schema module and is shared by its callers.
 *
 * @public
 */
export interface PluginModelSource {
  readonly plugin: string;
  readonly tablePrefix: string;
  load(): Promise<readonly PluginModel[]>;
}

/**
 * The service the data layer's plugin provides. It carries no permission
 * label: a plugin reaches it through `context.data`, whose scope the kernel
 * builds, never by token.
 *
 * @public
 */
export const pluginDataToken: ServiceToken<PluginDataService> =
  createServiceToken<PluginDataService>('plugin.data');
