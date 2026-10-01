/**
 * `jsails console` — an interactive REPL for poking the database, calling
 * models, inspecting config, and running jobs interactively (Rails `rails
 * console` / Laravel `artisan tinker` equivalent).
 *
 * `--config` (default `jsails.database.js`) and `--runtime-config` (default
 * `jsails.runtime.js`) are optional. When the db config exists, its data source
 * is opened before the REPL opens and closed afterward; when absent, the DB is
 * skipped and the REPL still opens. The runtime config is optional and
 * builds a jobs runtime, which is closed when the REPL exits.
 *
 * The REPL context object exposes:
 *   db       — the open data source, or undefined
 *   models   — a map of model name -> model
 *   config   — the loaded module defaults ({ db: ..., runtime: ... })
 *   jobs     — the JobsRuntime, or undefined
 * and every bare name of the project's symbol table.
 *
 * All errors are value-free: a bad config path or failed init surfaces a
 * stable code + generic message, never file contents or credentials.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { start, type REPLServer } from 'node:repl';

import { loadDatabaseConfig, type OpenedDatabase } from '../config-loader.js';
import type { Awaitable } from '../../contracts/awaitable.js';
import type { CommandModule } from '../descriptor.js';
import type { CONSOLE_OPTIONS } from '../manifest.js';
import { writeFailure } from '../report.js';
import { loadConsoleSymbols, type ConsoleSymbols } from '../console-symbols.js';
import type { ResolvedRuntimeConfig } from '../../jobs/runtime-config.js';
import type { JobsRuntime } from '../../jobs/runtime.js';
import { DEFAULT_DATABASE_CONFIG_PATH, DEFAULT_RUNTIME_CONFIG_PATH } from '../../config-modules.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parsed `console` command options. */
export interface ConsoleOptions {
  /** Path to the database config (default `jsails.database.js`). */
  readonly configPath?: string;
  /** Path to the runtime config (default `jsails.runtime.js`). */
  readonly runtimePath?: string;
}

/** The REPL surface the command drives; testable via injection. */
export interface ConsoleRepl {
  /** A promise that resolves when the REPL exits. */
  readonly closed: Promise<void>;
  /** The REPL context object (populated before the prompt appears). */
  readonly context: Record<string, unknown>;
  /** Close the REPL programmatically (idempotent, best-effort). */
  close(): void;
}

/** Dependency seam for the console command. Tests inject fakes for I/O. */
export interface ConsoleDeps {
  /** The environment a failure report reads `JSAILS_DEBUG` from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Write a line to stdout. */
  stdout(text: string): void;
  /** Write a line to stderr. */
  stderr(text: string): void;
  /** Open the database of a config path; returns undefined when the file does not exist. */
  openDatabase(configPath: string): Promise<OpenedDatabase | undefined>;
  /** Load a resolved runtime config; returns undefined when the file does not exist. */
  loadRuntimeConfig(configPath: string): Promise<ResolvedRuntimeConfig | undefined>;
  /** Build a jobs runtime from a resolved config. */
  createRuntime(config: ResolvedRuntimeConfig): Awaitable<JobsRuntime>;
  /** Load the project's bare names. */
  loadSymbols(): Promise<ConsoleSymbols>;
  /** Start the REPL with the given context object. */
  startRepl(context: Record<string, unknown>): ConsoleRepl;
}

// ---------------------------------------------------------------------------
// Default dependencies (real I/O, real node:repl)
// ---------------------------------------------------------------------------

async function openConfiguredDatabase(
  configPath: string,
  env: ConsoleDeps['env'],
): Promise<OpenedDatabase | undefined> {
  if (!existsSync(resolve(configPath))) return undefined;
  const { commands } = await loadDatabaseConfig(configPath);
  return commands.open({
    configPath,
    env,
    stdout: (line) => process.stdout.write(`${line}\n`),
  });
}

async function defaultLoadRuntimeConfig(
  configPath: string,
): Promise<ResolvedRuntimeConfig | undefined> {
  if (!existsSync(resolve(configPath))) {
    return undefined;
  }
  const { loadResolvedRuntimeConfig } = await import('../../jobs/runtime-config.js');
  return loadResolvedRuntimeConfig(configPath);
}

function defaultStartRepl(context: Record<string, unknown>): ConsoleRepl {
  const server: REPLServer = start({ prompt: 'jsails> ', terminal: true, useColors: true });
  // Copy context entries into the REPL server context.
  for (const [key, value] of Object.entries(context)) {
    server.context[key] = value;
  }
  let closedResolve: () => void;
  const closed = new Promise<void>((resolveFn) => {
    closedResolve = resolveFn;
  });
  server.on('exit', () => closedResolve());
  return {
    closed,
    get context() {
      // A snapshot, so REPL-side mutations are visible without aliasing the live object.
      return { ...server.context };
    },
    close() {
      try {
        server.close();
      } catch {
        // The REPL may already be closed; swallow.
      }
    },
  };
}

const defaultConsoleDeps: Omit<ConsoleDeps, 'env' | 'openDatabase' | 'loadSymbols'> = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  loadRuntimeConfig: defaultLoadRuntimeConfig,
  async createRuntime(config) {
    const { JobsRuntimeImpl } = await import('../../jobs/runtime.js');
    return new JobsRuntimeImpl({
      registry: config.registry,
      adapter: config.adapter,
      queueName: config.queueName,
      prefix: config.prefix,
      concurrency: config.concurrency,
    });
  },
  startRepl: defaultStartRepl,
};

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

interface BootContext {
  db: OpenedDatabase | undefined;
  models: Readonly<Record<string, unknown>>;
  config: Record<string, unknown>;
  jobs: JobsRuntime | undefined;
  /** The runtime config's Valkey connections, closed after the runtime. */
  closeRuntimeConfig: () => Promise<void>;
}

async function bootContext(options: ConsoleOptions, deps: ConsoleDeps): Promise<BootContext> {
  const configRecords: Record<string, unknown> = {};

  // 1. Database.
  let db: OpenedDatabase | undefined;
  try {
    db = await deps.openDatabase(options.configPath ?? DEFAULT_DATABASE_CONFIG_PATH);
    if (db !== undefined) configRecords.db = { dialect: db.dialect };
  } catch (error) {
    await writeFailure(error, (line) => deps.stderr(line), {
      env: deps.env,
      label: 'failed to open the database',
    });
    // Continue: the REPL still opens without a database.
  }

  // 2. Runtime config + jobs runtime.
  let jobs: JobsRuntime | undefined;
  let closeRuntimeConfig = (): Promise<void> => Promise.resolve();
  try {
    const rtConfig = await deps.loadRuntimeConfig(
      options.runtimePath ?? DEFAULT_RUNTIME_CONFIG_PATH,
    );
    if (rtConfig !== undefined) {
      closeRuntimeConfig = async () => {
        await rtConfig.valkey?.close();
      };
      configRecords.runtime = {
        queueName: rtConfig.queueName,
        scheduleCount: rtConfig.schedules.length,
      };
      jobs = await deps.createRuntime(rtConfig);
    }
  } catch (error) {
    await writeFailure(error, (line) => deps.stderr(line), {
      env: deps.env,
      label: 'failed to load runtime config',
    });
    // Continue: the REPL still opens without a jobs runtime.
  }

  return { db, models: db?.models ?? {}, config: configRecords, jobs, closeRuntimeConfig };
}

/** The project's bare names as values; a failure is reported and the REPL still opens. */
async function loadSymbols(deps: ConsoleDeps): Promise<Readonly<Record<string, unknown>>> {
  try {
    const { values, unavailable } = await deps.loadSymbols();
    for (const provider of unavailable) {
      deps.stderr(`jsails: the names of "${provider}" are not available`);
    }
    return values;
  } catch (error) {
    await writeFailure(error, (line) => deps.stderr(line), {
      env: deps.env,
      label: 'failed to load the project symbols',
    });
    return {};
  }
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

function printBanner(ctx: BootContext, deps: ConsoleDeps): void {
  const lines: string[] = ['JSails interactive console'];
  if (ctx.db !== undefined) {
    const entityCount = Object.keys(ctx.models).length;
    lines.push(`  Database: connected (${entityCount} model(s))`);
  } else {
    lines.push('  Database: not available');
  }
  if (ctx.jobs !== undefined) {
    lines.push('  Jobs: ready');
  } else {
    lines.push('  Jobs: not available');
  }
  lines.push('');
  lines.push('Type .exit to quit, .help for REPL commands.');
  for (const line of lines) {
    deps.stdout(line);
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Run the `jsails console` command.
 *
 * @param options  The config paths (each defaults to its conventional module).
 * @param deps     Injected dependencies. The `startRepl` seam is the injection
 *                 point for tests — supply a fake REPL to inspect the context
 *                 without a real TTY.
 */
export async function runConsole(options: ConsoleOptions, deps: ConsoleDeps): Promise<number> {
  const parsed = {
    configPath: options.configPath ?? DEFAULT_DATABASE_CONFIG_PATH,
    runtimePath: options.runtimePath ?? DEFAULT_RUNTIME_CONFIG_PATH,
  };

  // Reject .ts config paths (compile first).
  for (const [label, path] of [
    ['--config', parsed.configPath],
    ['--runtime-config', parsed.runtimePath],
  ] as const) {
    if (/\.(?:ts|mts|cts)$/.test(path)) {
      deps.stderr(
        `jsails: ${label} "${path}" is a TypeScript module; compile it to JavaScript first ` +
          `(e.g. tsc) and point ${label} at the compiled output`,
      );
      return 1;
    }
  }

  const ctx = await bootContext(
    { configPath: parsed.configPath, runtimePath: parsed.runtimePath },
    deps,
  );

  const replContext: Record<string, unknown> = {
    ...(await loadSymbols(deps)),
    db: ctx.db?.dataSource,
    models: ctx.models,
    config: ctx.config,
    jobs: ctx.jobs,
  };

  printBanner(ctx, deps);

  const repl = deps.startRepl(replContext);

  // Wait for the REPL to exit, then tear down.
  await repl.closed;

  // Teardown: close the database and the jobs runtime.
  // Both are best-effort: a teardown error is swallowed so exit is clean.
  if (ctx.db !== undefined) {
    try {
      await ctx.db.close();
    } catch {
      // Swallow: the process is exiting.
    }
  }
  if (ctx.jobs !== undefined) {
    try {
      await ctx.jobs.close();
    } catch {
      // Swallow.
    }
  }
  try {
    await ctx.closeRuntimeConfig();
  } catch {
    // Swallow: the process is exiting.
  }

  return 0;
}

/** `jsails console`. */
export const consoleCommand: CommandModule<typeof CONSOLE_OPTIONS, 'environment'> = {
  run(context) {
    return runConsole(
      {
        ...(context.values.config === undefined ? {} : { configPath: context.values.config }),
        ...(context.values['runtime-config'] === undefined
          ? {}
          : { runtimePath: context.values['runtime-config'] }),
      },
      {
        ...defaultConsoleDeps,
        env: context.env,
        loadSymbols: () => loadConsoleSymbols(context.cwd),
        openDatabase: (configPath) => openConfiguredDatabase(configPath, context.env),
      },
    );
  },
};
