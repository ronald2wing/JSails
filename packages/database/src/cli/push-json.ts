/**
 * The documents `db:push --json` and `db:diff --json` print: stable,
 * versioned shapes for deploy tooling, not the internal report objects
 * (which carry whole table states and change with the planner). Their JSON
 * Schemas ship with the package as `schemas/db-push.schema.json` and
 * `schemas/db-diff.schema.json`; a change to a shape is a new `format`
 * version and a new schema.
 */

import type { DataStepReport } from '../schema/data-migrations.js';
import type { SchemaDiff } from '../schema/diff-schema.js';
import type { PushReport } from '../schema/push-schema.js';
import type {
  Classification,
  SchemaOperationKind,
  SchemaPhase,
} from '../schema/schema-operation.js';
import type { DeferralReason, OrphanedTable, PlannedOperation } from '../schema/schema-plan.js';

/**
 * The `format` of a `db:push --json` document.
 * @public
 */
export const DB_PUSH_FORMAT = 'jsails.db-push/1';
/**
 * The `format` of a `db:diff --json` document.
 * @public
 */
export const DB_DIFF_FORMAT = 'jsails.db-diff/1';

/**
 * One operation, as the documents list it.
 * @public
 */
export interface OperationDocument {
  readonly digest: string;
  readonly owner: string;
  readonly kind: SchemaOperationKind;
  readonly table: string;
  readonly phase: SchemaPhase;
  readonly classification: Classification;
  readonly summary: string;
  readonly statements: readonly string[];
  readonly dependsOn: readonly string[];
  readonly appliesWith: readonly string[];
}

/**
 * A deferred operation, with why it waits.
 * @public
 */
export interface DeferredOperationDocument extends OperationDocument {
  readonly reason: DeferralReason;
}

/**
 * What `db:push --json` prints.
 * @public
 */
export interface DbPushDocument {
  readonly format: typeof DB_PUSH_FORMAT;
  readonly dialect: PushReport['dialect'];
  readonly phases: PushReport['phases'];
  readonly complete: boolean;
  readonly serving: boolean;
  readonly owners: readonly {
    readonly owner: string;
    readonly complete: boolean;
    readonly serving: boolean;
    readonly digest?: string;
  }[];
  readonly applied: readonly OperationDocument[];
  readonly deferred: readonly DeferredOperationDocument[];
  readonly dataMigrations: DataStepReport;
  readonly orphaned: readonly OrphanedTable[];
  readonly unmanaged: readonly string[];
}

/**
 * What `db:diff --json` prints.
 * @public
 */
export interface DbDiffDocument {
  readonly format: typeof DB_DIFF_FORMAT;
  readonly dialect: SchemaDiff['dialect'];
  readonly owners: SchemaDiff['owners'];
  readonly operations: readonly OperationDocument[];
  readonly dataMigrations: SchemaDiff['dataMigrations'];
  readonly orphaned: readonly OrphanedTable[];
  readonly unmanaged: readonly string[];
}

function operationDocument(op: PlannedOperation): OperationDocument {
  const { operation } = op;
  return {
    digest: op.digest,
    owner: op.owner,
    kind: operation.kind,
    table: typeof operation.table === 'string' ? operation.table : operation.table.name,
    phase: op.phase,
    classification: op.classification,
    summary: op.summary,
    statements: op.statements,
    dependsOn: op.dependsOn,
    appliesWith: op.appliesWith,
  };
}

/** The `db:push --json` document of `report`. */
export function pushDocument(report: PushReport): DbPushDocument {
  return {
    format: DB_PUSH_FORMAT,
    dialect: report.dialect,
    phases: report.phases,
    complete: report.complete,
    serving: report.serving,
    owners: report.owners.map((state) => ({
      owner: state.owner,
      complete: state.complete,
      serving: state.serving,
      ...(state.digest === undefined ? {} : { digest: state.digest }),
    })),
    applied: report.applied.map(operationDocument),
    deferred: report.deferred.map((op) => ({ ...operationDocument(op), reason: op.reason })),
    dataMigrations: {
      ran: report.dataMigrations.ran.map(({ owner, name, durationMs }) => ({
        owner,
        name,
        durationMs,
      })),
      baselined: report.dataMigrations.baselined.map(({ owner, name }) => ({ owner, name })),
      pending: report.dataMigrations.pending.map(({ owner, name }) => ({ owner, name })),
    },
    orphaned: report.orphaned.map(({ table, owner }) => ({ table, owner })),
    unmanaged: [...report.unmanaged],
  };
}

/** The `db:diff --json` document of `diff`. */
export function diffDocument(diff: SchemaDiff): DbDiffDocument {
  return {
    format: DB_DIFF_FORMAT,
    dialect: diff.dialect,
    owners: diff.owners.map(({ owner, declaredDigest }) => ({ owner, declaredDigest })),
    operations: diff.operations.map(operationDocument),
    dataMigrations: diff.dataMigrations.map(({ owner, name, baseline }) => ({
      owner,
      name,
      baseline,
    })),
    orphaned: diff.orphaned.map(({ table, owner }) => ({ table, owner })),
    unmanaged: [...diff.unmanaged],
  };
}
