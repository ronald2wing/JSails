/**
 * The `seed` command: run database seeders. Its config module defaults to
 * `jsails.seed.js` and default-exports `{ database, seeders }`: the
 * `defineSchemaConfig()` config of the database (what `jsails.database.js`
 * default-exports) and the seeders, as `defineSeeder` of
 * `@jsails/database/testing` declares them. The data layer opens the database,
 * runs the seeders in order, each in a transaction of its own, and closes it.
 * TypeScript configs must be compiled to JavaScript first, so a `.ts` path is
 * rejected rather than executed.
 */

import { DEFAULT_SEED_CONFIG_PATH } from '../../config-modules.js';
import { loadConfigModule, schemaCommandTable, type SchemaCommandTable } from '../config-loader.js';
import type { CommandModule } from '../descriptor.js';
import type { SEED_OPTIONS } from '../manifest.js';
import { prepareConfigModule } from '../stages.js';
import { relativePathSlot } from '../../support/project-paths.server.js';
import { defineErrors, type ErrorRegistry } from '../../errors/registry.js';
import { isRecord } from '../../json/shape.js';

/** What a seed config module default-exports, as the command uses it. */
interface SeedConfig {
  readonly commands: SchemaCommandTable;
  /** Checked by the data layer, which runs them. */
  readonly seeders: readonly unknown[];
}

/** Options for {@link runSeedCommand}. */
interface SeedCommandOptions {
  /** The seeders to run; absent runs all seeders in order. */
  readonly names?: readonly string[];
}

/** Dependency seam for the `seed` command; tests inject a config loader. */
export interface SeedCommandDeps {
  /** Load and validate the seed config module. */
  loadConfig(configPath: string): Promise<SeedConfig>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Write one output line. */
  stdout(text: string): void;
}

const SEED_CONFIG_ERRORS = {
  invalid_seed_config: {
    kind: 'internal',
    message: 'seed config {path} is invalid: {problem}',
    context: {
      path: 'relative-path',
      problem: ['not_an_object', 'invalid_seeders', 'missing_database'],
    },
    suggestion:
      'default-export { database, seeders } with the defineSchemaConfig() config and an array of seeders',
  },
} as const;

/**
 * `jsails seed`'s codes, `seed_config.*`: a seed config module whose default
 * export is not `{ database, seeders }`.
 */
export const SeedConfigErrors: ErrorRegistry<'seed_config', typeof SEED_CONFIG_ERRORS> =
  defineErrors('seed_config', SEED_CONFIG_ERRORS);

/**
 * Validate a seed config default export. Exported for direct unit testing.
 */
export function validateSeedConfig(raw: unknown, configPath: string): SeedConfig {
  const path = relativePathSlot(configPath);
  if (!isRecord(raw)) {
    throw new SeedConfigErrors.Error('invalid_seed_config', { path, problem: 'not_an_object' });
  }
  const commands = schemaCommandTable(raw.database);
  if (commands === undefined) {
    throw new SeedConfigErrors.Error('invalid_seed_config', { path, problem: 'missing_database' });
  }
  if (!Array.isArray(raw.seeders)) {
    throw new SeedConfigErrors.Error('invalid_seed_config', { path, problem: 'invalid_seeders' });
  }
  return { commands, seeders: raw.seeders as readonly unknown[] };
}

/** Import the seed config module and return its validated default export. */
async function loadSeedConfig(configPath: string): Promise<SeedConfig> {
  return validateSeedConfig(await loadConfigModule(configPath), configPath);
}

/**
 * Run the seeders named by `options.names` (or all, in order) against the
 * config's database. Returns the process exit code.
 */
export async function runSeedCommand(
  configPath: string,
  options: SeedCommandOptions,
  deps: SeedCommandDeps,
): Promise<number> {
  const { commands, seeders } = await deps.loadConfig(configPath);
  const ran = await commands.seed(seeders, options, {
    configPath,
    env: deps.env,
    stdout: (line) => deps.stdout(line),
  });
  if (ran.length === 0) deps.stdout('No seeders to run.');
  for (const name of ran) deps.stdout(`Seeded ${name}`);
  return 0;
}

/** `jsails seed [--only <name>...]`. */
export const seedCommand: CommandModule<typeof SEED_OPTIONS, 'environment'> = {
  async run(context) {
    return runSeedCommand(
      await prepareConfigModule(context.cwd, context.values.config ?? DEFAULT_SEED_CONFIG_PATH),
      context.values.only === undefined ? {} : { names: context.values.only },
      {
        loadConfig: loadSeedConfig,
        env: context.env,
        stdout: (text) => process.stdout.write(`${text}\n`),
      },
    );
  },
};
