/**
 * The column encryption layer's error codes, `column_encryption.*`: a keyring that cannot
 * be read or is missing, a stored value that cannot be opened, a column
 * whose sealed data would no longer authenticate, and the boot checks and
 * backfill. Messages are fixed text; the context holds only table, column
 * and model names and counts, never a key, a key id, a value or its bytes.
 * A value the codec refuses on the way in (the wrong type, longer than
 * `maxLength`) is a `ColumnValueError`, like every other value failure.
 */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

const ENCRYPTION_ERRORS = {
  invalid_keyring: {
    kind: 'invalid',
    message: 'the encryption keyring is malformed at entry {entry}',
    context: { entry: 'count' },
    suggestion:
      'set JSAILS_ENCRYPTION_KEYS to `id:key` entries separated by commas, primary first: an id of 1-32 letters, digits, `_` or `-`, and 32 random bytes in base64; no id or key twice, at most 16 entries',
  },
  missing_keyring: {
    kind: 'unavailable',
    message: 'model {model} has encrypted columns and no encryption keyring is configured',
    context: { model: 'identifier' },
    suggestion:
      'set JSAILS_ENCRYPTION_KEYS; an encrypted column is never read or written as plaintext',
  },
  decryption_failed: {
    kind: 'internal',
    message: 'a stored value of {table}.{column} is not an envelope the keyring opens',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'the value was changed outside the data layer, sealed under another AAD, or written as plaintext into a column without `acceptPlaintext`',
  },
  unknown_key: {
    kind: 'unavailable',
    message: 'a stored value of {table}.{column} was sealed under a key the keyring does not hold',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'put the key back in JSAILS_ENCRYPTION_KEYS (after the primary), run `jsails db:encrypt`, then remove it',
  },
  aad_changed: {
    kind: 'conflict',
    message:
      'the sealed values of {table}.{column} were encrypted under another additional authenticated data',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'a renamed encrypted table or column keeps its old AAD: pin `encrypted.aad` to the old `<table>.<column>`',
  },
  backfill_incomplete: {
    kind: 'unavailable',
    message: '{table}.{column} may still hold plaintext and does not accept it',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'run `jsails db:encrypt` to seal every row, or keep `acceptPlaintext: true` until it completes',
  },
  key_not_in_ring: {
    kind: 'unavailable',
    message: 'the keyring lacks a key that sealed values of {table}.{column}',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'keep every key in JSAILS_ENCRYPTION_KEYS until `jsails db:encrypt` has rewritten its values',
  },
  backfill_raced: {
    kind: 'conflict',
    message: 'concurrent writes kept sealing {table}.{column} under another key',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'run the new primary key on every process first, then run `jsails db:encrypt` again',
  },
  duplicate_values: {
    kind: 'conflict',
    message: 'a unique index of {table}.{column} holds one value twice under different keys',
    context: { table: 'identifier', column: 'identifier' },
    suggestion:
      'a process without every key wrote a value that was already stored; find the rows by an equality filter on the value, change or delete one, then run `jsails db:encrypt` again',
  },
  not_pushed: {
    kind: 'unavailable',
    message: 'the database has no schema ledger, which its encrypted columns need',
    suggestion: 'run `jsails db:push` first',
  },
  invalid_options: {
    kind: 'invalid',
    message: 'encryption option {field} is invalid',
    context: { field: 'identifier' },
  },
  unknown_model: {
    kind: 'invalid',
    message: 'no model named {model} has encrypted columns in this data source',
    context: { model: 'identifier' },
  },
} as const;

/**
 * The encryption codes: a malformed or missing keyring, a stored value the
 * keyring cannot open or whose key it lacks, sealed data under another AAD,
 * the boot checks (`backfill_incomplete`, `key_not_in_ring`), a backfill
 * that concurrent writers kept undoing or that met one unique value stored
 * twice, and invalid options.
 */
export const EncryptionErrors: ErrorRegistry<'column_encryption', typeof ENCRYPTION_ERRORS> =
  defineErrors('column_encryption', ENCRYPTION_ERRORS);
