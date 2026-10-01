/**
 * `jsails test` — transactional database testing (Laravel/Rails ergonomics).
 *
 * One command boots the services (`jamal up`), isolates a `*_test` database via
 * the `DATABASE_NAME` environment convention, reconciles the schema, and runs
 * `node --test` under `NODE_ENV=test`. Test files opt into per-test rollback
 * isolation with `withTestTransaction` (see `jsails/testing`) — the
 * `DatabaseTransactions` pattern — so each test's rows are discarded afterward.
 *
 * The reconcile is destructive by design (a test schema follows the models
 * exactly), so the command refuses to run it against any database whose name
 * does not look like a test database. When the configured database is not one
 * already, the config module is re-evaluated with `DATABASE_NAME` set to
 * `<database>_test` and the database it then selects must carry exactly that
 * name. Before anything is written, the data layer asks the server which
 * database the connection is actually using, and that name must pass the same
 * test-name rule and carry the marker of a test database. Only
 * `--allow-non-test-database` overrides the guard.
 */

import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { basename } from 'node:path';

import { loadDatabaseConfig, type DatabaseConfigModule } from '../config-loader.js';
import { DEFAULT_DATABASE_CONFIG_PATH } from '../../config-modules.js';
import type { CommandModule } from '../descriptor.js';
import type { TEST_OPTIONS } from '../manifest.js';
import { writeFailure } from '../report.js';
import { onProcessSignals } from '../shutdown.js';
import { installGlobals } from '../stages.js';
import type { JamalRun } from '../jamal-forward.js';

/** Parsed `jsails test` values. */
interface TestValues {
  readonly config?: string;
  /** App config used to discover plugin-owned schema, as `db:push` does. */
  readonly appConfig?: string;
  readonly noServices: boolean;
  readonly watch: boolean;
  readonly testFile?: string;
  /** Reconcile even when the database name does not look like a test database. */
  readonly allowNonTestDatabase?: boolean;
}

/** Options the command passes to the config loader seam. */
export interface TestConfigLoadOptions {
  /** Re-evaluate the config module so it reads the current environment. */
  readonly fresh: boolean;
}

/** Options the command passes to the reconcile seam. */
export interface TestReconcileOptions {
  readonly appConfigPath?: string;
  readonly configPath: string;
  /** Skip the test-database guard (`--allow-non-test-database`). */
  readonly allowNonTestDatabase: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** Dependency seam so boot/run are testable without Docker/Node. */
export interface TestCommandDeps {
  readonly cwd: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly env: Record<string, string | undefined>;
  /** Boot the services with `jamal up --detach`; resolves what became of the run. */
  readonly runServices: (cwd: string) => Promise<JamalRun>;
  /** Load the database config; injectable for tests. */
  readonly loadConfig: (
    configPath: string,
    options: TestConfigLoadOptions,
  ) => Promise<DatabaseConfigModule>;
  /** Bring the test database's schema up to date; injectable for tests. */
  readonly reconcile: (
    config: DatabaseConfigModule,
    options: TestReconcileOptions,
  ) => Promise<void>;
  readonly runTests: (
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ) => Promise<number>;
}

/**
 * Map a child's exit to a process exit code. A signal death is never success:
 * it maps to the shell convention `128 + signal number` (or 1 when unknown).
 */
export function childExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal !== null) {
    const number = osConstants.signals[signal] as number | undefined;
    return number === undefined ? 1 : 128 + number;
  }
  return 1;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/**
 * Run `command args` with inherited stdio and resolve with its exit code. A
 * SIGINT/SIGTERM to this process is forwarded to the child and this process
 * waits for it to exit, so the test run is never orphaned and its own exit
 * status is reported. The child stays in the terminal's process group (not
 * detached) so an interactive `--watch` run keeps its TTY. A spawn failure
 * resolves 1 rather than hanging.
 */
export function runChildProcess(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<number> {
  return new Promise<number>((resolveDone) => {
    const child = spawn(command, [...args], {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: { ...process.env, ...env },
      shell: false,
    });
    const detachSignals = onProcessSignals(FORWARDED_SIGNALS, (signal) => {
      child.kill(signal);
    });
    let settled = false;
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      detachSignals();
      resolveDone(code);
    };
    child.once('error', () => settle(1));
    child.once('exit', (code, signal) => settle(childExitCode(code, signal)));
  });
}

/**
 * Bring the test database's schema in line with the app's models, then the
 * tables of package entities (as `db:push` does), destructively: a test schema
 * follows the declarations exactly. The data layer's guard runs first, before
 * anything is written.
 */
export async function reconcileTestDatabase(
  config: DatabaseConfigModule,
  options: TestReconcileOptions,
): Promise<void> {
  const io = { configPath: options.configPath, env: options.env, stdout: options.stdout };
  const { commandLegacyEntities } = await import('./legacy-entities.js');
  const entities = await commandLegacyEntities(config, options.appConfigPath);
  await config.commands.prepareTest({ allowNonTestDatabase: options.allowNonTestDatabase }, io);
  if (entities.length === 0) return;
  const { pushLegacySchema } = await import('./db-schema.js');
  const { host, close } = await config.commands.openSchema(io);
  try {
    await pushLegacySchema(
      host,
      entities,
      { allowDestructive: true, release: false, configPath: options.configPath },
      { stdout: options.stdout, stderr: options.stderr },
    );
  } finally {
    await close();
  }
}

/** Default seam: boot via `jamal up`, run the real `node --test` child. */
const defaultTestCommandDeps: TestCommandDeps = {
  cwd: process.cwd(),
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  runServices: async (cwd) => {
    const { runJamal, runNodeBin } = await import('../jamal-forward.js');
    return runJamal(['up', '--detach'], { cwd, run: runNodeBin });
  },
  loadConfig: (configPath, options) => loadDatabaseConfig(configPath, options),
  reconcile: reconcileTestDatabase,
  runTests: (args, env) => runChildProcess(process.execPath, ['--test', ...args], env),
};

const TEST_ENV_DB_NAME = 'DATABASE_NAME';

const NO_SERVICES_HINT = 'pass --no-services when the services are already running';

/**
 * The one report for a service boot that did not succeed, or `undefined` when
 * it did. When jamal ran it already printed why it failed on the inherited
 * stderr, so the report only names the exit and keeps that exit code (a
 * Ctrl-C stays 130). When jamal never ran, the report is the reason, with the
 * fix extended by the way to run without it.
 */
function servicesFailure(
  run: JamalRun,
): { readonly message: string; readonly exitCode: number } | undefined {
  if (run.kind === 'exited') {
    if (run.code === 0) return undefined;
    return {
      message: `jsails: jamal up exited with code ${run.code}\n  hint: ${NO_SERVICES_HINT}`,
      exitCode: run.code,
    };
  }
  const { message, suggestion } = run.error;
  const hint =
    suggestion === undefined ? NO_SERVICES_HINT : `${suggestion}, or ${NO_SERVICES_HINT}`;
  return { message: `jsails: ${message}\n  hint: ${hint}`, exitCode: 1 };
}

/**
 * Derive the `*_test` database name from the configured database. The
 * development database is never used by `jsails test`.
 */
export function deriveTestDatabaseName(database: string): string {
  return database === '' ? 'test' : `${database}_test`;
}

const SQLITE_EXTENSION = /\.(sqlite3?|db3?)$/i;

/**
 * Whether a database name (or SQLite file path) looks like a dedicated test
 * database: its stem is `test`/`tests`/`testing`, or ends with one of those
 * after a `_`, `-`, or `.` separator (the derived `<database>_test` shape).
 * A leading `test` segment is not enough: `DATABASE_NAME` is free text, and a
 * development database named `test_shop` must never get the destructive
 * reconcile.
 */
export function looksLikeTestDatabase(name: string): boolean {
  // Only a SQLite file extension is stripped: a server database name such as
  // `tests.app` has no extension, and treating `.app` as one would accept it.
  const stem = basename(name).replace(SQLITE_EXTENSION, '');
  return /^test(s|ing)?$/i.test(stem) || /[_.-]test(s|ing)?$/i.test(stem);
}

type TestTarget =
  | {
      readonly ok: true;
      readonly config: DatabaseConfigModule;
      readonly dialect: string;
      readonly database: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * Resolve the database to reconcile. A configured database that already
 * looks like a test database (for example `DATABASE_NAME=app_test` from
 * `.env.test`) is used as is; otherwise the config is re-evaluated with the
 * derived `*_test` name, and the result must actually carry that name.
 */
async function resolveTestTarget(
  configPath: string,
  values: TestValues,
  deps: TestCommandDeps,
): Promise<TestTarget> {
  const allowAny = values.allowNonTestDatabase === true;
  const io = { configPath, env: deps.env, stdout: deps.stdout };
  const config = await deps.loadConfig(configPath, { fresh: false });
  const { dialect, database } = await config.commands.testTarget(io);
  if (looksLikeTestDatabase(database)) return { ok: true, config, dialect, database };
  if (dialect === 'sqlite') {
    if (allowAny) return { ok: true, config, dialect, database };
    return {
      ok: false,
      message:
        'the SQLite file is not a test database (its name must end in "_test", ' +
        'e.g. storage/app_test.sqlite); pass --allow-non-test-database to override',
    };
  }

  const testDatabase = deriveTestDatabaseName(database);
  deps.env[TEST_ENV_DB_NAME] = testDatabase;
  const reloaded = await deps.loadConfig(configPath, { fresh: true });
  const target = await reloaded.commands.testTarget(io);
  if (target.database === testDatabase || allowAny) {
    return { ok: true, config: reloaded, ...target };
  }
  return {
    ok: false,
    message:
      `the database config did not select the test database when ${TEST_ENV_DB_NAME} was ` +
      `set (a DATABASE_URL wins over it; read it in the config, or set ${TEST_ENV_DB_NAME} to ` +
      'a *_test name in .env.test); refusing to reconcile a non-test database. Pass ' +
      '--allow-non-test-database to override',
  };
}

/**
 * Run `jsails test`. Returns the process exit code for `node --test`.
 */
export async function runTestCommand(
  values: TestValues,
  deps: TestCommandDeps = defaultTestCommandDeps,
): Promise<number> {
  const configPath = values.config ?? DEFAULT_DATABASE_CONFIG_PATH;

  // The suite runs as the test environment (.env, .env.test, its sealed
  // credentials), and the bin resolved this process's environment before the
  // command ran: `test` unless JSAILS_ENV or --env named another. Under
  // another the guard would vet the database that environment selects while
  // the tests write to the one test selects, so the two must be the same.
  const nodeEnv = deps.env.NODE_ENV;
  if (nodeEnv !== undefined && nodeEnv !== 'test') {
    deps.stderr(
      'jsails: jsails test runs as JSAILS_ENV=test (NODE_ENV=test), but another ' +
        'environment is selected; unset JSAILS_ENV or set it to test',
    );
    return 1;
  }

  // 1. Boot services (MariaDB/Valkey) unless the caller opts out.
  if (!values.noServices) {
    deps.stdout('Starting services (jamal up)…');
    const services = await deps.runServices(deps.cwd);
    const failure = servicesFailure(services);
    if (failure !== undefined) {
      deps.stderr(failure.message);
      return failure.exitCode;
    }
  }

  // 2. Resolve the test database; never reconcile anything else.
  let target: TestTarget;
  try {
    target = await resolveTestTarget(configPath, values, deps);
  } catch (error) {
    await writeFailure(error, (line) => deps.stderr(line), { env: deps.env });
    return 1;
  }
  if (!target.ok) {
    deps.stderr(`jsails: ${target.message}`);
    return 1;
  }
  const { config, dialect, database } = target;
  if (!looksLikeTestDatabase(database)) {
    deps.stderr('jsails: warning: reconciling a database that does not look like a test database');
  }
  deps.stdout(`Test database: ${database}`);

  // 3. Bring the test database's schema up to date once.
  try {
    await deps.reconcile(config, {
      configPath,
      allowNonTestDatabase: values.allowNonTestDatabase === true,
      env: deps.env,
      stdout: deps.stdout,
      stderr: deps.stderr,
      ...(values.appConfig !== undefined ? { appConfigPath: values.appConfig } : {}),
    });
  } catch (error) {
    await writeFailure(error, (line) => deps.stderr(line), { env: deps.env });
    return 1;
  }

  // 4. Run the suite, exposing the test connection to the child process.
  const childEnv: Record<string, string> = { JSAILS_ENV: 'test', NODE_ENV: 'test' };
  if (dialect !== 'sqlite') childEnv[TEST_ENV_DB_NAME] = database;
  const args: string[] = [];
  if (values.watch) args.push('--watch');
  if (values.testFile !== undefined) args.push(values.testFile);

  return deps.runTests(args, childEnv);
}

/** `jsails test`. */
export const testCommand: CommandModule<typeof TEST_OPTIONS, 'environment'> = {
  async run(context) {
    const { values } = context;
    // The test runner loads the app config and reconciles the test database;
    // both may reference framework globals by bare name.
    await installGlobals(context.cwd);
    return runTestCommand({
      ...(values.config === undefined ? {} : { config: values.config }),
      ...(values['app-config'] === undefined ? {} : { appConfig: values['app-config'] }),
      noServices: values['no-services'] === true,
      watch: values.watch === true,
      ...(values['test-file'] === undefined ? {} : { testFile: values['test-file'] }),
      allowNonTestDatabase: values['allow-non-test-database'] === true,
    });
  },
};
