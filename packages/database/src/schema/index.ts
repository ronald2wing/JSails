/**
 * The schema core: owned introspection and DDL for SQLite, MariaDB and
 * PostgreSQL (no ORM), the schema ledger (ownership, data migrations, meta),
 * the verified session lock, the planner with per-operation classification,
 * phases and approval digests, `pushSchema`/`diffSchema` with their expand,
 * online, data and contract phases, forward-only data migrations, the
 * managed-mode owner schema entry points, the test-database guard and the
 * boot digest check; with `defineSchemaConfig` and the `db:push`/`db:diff`
 * command modules it carries. The public subpath `@jsails/database/schema`.
 */

export * from '../cli/index.js';

export {
  defineDataMigration,
  isDataMigration,
  type DataMigration,
  type DataMigrationBatches,
  type DataMigrationContext,
  type DataMigrationRef,
  type DataMigrationSpec,
  type DataStepReport,
  type RanDataMigration,
} from './data-migrations.js';
export { schemaDigest } from './declared-tables.js';
export {
  diffSchema,
  type DiffSchemaOptions,
  type PendingDataMigration,
  type SchemaDiff,
} from './diff-schema.js';
export { emit, type EmitOptions } from './emit.js';
export { introspect } from './introspect.js';
export {
  applyOwnerSchema,
  planOwnerRemoval,
  planOwnerSchema,
  removeOwnerSchema,
  type OwnerRemovalInput,
  type OwnerSchemaInput,
  type OwnerSchemaLockOptions,
  type OwnerSchemaTarget,
} from './owner-schema.js';
export {
  pushSchema,
  type DeferredOperation,
  type OwnerPushState,
  type PushPhases,
  type PushReport,
  type PushSchemaOptions,
} from './push-schema.js';
export { SchemaErrors } from './schema-errors.js';
export {
  appliedDataMigrations,
  bootstrapLedger,
  DATA_MIGRATIONS_TABLE,
  readMeta,
  readOwnership,
  recordDataMigration,
  SCHEMA_META_TABLE,
  SCHEMA_OBJECTS_TABLE,
  writeMeta,
  type AppliedDataMigration,
} from './schema-ledger.js';
export type {
  Classification,
  SchemaOperation,
  SchemaOperationKind,
  SchemaPhase,
} from './schema-operation.js';
export {
  planSchema,
  type DeclaredOwner,
  type DeferralReason,
  type OrphanedTable,
  type OwnerPlan,
  type PlanInput,
  type PlannedOperation,
  type SchemaPlan,
} from './schema-plan.js';
export { APP_OWNER, type OwnerSchema, type SchemaSource } from './schema-source.js';
export type {
  LiveColumn,
  LiveDefault,
  LiveForeignKey,
  LiveIndex,
  LiveTable,
  SchemaState,
} from './schema-state.js';
export {
  assertTestDatabase,
  connectedDatabase,
  isTestDatabaseName,
  markTestDatabase,
} from './test-guard.js';
export {
  verifySchema,
  type SchemaVerification,
  type VerifySchemaOptions,
} from './verify-schema.js';
