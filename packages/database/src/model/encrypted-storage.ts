/**
 * How an encrypted column is stored: as portable `binary`, sized to hold the
 * envelope of the longest plaintext the column accepts. The envelope (see
 * `encryption/envelope.ts`) is `0x03 | keyIdLength | keyId | iv(12) |
 * ciphertext | tag(16)`, and AES-GCM ciphertext is as long as its
 * plaintext, so the stored size is the plaintext capacity plus a fixed
 * overhead that budgets the longest key id. The plaintext is the value's
 * canonical text in UTF-8: `maxLength` (or a string's own length) counts
 * code points, at most four bytes each; a number's text is bounded by its
 * type.
 */

import type { EncryptionSpec } from './model-spec.js';
import { plaintextBytes, type BinaryType, type PortableType } from './portable-type.js';

/** The longest key id a keyring may use, in bytes; the envelope budgets this much. */
export const ENCRYPTION_KEY_ID_MAX_BYTES = 32;

/** Envelope bytes around the ciphertext: version, key id length, key id, IV and tag. */
export const ENCRYPTION_ENVELOPE_OVERHEAD: number = 1 + 1 + ENCRYPTION_KEY_ID_MAX_BYTES + 12 + 16;

/** UTF-8 bytes per code point, at most. */
const BYTES_PER_CODE_POINT = 4;

/** The plaintext capacity of an encrypted column, in UTF-8 bytes, or `undefined` if unbounded. */
export function encryptedCapacity(
  type: PortableType,
  encrypted: EncryptionSpec,
): number | undefined {
  return encrypted.maxLength === undefined
    ? plaintextBytes(type)
    : encrypted.maxLength * BYTES_PER_CODE_POINT;
}

/** The portable type an encrypted column is stored as. */
export function encryptedStorage(type: PortableType, encrypted: EncryptionSpec): BinaryType {
  const capacity = encryptedCapacity(type, encrypted);
  return capacity === undefined
    ? { kind: 'binary' }
    : { kind: 'binary', length: capacity + ENCRYPTION_ENVELOPE_OVERHEAD };
}
