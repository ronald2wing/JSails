/**
 * The `db:encrypt` command module. Core's built-in command of that name
 * parses the flags and calls this through a schema config's command table
 * (see `schema-config.ts`), like `db:push`.
 *
 * It opens a data source on the config's database and models, those of its
 * plugins included, with the keyring of `JSAILS_ENCRYPTION_KEYS`, and runs the backfill
 * (`encryptColumns`): every encrypted column, or those of the models named
 * by `--model` (repeatable), ends sealed under the primary key, with its
 * completion recorded. It resumes where an interrupted run stopped.
 * `--batch-size <n>` sets the rows per transaction (default 500); `--json`
 * prints the report as JSON. Exit 0 when every column completed; any
 * failure throws. Nothing printed carries a value or a key.
 */

import { encryptColumns, type EncryptReport } from '../encryption/backfill.js';
import { encryptedColumns } from '../encryption/encrypted-columns.js';
import { EncryptionErrors } from '../encryption/encryption-errors.js';
import { keyringFromEnv } from '../encryption/keyring.js';
import { JsailsDataSource } from '../record/data-source.js';
import { sourceModels } from '../schema/schema-source.js';
import {
  commandSource,
  type DbEncryptFlags,
  type SchemaCommandConfig,
  type SchemaCommandIo,
} from './schema-commands.js';

const BATCH = /^[1-9]\d{0,4}$/;

function printReport(report: EncryptReport, io: SchemaCommandIo): void {
  if (report.columns.length === 0) {
    io.stdout('No encrypted columns to backfill.');
    return;
  }
  for (const column of report.columns) {
    io.stdout(
      `  ${column.model}.${column.column}: ${column.rewritten} value(s) rewritten in ${column.passes} pass(es)`,
    );
  }
  io.stdout(
    `Every value of ${report.columns.length} encrypted column(s) is sealed under key ${report.primaryKeyId}.`,
  );
}

/** `jsails db:encrypt` for a schema config. */
export async function runDbEncrypt(
  config: SchemaCommandConfig,
  options: DbEncryptFlags,
  io: SchemaCommandIo,
): Promise<number> {
  if (options.batchSize !== undefined && !BATCH.test(options.batchSize)) {
    throw new EncryptionErrors.Error('invalid_options', { field: 'batch-size' });
  }
  const keyring = keyringFromEnv(io.env);
  const source = await commandSource(config, io);
  const models = sourceModels(source);
  const first = encryptedColumns(models)[0];
  if (keyring === undefined && first !== undefined) {
    throw new EncryptionErrors.Error('missing_keyring', { model: first.spec.name });
  }
  const dataSource = new JsailsDataSource({
    config: source.config,
    models,
    ...(keyring === undefined ? {} : { keyring }),
  });
  try {
    const report = await encryptColumns(dataSource, {
      ...(options.models.length === 0 ? {} : { models: options.models }),
      ...(options.batchSize === undefined ? {} : { batchSize: Number(options.batchSize) }),
    });
    if (options.json) io.stdout(JSON.stringify(report, null, 2));
    else printReport(report, io);
    return 0;
  } finally {
    await dataSource.close();
  }
}
