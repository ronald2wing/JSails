/**
 * The seal layer of an encrypted column, built from a keyring: the codec
 * layer that turns a column value into its v3 envelope and back.
 *
 * - Encode: the value's canonical plaintext (`plaintext.ts`) sealed under
 *   the primary key, with a random IV, or for a deterministic column the IV
 *   derived from the plaintext (HMAC-SHA256 under the key's IV subkey over
 *   the length-prefixed AAD and the plaintext, first 12 bytes), so equal
 *   values in one column seal to equal bytes.
 * - Decode: an envelope whose key is in the ring is opened under the column
 *   AAD (`<table>.<column>` unless the spec pins one). An envelope naming a
 *   key the ring lacks is `column_encryption.unknown_key`, always. A tag that
 *   does not authenticate, or bytes that are no envelope, are
 *   `column_encryption.decryption_failed`, unless the column accepts
 *   plaintext: then the bytes are read as the raw plaintext a column held
 *   before it was encrypted, and only bytes that are not even that fail.
 * - Lookup: a deterministic column answers equality. A value's stored forms
 *   are its envelope under every ring key, plus its raw plaintext when the
 *   column accepts plaintext, so a lookup finds a row during key rotation
 *   and backfill. A random column answers no predicate.
 * - Reseal and stored forms: both work on what a stored value holds, the
 *   sealed bytes of an envelope (which it does not parse) or the canonical
 *   text of a value still in plaintext.
 */

import { createHmac, randomBytes } from 'node:crypto';

import type { SealLayer, SealProvider, SealTarget } from '../codec/seal-provider.js';
import type { SqlValue } from '../engine/contract.js';
import { ColumnValueError } from '../model/model-error.js';
import { ENVELOPE_IV_BYTES, openEnvelope, parseEnvelope, sealEnvelope } from './envelope.js';
import { EncryptionErrors } from './encryption-errors.js';
import { ringSubkeys, type Keyring } from './keyring.js';
import { plaintextCodec } from './plaintext.js';

const encoder = new TextEncoder();

/** The additional authenticated data of a column: its pinned `aad`, or `<table>.<column>`. */
export function columnAad(target: Pick<SealTarget, 'table' | 'column' | 'encryption'>): string {
  return target.encryption.aad ?? `${target.table}.${target.column.column}`;
}

/** A plain `Uint8Array` view of driver bytes (a `Buffer` on the server drivers). */
function plainBytes(value: Uint8Array): Uint8Array {
  return Object.getPrototypeOf(value) === Uint8Array.prototype
    ? value
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** What a stored value holds: the sealed bytes of an envelope, or a value still in plaintext. */
type Opened = { readonly sealed: Uint8Array } | { readonly plaintext: unknown };

function syntheticIv(key: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(aad.length);
  const mac = createHmac('sha256', key).update(length).update(aad).update(plaintext).digest();
  return new Uint8Array(mac.buffer, mac.byteOffset, ENVELOPE_IV_BYTES);
}

/** The seal layer of `target`'s column under `ring`. */
function sealLayer(ring: Keyring, target: SealTarget): SealLayer {
  const { encryption } = target;
  const names = { table: target.table, column: target.column.column };
  const aad = columnAad(target);
  const aadBytes = encoder.encode(aad);
  const deterministic = encryption.mode === 'deterministic';
  const accepts = encryption.acceptPlaintext === true;
  const plaintext = plaintextCodec(target.column.type, encryption, target.column.property);

  const sealUnder = (keyId: string, bytes: Uint8Array): Uint8Array => {
    const subkeys = ringSubkeys(ring, keyId);
    if (subkeys === undefined) throw new EncryptionErrors.Error('unknown_key', names);
    return sealEnvelope({
      keyId,
      key: subkeys.cipher,
      iv: deterministic
        ? syntheticIv(subkeys.syntheticIv, aadBytes, bytes)
        : new Uint8Array(randomBytes(ENVELOPE_IV_BYTES)),
      aad,
      plaintext: bytes,
    });
  };

  const fallback = (bytes: Uint8Array): Opened => {
    if (!accepts) throw new EncryptionErrors.Error('decryption_failed', names);
    try {
      return { plaintext: plaintext.decode(bytes) };
    } catch (error) {
      if (error instanceof ColumnValueError) {
        throw new EncryptionErrors.Error('decryption_failed', names);
      }
      throw error;
    }
  };

  const open = (stored: SqlValue): Opened => {
    // SQLite keeps a text value written into a BLOB column as text: only a
    // column that accepts plaintext can hold one.
    if (typeof stored === 'string') return fallback(encoder.encode(stored));
    if (!(stored instanceof Uint8Array)) {
      throw new EncryptionErrors.Error('decryption_failed', names);
    }
    const bytes = plainBytes(stored);
    const envelope = parseEnvelope(bytes);
    if (envelope === undefined) return fallback(bytes);
    const subkeys = ringSubkeys(ring, envelope.keyId);
    if (subkeys === undefined) throw new EncryptionErrors.Error('unknown_key', names);
    const sealed = openEnvelope(envelope, subkeys.cipher, aad);
    return sealed === undefined ? fallback(bytes) : { sealed };
  };

  const canonical = (stored: SqlValue): Uint8Array => {
    const opened = open(stored);
    return 'sealed' in opened ? opened.sealed : plaintext.encode(opened.plaintext);
  };

  const forms = (bytes: Uint8Array): readonly SqlValue[] => {
    const all: SqlValue[] = ring.ids.map((id) => sealUnder(id, bytes));
    if (accepts) all.push(bytes);
    return Object.freeze(all);
  };

  return Object.freeze({
    queryable: deterministic ? 'equality' : 'none',
    encode: (value: unknown): SqlValue => sealUnder(ring.primaryId, plaintext.encode(value)),
    decode: (stored: SqlValue): unknown => {
      const opened = open(stored);
      return 'sealed' in opened ? plaintext.decode(opened.sealed) : opened.plaintext;
    },
    reseal: (stored: SqlValue): SqlValue => sealUnder(ring.primaryId, canonical(stored)),
    ...(deterministic
      ? { encodeForLookup: (value: unknown): readonly SqlValue[] => forms(plaintext.encode(value)) }
      : {}),
    ...(deterministic && (accepts || ring.ids.length > 1)
      ? { storedForms: (stored: SqlValue): readonly SqlValue[] => forms(canonical(stored)) }
      : {}),
  } satisfies SealLayer);
}

/**
 * The seal provider of `ring`: what a data source builds every encrypted
 * column's seal layer with.
 */
export function keyringSeal(ring: Keyring): SealProvider {
  return (target) => sealLayer(ring, target);
}
