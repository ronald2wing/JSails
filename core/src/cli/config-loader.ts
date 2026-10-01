/**
 * Config-module loading for the CLI commands that read a plain default export
 * (the database, seeders, the console), and the commands' entry to the app
 * config loader, which validates and resolves the config object.
 *
 * `loadDatabaseConfig` recognizes a data-layer schema config by its brand and
 * hands back the command table it carries.
 *
 * Every loader shares the "compile TypeScript first" rejection and value-free
 * failure discipline. Importing this module loads none of what a loader needs
 * once called (the app config schema and Zod), so a
 * command imports it for its help and usage paths at no cost.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ResolvedAppConfig } from '../app/config/index.js';
import type { LoadedApp } from '../kernel/load-app.js';
import type { LegacyEntities } from '../database/legacy/legacy-entities.js';
import type { LegacyDialect, LegacyHost } from '../database/legacy/legacy-host.js';
import { isTypeScriptConfig } from '../config-modules.js';
import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { importFile, relativePathSlot } from '../support/project-paths.server.js';

const CONFIG_MODULE_ERRORS = {
  typescript_config: {
    kind: 'internal',
    message: 'config {path} is a TypeScript module',
    context: { path: 'relative-path' },
    suggestion:
      'compile it to JavaScript first (e.g. tsc) and point --config at the compiled output',
  },
  not_found: {
    kind: 'not_found',
    message: 'config {path} was not found',
    context: { path: 'relative-path' },
    suggestion: 'run the command from the project root, or pass --config <path>',
  },
  load_failed: {
    kind: 'internal',
    message: 'failed to load config {path}',
    context: { path: 'relative-path' },
  },
  invalid_database_config: {
    kind: 'internal',
    message: 'config {path} must default-export a defineSchemaConfig() config',
    context: { path: 'relative-path' },
    suggestion:
      'declare the database with defineSchemaConfig from @jsails/database/schema; package entities that are not on the data layer yet go in its legacyEntities',
  },
} as const;

/**
 * Config-module loading's codes, `config_module.*`. The context names the
 * module by its path relative to the working directory; an import failure
 * keeps the thrown value as its `cause`, never in the message (a syntax error
 * wrapped in the `module_syntax.*` error that says where it is), and the CLI
 * prints that chain value-free.
 */
export const ConfigModuleErrors: ErrorRegistry<'config_module', typeof CONFIG_MODULE_ERRORS> =
  defineErrors('config_module', CONFIG_MODULE_ERRORS);

/** Options for {@link loadConfigModule} and {@link loadDatabaseConfig}. */
export interface ConfigModuleLoadOptions {
  /**
   * Evaluate a fresh instance of the module instead of the ESM-cached one, so a
   * module that reads the environment at top level sees the current values.
   * Only the config module itself is re-evaluated; its imports stay cached.
   */
  readonly fresh?: boolean;
}

let freshImportCounter = 0;

/**
 * Load a compiled config module and return its default export. A TypeScript
 * path is rejected rather than executed; every failure is value-free.
 */
export async function loadConfigModule(
  configPath: string,
  options: ConfigModuleLoadOptions = {},
): Promise<unknown> {
  const absolute = resolve(configPath);
  if (isTypeScriptConfig(absolute)) {
    throw new ConfigModuleErrors.Error('typescript_config', { path: relativePathSlot(configPath) });
  }
  if (!existsSync(absolute)) {
    throw new ConfigModuleErrors.Error('not_found', { path: relativePathSlot(configPath) });
  }
  let module: unknown;
  try {
    if (options.fresh === true) {
      // ESM caches by URL, so a distinct version is the only way to get a
      // second evaluation of the same file in this process.
      freshImportCounter += 1;
      module = await importFile(absolute, { version: `fresh-${freshImportCounter}` });
    } else {
      module = await importFile(absolute);
    }
  } catch (error) {
    const { explainModuleImportFailure } = await import('../support/syntax-location.server.js');
    throw new ConfigModuleErrors.Error(
      'load_failed',
      { path: relativePathSlot(configPath) },
      { cause: await explainModuleImportFailure(absolute, error) },
    );
  }
  return (module as { default?: unknown }).default;
}

// A database config module that default-exports `defineSchemaConfig(...)`
// (from `@jsails/database/schema`) carries its own `db:push`/`db:diff`/
// `db:encrypt` command modules under the global symbol `jsails.database.schema-config`,
// so the built-in commands reach the data layer without core importing it.
// The command contribution contract replaces this with commands the
// `database()` plugin declares.

/** The brand a schema config carries; its value is the command table. */
const SCHEMA_CONFIG_BRAND: unique symbol = Symbol.for('jsails.database.schema-config') as never;

/** Where a schema command reads its environment and writes its output. */
export interface SchemaCommandIo {
  /** The config module the command was loaded from. */
  readonly configPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  stdout(line: string): void;
}

/** `db:push`'s flags on the schema-config path. */
export interface SchemaPushFlags {
  readonly approve: readonly string[];
  readonly approveAll: boolean;
  readonly waitLock?: string;
  /** Hold contract work back (`--release`). */
  readonly release: boolean;
  /** Exit 3 when anything was deferred (`--strict`). */
  readonly strict: boolean;
  readonly json: boolean;
}

/** `db:diff`'s flags on the schema-config path. */
export interface SchemaDiffFlags {
  readonly json: boolean;
}

/** `db:encrypt`'s flags on the schema-config path. */
export interface SchemaEncryptFlags {
  readonly models: readonly string[];
  readonly batchSize?: string;
  readonly json: boolean;
}

/** The application's data source, opened for a command that works on rows. */
export interface OpenedDatabase {
  readonly dialect: LegacyDialect;
  readonly dataSource: object;
  readonly models: Readonly<Record<string, object>>;
  close(): Promise<void>;
}

/** The declared tables, for `jsails describe`. */
export interface DescribedSchema {
  readonly dialect: LegacyDialect;
  readonly tables: readonly {
    readonly name: string;
    readonly columns: readonly {
      readonly name: string;
      readonly type: string;
      readonly nullable: boolean;
      readonly primaryKey?: boolean;
    }[];
    readonly indexes: readonly {
      readonly name: string;
      readonly columns: readonly string[];
      readonly unique: boolean;
    }[];
    readonly foreignKeys: readonly {
      readonly name: string;
      readonly columns: readonly string[];
      readonly referencedTable: string;
      readonly referencedColumns: readonly string[];
      readonly onDelete?: string;
    }[];
  }[];
}

/** The commands a schema config carries, and what other built-in commands need of it. */
export interface SchemaCommandTable {
  readonly 'db:push': (flags: SchemaPushFlags, io: SchemaCommandIo) => Promise<number>;
  readonly 'db:diff': (flags: SchemaDiffFlags, io: SchemaCommandIo) => Promise<number>;
  readonly 'db:encrypt': (flags: SchemaEncryptFlags, io: SchemaCommandIo) => Promise<number>;
  readonly open: (io: SchemaCommandIo) => Promise<OpenedDatabase>;
  readonly seed: (
    seeders: readonly unknown[],
    options: { readonly names?: readonly string[] },
    io: SchemaCommandIo,
  ) => Promise<readonly string[]>;
  readonly openSchema: (
    io: SchemaCommandIo,
  ) => Promise<{ readonly host: LegacyHost; close(): Promise<void> }>;
  readonly describe: (io: SchemaCommandIo) => Promise<DescribedSchema>;
  readonly testTarget: (
    io: SchemaCommandIo,
  ) => Promise<{ readonly dialect: LegacyDialect; readonly database: string }>;
  readonly prepareTest: (
    options: { readonly allowNonTestDatabase: boolean },
    io: SchemaCommandIo,
  ) => Promise<void>;
}

const COMMAND_TABLE_KEYS: readonly (keyof SchemaCommandTable)[] = [
  'db:push',
  'db:diff',
  'db:encrypt',
  'open',
  'seed',
  'openSchema',
  'describe',
  'testTarget',
  'prepareTest',
];

/** The command table of a schema config, or `undefined` for any other value. */
export function schemaCommandTable(value: unknown): SchemaCommandTable | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const table: unknown = (value as Record<symbol, unknown>)[SCHEMA_CONFIG_BRAND];
  if (typeof table !== 'object' || table === null) return undefined;
  const commands = table as Record<string, unknown>;
  return COMMAND_TABLE_KEYS.every((key) => typeof commands[key] === 'function')
    ? (table as SchemaCommandTable)
    : undefined;
}

/** What a database config module default-exports, as the commands use it. */
export interface DatabaseConfigModule {
  readonly commands: SchemaCommandTable;
  /** The entities of packages that are not on the data layer yet. */
  readonly legacyEntities: readonly Function[];
  /** The names of the plugins whose schema the config plans (`plugins`). */
  readonly plugins: ReadonlySet<string>;
}

/** The database config a value is, or `undefined`. */
export function databaseConfigOf(exported: unknown): DatabaseConfigModule | undefined {
  const commands = schemaCommandTable(exported);
  if (commands === undefined) return undefined;
  const { legacyEntities, plugins } = exported as {
    readonly legacyEntities?: Partial<LegacyEntities>;
    readonly plugins?: readonly ({ readonly name?: unknown } | null | undefined)[];
  };
  // What is no plugin there is refused when the config's own commands read it.
  const names = (plugins ?? [])
    .map((plugin) => plugin?.name)
    .filter((name) => typeof name === 'string');
  return { commands, legacyEntities: legacyEntities?.entities ?? [], plugins: new Set(names) };
}

/** Load a database config module: the `defineSchemaConfig()` config it default-exports. */
export async function loadDatabaseConfig(
  configPath: string,
  options: ConfigModuleLoadOptions = {},
): Promise<DatabaseConfigModule> {
  const config = databaseConfigOf(await loadConfigModule(configPath, options));
  if (config === undefined) {
    throw new ConfigModuleErrors.Error('invalid_database_config', {
      path: relativePathSlot(configPath),
    });
  }
  return config;
}

/**
 * Load the app at `configPath` with the kernel loader, from the environment
 * the bin resolved for this command.
 */
export async function loadCliApp(configPath: string): Promise<LoadedApp> {
  const { loadApp } = await import('../kernel/load-app.js');
  return loadApp({ configPath });
}

/** The resolved config of the app at `configPath`, for a command that reads nothing else. */
export async function loadAppConfig(configPath: string): Promise<ResolvedAppConfig> {
  return (await loadCliApp(configPath)).config;
}
