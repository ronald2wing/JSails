/**
 * The database-backed config store (`@jsails/config/database`): the
 * `jsails_config` model and {@link createDatabaseConfigStore}. A separate
 * subpath, so importing `@jsails/config` (the plugin a config lists) loads no
 * data layer. An app that persists config provides the store under
 * `configStoreToken` from its own plugin and names it in
 * `configPlugin({ store: configStoreToken })`.
 */

export { JsailsConfigEntry, configModels } from './models.js';
export { createDatabaseConfigStore, type DatabaseConfigStoreOptions } from './store.js';
