/**
 * The database-backed feature store (`@jsails/flags/database`): the
 * `jsails_feature_flag` model and {@link createDatabaseFlagStore}. A separate
 * subpath, so importing `@jsails/flags` (the plugin a config lists) loads no
 * data layer. An app that persists flags provides the store under
 * `featureStoreToken` from its own plugin and names it in
 * `flagsPlugin({ store: featureStoreToken })`.
 */

export { JsailsFeatureFlag, flagsModels } from './models.js';
export { createDatabaseFlagStore, type DatabaseFlagStoreOptions } from './store.js';
