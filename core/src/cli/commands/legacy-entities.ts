/**
 * The legacy entities a schema command covers: those the database config
 * declares (`defineSchemaConfig({ legacyEntities })`) and those the plugins of
 * the app config own (`JsailsPlugin.schema.entities`), so a plugin can own
 * tables without every app listing its entities by hand.
 *
 * The kernel resolves the plugin graph in safe mode: only the plugins the
 * config declares contribute, never plugin state, and no `setup` runs.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { DEFAULT_APP_CONFIG_PATH } from '../../app/config/defaults.js';
import { loadCliApp, type DatabaseConfigModule } from '../config-loader.js';

/**
 * The entities the plugins of the app config own, but for those the database
 * config lists, whose schema the data layer plans. The app config is optional:
 * a project without `jsails.app.js` contributes nothing. A path that was asked
 * for and does not exist is an error.
 */
async function pluginEntities(
  config: DatabaseConfigModule,
  appConfigPath: string | undefined,
): Promise<readonly Function[]> {
  const requested = appConfigPath ?? DEFAULT_APP_CONFIG_PATH;
  if (!existsSync(resolve(requested))) {
    if (appConfigPath === undefined) return [];
    const { MigrationError } = await import('../../migrations/schema-types.js');
    throw new MigrationError('not_found', `app config "${requested}" does not exist`);
  }
  const { resolvePlugins } = await import('../../kernel/resolve-plugins.js');
  const graph = await resolvePlugins(await loadCliApp(requested), { safeMode: true });
  const { collectPluginSchema } = await import('../../plugins/schema.js');
  const schema = await collectPluginSchema(
    graph.entries.filter((_, index) => graph.nodes[index]?.origin !== 'framework'),
    config.plugins,
  );
  return schema.entities;
}

/**
 * The legacy phase's data migrations: the `dataMigrations` export of a
 * database config module, an object of migrations by name. An array is the
 * list a module hands to `defineSchemaConfig({ dataMigrations })`, which the
 * data layer's own phase runs.
 */
export function legacyDataMigrations(module: Readonly<Record<string, unknown>>): unknown {
  const { dataMigrations } = module;
  return Array.isArray(dataMigrations) ? undefined : dataMigrations;
}

/**
 * The legacy entities of `config` and of the plugins at `appConfigPath`.
 *
 * @throws `legacy_entities.table_not_allowed`, before a command touches the
 *   database, for a plugin's entity class that is not one.
 */
export async function commandLegacyEntities(
  config: DatabaseConfigModule,
  appConfigPath: string | undefined,
): Promise<readonly Function[]> {
  const entities = [...config.legacyEntities, ...(await pluginEntities(config, appConfigPath))];
  if (entities.length === 0) return [];
  // Loads TypeORM, which a database without legacy entities does not need.
  const { checkLegacyEntities } = await import('../../database/legacy/legacy-entities.js');
  return checkLegacyEntities(entities);
}
