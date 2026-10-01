/**
 * Declarative schema commands: `db:push` (diff + apply) and `db:diff`
 * (read-only), and the encryption backfill `db:encrypt`.
 *
 * The database config module default-exports a `defineSchemaConfig()` config
 * (`@jsails/database`), which carries the data layer's own command modules;
 * this file calls them with the parsed flags: owned introspection and DDL, the
 * schema ledger, a verified session lock, phased pushes and per-operation
 * approval (`--approve <digest>`, `--approve-all` in development and test,
 * `--wait-lock <seconds>`, `--release`, `--strict`, `--json`).
 *
 * `db:push` and `db:diff` then run a legacy phase over the package entities
 * that are not on the data layer yet (`legacy-entities.ts`, `db-schema.ts`),
 * when there are any. `--allow-destructive` and `--sql` govern that phase
 * alone and are refused without it, as is a `dataMigrations` export of the
 * config, so nothing a user states silently does nothing. Under `--release`
 * the phase only adds, so `--allow-destructive` is refused beside it. Its
 * output goes to stderr under `--json`.
 *
 * Each command loads and validates the config module before it loads a schema
 * layer, so a missing or broken config is reported at the cost of the config
 * loader alone.
 */

import { DEFAULT_DATABASE_CONFIG_PATH } from '../../config-modules.js';
import type { LegacyHost } from '../../database/legacy/legacy-host.js';
import { importFile } from '../../support/project-paths.server.js';
import {
  loadDatabaseConfig,
  type DatabaseConfigModule,
  type SchemaCommandIo,
} from '../config-loader.js';
import type { CommandInvocation, CommandModule } from '../descriptor.js';
import type { DB_DIFF_OPTIONS, DB_ENCRYPT_OPTIONS, DB_PUSH_OPTIONS } from '../manifest.js';
import { prepareConfigModule } from '../stages.js';
import { usageError } from '../usage-error.js';
import type { LegacyPhaseOutput } from './db-schema.js';
import { commandLegacyEntities, legacyDataMigrations } from './legacy-entities.js';

/** The exit code of a push after which the declared code cannot serve, as the data layer's own. */
const DEFERRED_EXIT_CODE = 3;

/** `db:push`'s flags. */
export interface DbPushCommandOptions {
  /** `--approve <digest>`, repeatable. */
  readonly approve: readonly string[];
  /** `--approve-all`. */
  readonly approveAll: boolean;
  /** `--wait-lock <seconds>`, as typed. */
  readonly waitLock?: string;
  /** `--release`: hold contract work back; the legacy phase only adds. */
  readonly release: boolean;
  /** `--strict`: exit 3 when anything was deferred. */
  readonly strict: boolean;
  /** `--json`. */
  readonly json: boolean;
  /** `--allow-destructive`: the legacy phase only. */
  readonly allowDestructive: boolean;
  /** `--app-config`: where the plugins that own legacy entities are read. */
  readonly appConfigPath?: string;
}

/** `db:diff`'s flags. */
export interface DbDiffCommandOptions {
  /** `--json`. */
  readonly json: boolean;
  /** `--sql`: the legacy phase only. */
  readonly sql: boolean;
  /** `--app-config`: where the plugins that own legacy entities are read. */
  readonly appConfigPath?: string;
}

function helpHint(command: string): string {
  return `Run "jsails ${command} --help" for usage.`;
}

/** The refusal of `input`, which only the legacy phase reads, when there is none. */
function refuseLegacyInput(command: string, input: string): number {
  return usageError(
    (line) => console.error(line),
    helpHint(command),
    `${command}: ${input} needs legacy entities, and the app declares none`,
  );
}

/** The environment the commands hand to a schema config's command modules. */
type CommandEnv = Readonly<Record<string, string | undefined>>;

function io(configPath: string, env: CommandEnv): SchemaCommandIo {
  return {
    configPath,
    env,
    stdout: (line) => console.log(line),
  };
}

/** Run `phase` on the config's schema connection. */
async function withLegacyHost<R>(
  config: DatabaseConfigModule,
  commandIo: SchemaCommandIo,
  phase: (host: LegacyHost) => Promise<R>,
): Promise<R> {
  const { host, close } = await config.commands.openSchema(commandIo);
  try {
    return await phase(host);
  } finally {
    await close();
  }
}

/** The legacy phase's output: stderr when stdout carries JSON. */
function phaseOutput(json: boolean): LegacyPhaseOutput {
  return {
    stdout: (line) => (json ? console.error(line) : console.log(line)),
    stderr: (line) => console.error(line),
  };
}

/** `jsails db:push`: reconcile the live database with the declared schema. */
export async function runDbPush(
  configPath: string,
  options: DbPushCommandOptions,
  env: CommandEnv,
): Promise<number> {
  const config = await loadDatabaseConfig(configPath);
  if (options.release && options.allowDestructive) {
    return usageError(
      (line) => console.error(line),
      helpHint('db:push'),
      'db:push: --allow-destructive removes what the previous release may still use, so it cannot go with --release',
    );
  }
  const entities = await commandLegacyEntities(config, options.appConfigPath);
  if (entities.length === 0 && options.allowDestructive) {
    return refuseLegacyInput('db:push', '--allow-destructive');
  }
  if (entities.length === 0 && legacyDataMigrations(await importFile(configPath)) !== undefined) {
    return refuseLegacyInput(
      'db:push',
      'the dataMigrations export (not the dataMigrations option of defineSchemaConfig)',
    );
  }
  const commandIo = io(configPath, env);
  const code = await config.commands['db:push'](
    {
      approve: options.approve,
      approveAll: options.approveAll,
      release: options.release,
      strict: options.strict,
      json: options.json,
      ...(options.waitLock === undefined ? {} : { waitLock: options.waitLock }),
    },
    commandIo,
  );
  if (entities.length === 0) return code;
  const { pushLegacySchema } = await import('./db-schema.js');
  const complete = await withLegacyHost(config, commandIo, (host) =>
    pushLegacySchema(
      host,
      entities,
      { allowDestructive: options.allowDestructive, release: options.release, configPath },
      phaseOutput(options.json),
    ),
  );
  return code === 0 && !complete ? DEFERRED_EXIT_CODE : code;
}

/** `jsails db:diff`: print the plan a push would apply, changing nothing. */
export async function runDbDiff(
  configPath: string,
  options: DbDiffCommandOptions,
  env: CommandEnv,
): Promise<number> {
  const config = await loadDatabaseConfig(configPath);
  const entities = await commandLegacyEntities(config, options.appConfigPath);
  if (entities.length === 0 && options.sql) return refuseLegacyInput('db:diff', '--sql');
  const commandIo = io(configPath, env);
  const code = await config.commands['db:diff']({ json: options.json }, commandIo);
  if (entities.length === 0) return code;
  const { diffLegacySchema } = await import('./db-schema.js');
  await withLegacyHost(config, commandIo, (host) =>
    diffLegacySchema(host, entities, { sql: options.sql }, phaseOutput(options.json)),
  );
  return code;
}

/** `db:encrypt`'s flags. */
export interface DbEncryptCommandOptions {
  /** `--model <name>`, repeatable. */
  readonly models: readonly string[];
  /** `--batch-size <rows>`, as typed. */
  readonly batchSize?: string;
  /** `--json`. */
  readonly json: boolean;
}

/**
 * `jsails db:encrypt`: seal every encrypted column value under the primary
 * key and record each column complete.
 */
export async function runDbEncrypt(
  configPath: string,
  options: DbEncryptCommandOptions,
  env: CommandEnv,
): Promise<number> {
  const config = await loadDatabaseConfig(configPath);
  return config.commands['db:encrypt'](
    {
      models: options.models,
      json: options.json,
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    },
    io(configPath, env),
  );
}

/** The database config path of an invocation, its globals installed. */
function databaseConfigPath(context: CommandInvocation): Promise<string> {
  const value = context.values['config'];
  return prepareConfigModule(
    context.cwd,
    typeof value === 'string' ? value : DEFAULT_DATABASE_CONFIG_PATH,
  );
}

/** `jsails db:push`. */
export const dbPushCommand: CommandModule<typeof DB_PUSH_OPTIONS, 'environment'> = {
  async run(context) {
    const { values } = context;
    return runDbPush(
      await databaseConfigPath(context),
      {
        allowDestructive: values['allow-destructive'] === true,
        ...(values['app-config'] === undefined ? {} : { appConfigPath: values['app-config'] }),
        approve: values.approve ?? [],
        approveAll: values['approve-all'] === true,
        ...(values['wait-lock'] === undefined ? {} : { waitLock: values['wait-lock'] }),
        release: values.release === true,
        strict: values.strict === true,
        json: values.json === true,
      },
      context.env,
    );
  },
};

/** `jsails db:diff`. */
export const dbDiffCommand: CommandModule<typeof DB_DIFF_OPTIONS, 'environment'> = {
  async run(context) {
    const { values } = context;
    return runDbDiff(
      await databaseConfigPath(context),
      {
        sql: values.sql === true,
        ...(values['app-config'] === undefined ? {} : { appConfigPath: values['app-config'] }),
        json: values.json === true,
      },
      context.env,
    );
  },
};

/** `jsails db:encrypt`. */
export const dbEncryptCommand: CommandModule<typeof DB_ENCRYPT_OPTIONS, 'environment'> = {
  async run(context) {
    const { values } = context;
    return runDbEncrypt(
      await databaseConfigPath(context),
      {
        models: values.model ?? [],
        json: values.json === true,
        ...(values['batch-size'] === undefined ? {} : { batchSize: values['batch-size'] }),
      },
      context.env,
    );
  },
};
