/**
 * The `database()` plugin and `databaseToken`, the token of the substrate
 * handle that opens the application's data source, and `pluginData`, the data
 * a plugin's setup context was given.
 */

export { database, databaseToken, type DatabasePluginOptions } from './database-plugin.js';
export { pluginData, type PluginDataHandle } from './plugin-data.js';
