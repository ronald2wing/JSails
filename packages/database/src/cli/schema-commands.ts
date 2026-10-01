/**
 * The `db:push` and `db:diff` command modules. Core's built-in commands of
 * those names parse the shared flags and call these through a schema
 * config's command table (see `schema-config.ts`).
 *
 * - `db:diff` prints the plan: each operation with its phase and
 *   classification, and for every blocking or destructive one the digest
 *   `db:push --approve` takes, then the data migrations a push would run or
 *   baseline. `--json` prints the `jsails.db-diff/1` document instead
 *   (`schemas/db-diff.schema.json`). Exit 0.
 * - `db:push` applies every safe operation and the approved ones, phase by
 *   phase with the data migrations between online and contract, and prints
 *   what it applied, what it deferred and why, and the migrations.
 *   `--release` holds every contract operation back: the deploy step that
 *   runs while the previous release still serves. It exits 0 when the
 *   declared code can serve (nothing waits but contract work it can do
 *   without) and 3 when it
 *   cannot, or, with `--strict`, when anything at all waits (2 is the CLI's
 *   usage error, 1 any other failure). `--approve-all` is accepted in
 *   development and test only. `--wait-lock <seconds>` bounds the wait for
 *   another push. `--json` prints the `jsails.db-push/1` document
 *   (`schemas/db-push.schema.json`).
 *
 * The environment is `JSAILS_ENV`, as the CLI resolved it (`development`
 * when unset). Connection secrets come from the environment through the
 * config's `database` options; nothing printed carries a value.
 */

import { dirname, resolve } from 'node:path';

import {
  resolveDatabaseConfig,
  type DatabaseConfig,
  type DatabaseOptions,
} from '../engine/config.js';
import type { Dialect } from '../engine/contract.js';
import type { LegacyEntities, LegacyHost } from '../legacy/legacy-host.js';
import type { ModelTarget } from '../model/index.js';
import type { DataMigration } from '../schema/data-migrations.js';
import { blocksServing } from '../schema/phases/index.js';
import { diffSchema, type SchemaDiff } from '../schema/diff-schema.js';
import { pushSchema, type PushReport } from '../schema/push-schema.js';
import { SchemaErrors } from '../schema/schema-errors.js';
import type { PlannedOperation } from '../schema/schema-plan.js';
import type { OwnerSchema, SchemaSource } from '../schema/schema-source.js';
import { diffDocument, pushDocument } from './push-json.js';

/** Where a schema command reads its environment and writes its output. */
export interface SchemaCommandIo {
  /** The config module the command was loaded from; relative SQLite paths resolve beside it. */
  readonly configPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  stdout(line: string): void;
}

/** `db:push`'s flags. */
export interface DbPushCommandOptions {
  /** `--approve <digest>`, repeatable. */
  readonly approve: readonly string[];
  /** `--approve-all`. */
  readonly approveAll: boolean;
  /** `--wait-lock <seconds>`, as typed. */
  readonly waitLock?: string;
  /** `--json`. */
  readonly json: boolean;
  /** `--release`: expand, online and data only; every contract operation waits. */
  readonly release?: boolean;
  /** `--strict`: exit 3 when anything at all was deferred. */
  readonly strict?: boolean;
}

/** `db:diff`'s flags. */
export interface DbDiffCommandOptions {
  /** `--json`. */
  readonly json: boolean;
}

/** `db:encrypt`'s flags (the command module is `db-encrypt.ts`). */
export interface DbEncryptFlags {
  /** `--model <name>`, repeatable. */
  readonly models: readonly string[];
  /** `--batch-size <n>`, as typed. */
  readonly batchSize?: string;
  /** `--json`. */
  readonly json: boolean;
}

/** The application's data source, opened for a command that works on rows. */
export interface OpenedDatabase {
  readonly dialect: Dialect;
  readonly dataSource: object;
  /** Every bound model, by its name. */
  readonly models: Readonly<Record<string, ModelTarget>>;
  close(): Promise<void>;
}

/** The schema connection, for the legacy phase of `db:push` and `db:diff`. */
export interface OpenedSchema {
  readonly host: LegacyHost;
  close(): Promise<void>;
}

/** The declared tables, as `jsails describe` prints them. */
export interface DescribedSchema {
  readonly dialect: Dialect;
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

/** The database a config selects: a database name, or the path of a SQLite file. */
export interface SelectedDatabase {
  readonly dialect: Dialect;
  readonly database: string;
}

/** Options of {@link SchemaCommandTable.prepareTest}. */
export interface PrepareTestOptions {
  /** Prepare a database whose name is not a test name. */
  readonly allowNonTestDatabase: boolean;
}

/** The commands a schema config carries, by name, and what other built-in commands need of it. */
export interface SchemaCommandTable {
  /** Open the application's data source. */
  readonly open: (io: SchemaCommandIo) => Promise<OpenedDatabase>;
  /** Run `seeders`, or those `options` names, on the application's data source. */
  readonly seed: (
    seeders: readonly unknown[],
    options: { readonly names?: readonly string[] },
    io: SchemaCommandIo,
  ) => Promise<readonly string[]>;
  /** Open the schema connection. */
  readonly openSchema: (io: SchemaCommandIo) => Promise<OpenedSchema>;
  /** The declared tables; connects to nothing. */
  readonly describe: (io: SchemaCommandIo) => Promise<DescribedSchema>;
  /** The database the environment selects; connects to nothing. */
  readonly testTarget: (io: SchemaCommandIo) => Promise<SelectedDatabase>;
  /** Check that the connection is a test database and push the schema to it. */
  readonly prepareTest: (options: PrepareTestOptions, io: SchemaCommandIo) => Promise<void>;
  readonly 'db:push': (options: DbPushCommandOptions, io: SchemaCommandIo) => Promise<number>;
  readonly 'db:diff': (options: DbDiffCommandOptions, io: SchemaCommandIo) => Promise<number>;
  readonly 'db:encrypt': (options: DbEncryptFlags, io: SchemaCommandIo) => Promise<number>;
}

/** The parts of a schema config the commands read. */
export interface SchemaCommandConfig {
  readonly database: DatabaseOptions;
  readonly models: readonly ModelTarget[];
  readonly owner: string;
  readonly legacyEntities?: LegacyEntities | undefined;
  readonly dataMigrations: readonly DataMigration[];
  /**
   * Every plugin owner, loaded when a command runs (the plugins' schema
   * modules are lazy); `undefined` when the config lists no plugins.
   */
  readonly plugins: () => Promise<readonly OwnerSchema[] | undefined>;
}

/**
 * Exit status of a push after which the declared code cannot serve, or, with
 * `--strict`, that deferred anything: distinct from a failure (1) and a usage
 * error (2).
 */
export const DEFERRED_EXIT_CODE = 3;

const WAIT = /^\d{1,5}(\.\d{1,3})?$/;
const LABEL_WIDTH = 12;
const PHASE_WIDTH = 10;

/** The database a command works on. */
export function commandDatabase(
  config: Pick<SchemaCommandConfig, 'database'>,
  io: SchemaCommandIo,
): DatabaseConfig {
  return resolveDatabaseConfig(config.database, {
    env: io.env,
    root: dirname(resolve(io.configPath)),
  });
}

/** The database and every owner's schema a command works on. */
export async function commandSource(
  config: SchemaCommandConfig,
  io: SchemaCommandIo,
): Promise<SchemaSource> {
  const plugins = await config.plugins();
  return {
    config: commandDatabase(config, io),
    models: config.models,
    dataMigrations: config.dataMigrations,
    ...(plugins === undefined ? {} : { plugins }),
  };
}

function environment(io: SchemaCommandIo): string {
  const name = io.env.JSAILS_ENV;
  return name === undefined || name === '' ? 'development' : name;
}

/** JSON for output: bigints as decimal strings, bytes as hex. */
function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, inner: unknown) => {
      if (typeof inner === 'bigint') return inner.toString();
      if (inner instanceof Uint8Array) return Buffer.from(inner).toString('hex');
      return inner;
    },
    2,
  );
}

function operationLine(op: PlannedOperation): string {
  const digest = op.classification === 'safe' ? '' : `${op.digest}  `;
  return `  ${op.phase.padEnd(PHASE_WIDTH)}${op.classification.padEnd(LABEL_WIDTH)}${digest}${op.summary}`;
}

const REASONS: Readonly<Record<DeferredReasonKey, string>> = {
  approval: '',
  dependency: ' (waits for, or applies with, a deferred operation)',
  phase:
    ' (the previous release may still use what it removes or tightens; held back by --release)',
  not_permitted: ' (destructive work is not applied on this path)',
  online_unsupported: ' (the server refused to build it online; approve to build it with a lock)',
};

type DeferredReasonKey = PushReport['deferred'][number]['reason'];

function approveHint(ops: readonly PlannedOperation[]): string | undefined {
  const digests = ops.filter((op) => op.classification !== 'safe').map((op) => op.digest);
  if (digests.length === 0) return undefined;
  return `Approve with: jsails db:push ${digests.map((digest) => `--approve ${digest}`).join(' ')}`;
}

function owners(names: readonly { readonly owner: string }[]): string {
  return names.map((entry) => entry.owner).join(', ');
}

function printLeftovers(
  report: { readonly orphaned: PushReport['orphaned']; readonly unmanaged: readonly string[] },
  io: SchemaCommandIo,
): void {
  if (report.orphaned.length > 0) {
    io.stdout(
      `Orphaned tables (their owner is no longer declared; dropped only by digest): ${report.orphaned
        .map((entry) => `${entry.table} (${entry.owner})`)
        .join(', ')}`,
    );
  }
  if (report.unmanaged.length > 0) {
    io.stdout(`Unmanaged tables (left alone): ${report.unmanaged.join(', ')}`);
  }
}

function printPlan(diff: SchemaDiff, io: SchemaCommandIo): void {
  if (diff.operations.length === 0) {
    io.stdout(`The ${diff.dialect} schema of ${owners(diff.owners)} is up to date.`);
  } else {
    io.stdout(
      `Schema plan for ${owners(diff.owners)} on ${diff.dialect}: ${diff.operations.length} operation(s)`,
    );
    for (const op of diff.operations) io.stdout(operationLine(op));
    const hint = approveHint(diff.operations);
    if (hint !== undefined) io.stdout(hint);
  }
  if (diff.dataMigrations.length > 0) {
    io.stdout(`Data migrations a push would run (after online, before contract):`);
    for (const migration of diff.dataMigrations) {
      const baseline = migration.baseline ? ' (recorded without running: fresh schema)' : '';
      io.stdout(`  ${migration.owner}  ${migration.name}${baseline}`);
    }
  }
  printLeftovers(diff, io);
}

function printPush(report: PushReport, io: SchemaCommandIo): void {
  if (report.applied.length > 0) {
    io.stdout(`Applied ${report.applied.length} operation(s):`);
    for (const op of report.applied) io.stdout(operationLine(op));
  }
  const { ran, baselined, pending } = report.dataMigrations;
  for (const migration of ran) {
    io.stdout(
      `Ran data migration ${migration.owner} ${migration.name} (${migration.durationMs} ms)`,
    );
  }
  if (baselined.length > 0) {
    io.stdout(
      `Recorded ${baselined.length} data migration(s) without running them (fresh schema).`,
    );
  }
  if (pending.length > 0) {
    io.stdout(
      `Data migrations not run, waiting for the deferred expand or online work: ${pending
        .map((migration) => `${migration.owner} ${migration.name}`)
        .join(', ')}`,
    );
  }
  if (report.deferred.length > 0) {
    io.stdout(`Deferred ${report.deferred.length} operation(s):`);
    for (const op of report.deferred) io.stdout(`${operationLine(op)}${REASONS[op.reason]}`);
    // Approvals last one push: a blocking or destructive operation that was
    // approved but waited with its unit needs its digest again.
    const hint = approveHint(report.deferred.filter((op) => op.reason !== 'phase'));
    if (hint !== undefined) io.stdout(hint);
  }
  printLeftovers(report, io);
  const who = `The ${report.dialect} schema of ${owners(report.owners)}`;
  if (report.complete) io.stdout(`${who} is up to date.`);
  else if (report.serving) {
    io.stdout(`${who} serves the declared code; contract work waits for a later push.`);
  } else if (report.deferred.some((op) => op.reason === 'phase' && blocksServing(op))) {
    io.stdout(
      `${who} cannot serve the declared code beside the previous release; stop that release and push without --release.`,
    );
  } else io.stdout(`${who} does not serve the declared code yet; deferred work needs approval.`);
}

/** The exit status of a push: whether the declared code can serve, or with `strict`, nothing waits. */
export function pushExitCode(report: PushReport, strict: boolean): number {
  if (!report.serving) return DEFERRED_EXIT_CODE;
  return strict && !report.complete ? DEFERRED_EXIT_CODE : 0;
}

/** `jsails db:push` for a schema config. */
export async function runDbPush(
  config: SchemaCommandConfig,
  options: DbPushCommandOptions,
  io: SchemaCommandIo,
): Promise<number> {
  let waitLockSeconds: number | undefined;
  if (options.waitLock !== undefined) {
    if (!WAIT.test(options.waitLock)) {
      throw new SchemaErrors.Error('invalid_options', { field: 'wait-lock' });
    }
    waitLockSeconds = Number(options.waitLock);
  }
  const report = await pushSchema(await commandSource(config, io), {
    approve: options.approveAll ? 'all' : options.approve,
    environment: environment(io),
    owner: config.owner,
    phases: options.release === true ? 'release' : 'all',
    ...(waitLockSeconds === undefined ? {} : { waitLockSeconds }),
  });
  if (options.json) io.stdout(json(pushDocument(report)));
  else printPush(report, io);
  return pushExitCode(report, options.strict === true);
}

/** `jsails db:diff` for a schema config. */
export async function runDbDiff(
  config: SchemaCommandConfig,
  options: DbDiffCommandOptions,
  io: SchemaCommandIo,
): Promise<number> {
  const diff = await diffSchema(await commandSource(config, io), { owner: config.owner });
  if (options.json) io.stdout(json(diffDocument(diff)));
  else printPlan(diff, io);
  return 0;
}
