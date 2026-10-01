/**
 * Encrypted columns: the keyring read from `JSAILS_ENCRYPTION_KEYS`, the
 * v3 envelope and the seal layer a data source builds from the keyring
 * (random or deterministic, with lookups across every ring key and the
 * plaintext-accepting migration mode), the boot check `verifyEncryption`,
 * the `db:encrypt` backfill `encryptColumns`, and the `column_encryption.*`
 * error codes.
 */

export {
  encryptColumns,
  type EncryptColumnsOptions,
  type EncryptedColumnReport,
  type EncryptReport,
} from './backfill.js';
export { EncryptionErrors } from './encryption-errors.js';
export {
  ENVELOPE_IV_BYTES,
  ENVELOPE_TAG_BYTES,
  ENVELOPE_VERSION,
  isKeyId,
  parseEnvelope,
  type ParsedEnvelope,
} from './envelope.js';
export { ENCRYPTION_KEYS_ENV, Keyring, keyringFromEnv } from './keyring.js';
export {
  verifyEncryption,
  type EncryptionVerification,
  type EncryptionWarning,
  type VerifyEncryptionOptions,
} from './verify-encryption.js';
