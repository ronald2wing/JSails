/**
 * The `database()` plugin: the application's data source, a substrate
 * resource under `databaseToken` whose lifetime the kernel owns.
 *
 * ```ts
 * database({ file: 'data/app.sqlite' })
 * ```
 *
 * Its options are the connection options of `resolveDatabaseConfig` (a URL
 * without a password, a SQLite file, or server fields; TLS, pool and
 * timeouts), `models`, a function returning the models and link tables it
 * binds beside the application's own (those of `models/`, which the build
 * lists), and `legacyEntities`, the entities of packages that are not on the
 * data layer yet. Its environment is four secret variables, all
 * optional: `DATABASE_URL` (wins over the options), `DATABASE_PASSWORD`,
 * `DATABASE_MIGRATION_URL`, and `JSAILS_ENCRYPTION_KEYS`, the keyring of
 * encrypted columns.
 *
 * The substrate declaration resolves the configuration from the validated
 * variables and the application root, so a malformed connection fails before
 * any plugin's setup runs. The kernel registers the resource's handle before
 * the first setup, so whatever runs before setup and every plugin that
 * requires `databaseToken` reaches it, and opens it on the first
 * `handle.get()`: opening constructs the data source, which
 * binds the models and connects nothing (its engine opens on the first
 * statement). Models are therefore bound while the resource is open, from its
 * first `get()` until the kernel closes it after the last cleanup, which
 * closes the data source and unbinds them; a binding never outlives the
 * resource that owns it. A malformed keyring fails in the substrate
 * declaration too. The models of the plugins a plugin source supplied are
 * bound beside the application's (`plugin-data.ts`).
 *
 * Setup provides the data access of plugins, attaches the legacy entities to
 * the engine for as long as the plugin
 * is set up, which builds their metadata and connects nothing, provides them
 * under their token, and registers one lifecycle unit
 * for every role, `database.encryption`: its start runs the encryption boot
 * check (`verifyEncryption`), which connects only when a model has an
 * encrypted column. Outside development
 * and test a problem fails the start, and so the boot; in development and
 * test each problem, and each warning, is a process warning. Its readiness
 * probe fails while a problem stands. This module loads no database driver
 * and no TypeORM: listing the plugin in a config costs its option schema
 * only.
 */

import {
  boundObject,
  createServiceToken,
  definePlugin,
  envVar,
  fn,
  legacyEntitiesToken,
  loadAppModels,
  PLUGIN_ROLES,
  pluginDataToken,
  type PluginFactory,
  type ServiceTokenFamily,
  type SubstrateHandle,
} from 'jsails/kernel';
import { z } from 'zod';

import { ENCRYPTION_KEYS_ENV, keyringFromEnv } from '../encryption/keyring.js';
import { verifyEncryption } from '../encryption/verify-encryption.js';
import { DATABASE_ENV, resolveDatabaseConfig, type DatabaseOptions } from '../engine/config.js';
import { legacyHost, type LegacyEntities } from '../legacy/legacy-host.js';
import type { ModelTarget } from '../model/model-spec.js';
import { internalsOf, type JsailsDataSource } from '../record/data-source.js';
import { createPluginDataService, openWithPlugins } from './plugin-data.js';

/**
 * The application's data source, as the kernel's substrate handle:
 * `await services.get(databaseToken).get()` opens it on first use.
 */
export const databaseToken: ServiceTokenFamily<SubstrateHandle<JsailsDataSource>> =
  createServiceToken<SubstrateHandle<JsailsDataSource>>('database');

const timeout = z.number().int().min(0);

const sslMode = z.enum(['require', 'verify']);

/** The options of {@link database}: the connection options and what it binds. */
export interface DatabasePluginOptions extends DatabaseOptions {
  /** Models and link tables to bind beside the application's own. */
  readonly models?: () => readonly ModelTarget[];
  /** The entities of packages that are not on the data layer yet (`legacyEntities()`). */
  readonly legacyEntities?: LegacyEntities;
}

const options: z.ZodType<DatabasePluginOptions> = z
  .object({
    url: z.string().min(1).optional(),
    dialect: z.enum(['postgres', 'mariadb', 'sqlite']).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    user: z.string().min(1).optional(),
    database: z.string().min(1).optional(),
    file: z.string().min(1).optional(),
    ssl: z
      .union([
        z.literal(false),
        sslMode,
        z.object({ mode: sslMode, ca: z.string().min(1).optional() }).strict(),
      ])
      .optional(),
    pool: z
      .object({ max: z.number().int().min(1).max(1000).optional() })
      .strict()
      .optional(),
    acquireTimeoutMs: timeout.optional(),
    statementTimeoutMs: timeout.optional(),
    connectTimeoutMs: z.number().int().min(1).optional(),
    busyTimeoutMs: timeout.optional(),
    models: fn<() => readonly ModelTarget[]>().optional(),
    legacyEntities: boundObject({
      entities: z.array(fn()),
      getDataSource: fn<LegacyEntities['getDataSource']>(),
      attach: fn<LegacyEntities['attach']>(),
    }).optional(),
  })
  .strict();

/** The `database()` plugin. */
export const database: PluginFactory<DatabasePluginOptions> = definePlugin({
  name: 'database',
  options,
  env: {
    [DATABASE_ENV.url]: envVar.secret().optional(),
    [DATABASE_ENV.password]: envVar.secret().optional(),
    [DATABASE_ENV.migrationUrl]: envVar.secret().optional(),
    [ENCRYPTION_KEYS_ENV]: envVar.secret().optional(),
  },
  provides: ({ legacyEntities }) => [
    pluginDataToken,
    ...(legacyEntities === undefined ? [] : [legacyEntitiesToken]),
  ],
  substrate({ options: parsed, env, rootDir, project, pluginModels }) {
    const { models, legacyEntities: _legacy, ...connection } = parsed;
    const config = resolveDatabaseConfig(connection, { env, root: rootDir });
    const keyring = keyringFromEnv(env);
    return [
      {
        token: databaseToken,
        create: async () => {
          const own = await loadAppModels({ rootDir, project });
          return openWithPlugins(
            {
              config,
              models: [...new Set([...own, ...(models?.() ?? [])])],
              ...(keyring === undefined ? {} : { keyring }),
            },
            pluginModels,
          );
        },
        close: (dataSource: JsailsDataSource) => dataSource.close(),
      },
    ];
  },
  async setup({ options: parsed, services, lifecycle, mode, env, rootDir }) {
    const handle = services.get(databaseToken);
    services.provide(pluginDataToken, createPluginDataService(handle));
    const { models: _models, legacyEntities, ...connection } = parsed;
    let detach: (() => Promise<void>) | undefined;
    if (legacyEntities !== undefined) {
      const config = resolveDatabaseConfig(connection, { env, root: rootDir });
      detach = await legacyEntities.attach(
        legacyHost(config, async () => internalsOf(await handle.get()).engine()),
      );
      services.provide(legacyEntitiesToken, legacyEntities);
    }
    let ready = true;
    lifecycle.register(PLUGIN_ROLES, {
      name: 'database.encryption',
      async start() {
        const outcome = await verifyEncryption(await handle.get(), { environment: mode });
        for (const problem of outcome.problems) {
          process.emitWarning(problem.message, { code: 'JSAILS_ENCRYPTION' });
        }
        for (const warning of outcome.warnings) {
          process.emitWarning(
            `${warning.table}.${warning.column} still accepts plaintext after its backfill completed; remove acceptPlaintext`,
            { code: 'JSAILS_ENCRYPTION' },
          );
        }
        ready = outcome.problems.length === 0;
      },
      drain() {},
      abort() {},
      ready: () => ready,
    });
    return detach;
  },
});
