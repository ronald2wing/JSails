/**
 * The schema commands' side of the CLI: `defineSchemaConfig`, the database
 * config module an app on this data layer default-exports, the
 * `db:push`/`db:diff`/`db:encrypt` command modules it carries to core's
 * built-in commands, and the versioned documents `db:push` and `db:diff`
 * print as `--json`.
 */

export {
  defineSchemaConfig,
  SCHEMA_CONFIG,
  type SchemaConfig,
  type SchemaConfigOptions,
} from './schema-config.js';
export {
  DEFERRED_EXIT_CODE,
  runDbDiff,
  runDbPush,
  type DbDiffCommandOptions,
  type DbEncryptFlags,
  type DbPushCommandOptions,
  type DescribedSchema,
  type OpenedDatabase,
  type OpenedSchema,
  type PrepareTestOptions,
  type SchemaCommandConfig,
  type SchemaCommandIo,
  type SchemaCommandTable,
  type SelectedDatabase,
} from './schema-commands.js';
export {
  openLegacyEntities,
  type LegacyEntities,
  type LegacyHost,
  type OpenedLegacyEntities,
  type OpenLegacyEntitiesOptions,
} from '../legacy/legacy-host.js';
export {
  DB_DIFF_FORMAT,
  DB_PUSH_FORMAT,
  type DbDiffDocument,
  type DbPushDocument,
  type DeferredOperationDocument,
  type OperationDocument,
} from './push-json.js';
