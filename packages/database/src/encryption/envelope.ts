/**
 * Envelope v3, the stored form of every encrypted column value:
 *
 * ```
 * 0x03 | keyIdLength (1 byte) | keyId | iv (12) | ciphertext | tag (16)
 * ```
 *
 * AES-256-GCM; the ciphertext is as long as the plaintext. The cipher's
 * additional authenticated data is the header (`0x03 | keyIdLength | keyId`)
 * followed by the UTF-8 bytes of the column AAD, so neither the key id nor
 * the column a value was sealed for can be swapped without the tag failing.
 * There is no v1 or v2: a value that does not parse as v3 is not an envelope.
 */

import { createCipheriv, createDecipheriv } from 'node:crypto';

import { ENCRYPTION_KEY_ID_MAX_BYTES } from '../model/encrypted-storage.js';

/** The version byte every envelope starts with. */
export const ENVELOPE_VERSION = 0x03;
/** The IV length, in bytes. */
export const ENVELOPE_IV_BYTES = 12;
/** The GCM tag length, in bytes. */
export const ENVELOPE_TAG_BYTES = 16;

const KEY_ID = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Whether `id` can name a key in an envelope: 1-32 bytes of `[A-Za-z0-9_-]`. */
export function isKeyId(id: string): boolean {
  return id.length >= 1 && id.length <= ENCRYPTION_KEY_ID_MAX_BYTES && KEY_ID.test(id);
}

/** An envelope taken apart, not yet opened. */
export interface ParsedEnvelope {
  readonly keyId: string;
  /** `0x03 | keyIdLength | keyId`, authenticated with the column AAD. */
  readonly header: Uint8Array;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly tag: Uint8Array;
}

/** The envelope header of `keyId`. */
export function envelopeHeader(keyId: string): Uint8Array {
  const id = encoder.encode(keyId);
  const header = new Uint8Array(2 + id.length);
  header[0] = ENVELOPE_VERSION;
  header[1] = id.length;
  header.set(id, 2);
  return header;
}

function authenticatedData(header: Uint8Array, aad: string): Uint8Array {
  const column = encoder.encode(aad);
  const data = new Uint8Array(header.length + column.length);
  data.set(header, 0);
  data.set(column, header.length);
  return data;
}

/**
 * `bytes` taken apart as an envelope, or `undefined` when they are not one:
 * the wrong version, a key id that is empty, too long or not `[A-Za-z0-9_-]`,
 * or too short to hold an IV and a tag.
 */
export function parseEnvelope(bytes: Uint8Array): ParsedEnvelope | undefined {
  if (bytes.length < 2 || bytes[0] !== ENVELOPE_VERSION) return undefined;
  const idLength = bytes[1] as number;
  if (idLength === 0 || idLength > ENCRYPTION_KEY_ID_MAX_BYTES) return undefined;
  const ivStart = 2 + idLength;
  const tagStart = bytes.length - ENVELOPE_TAG_BYTES;
  if (tagStart < ivStart + ENVELOPE_IV_BYTES) return undefined;
  const keyId = decoder.decode(bytes.subarray(2, ivStart));
  if (!KEY_ID.test(keyId)) return undefined;
  return Object.freeze({
    keyId,
    header: bytes.subarray(0, ivStart),
    iv: bytes.subarray(ivStart, ivStart + ENVELOPE_IV_BYTES),
    ciphertext: bytes.subarray(ivStart + ENVELOPE_IV_BYTES, tagStart),
    tag: bytes.subarray(tagStart),
  });
}

/** What {@link sealEnvelope} seals. */
export interface SealInput {
  readonly keyId: string;
  /** The 32-byte AES-256 key. */
  readonly key: Uint8Array;
  /** The 12-byte IV: random, or derived from the plaintext for a deterministic column. */
  readonly iv: Uint8Array;
  /** The column AAD, `<table>.<column>` unless the spec pins one. */
  readonly aad: string;
  readonly plaintext: Uint8Array;
}

/** The v3 envelope of `input.plaintext`. */
export function sealEnvelope(input: SealInput): Uint8Array {
  const header = envelopeHeader(input.keyId);
  const cipher = createCipheriv('aes-256-gcm', input.key, input.iv, {
    authTagLength: ENVELOPE_TAG_BYTES,
  });
  cipher.setAAD(authenticatedData(header, input.aad));
  const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = new Uint8Array(
    header.length + ENVELOPE_IV_BYTES + ciphertext.length + ENVELOPE_TAG_BYTES,
  );
  envelope.set(header, 0);
  envelope.set(input.iv, header.length);
  envelope.set(ciphertext, header.length + ENVELOPE_IV_BYTES);
  envelope.set(tag, header.length + ENVELOPE_IV_BYTES + ciphertext.length);
  return envelope;
}

/**
 * The plaintext of `envelope` under `key` and `aad`, or `undefined` when the
 * tag does not authenticate (another key under the same id, another AAD, or
 * changed bytes).
 */
export function openEnvelope(
  envelope: ParsedEnvelope,
  key: Uint8Array,
  aad: string,
): Uint8Array | undefined {
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.iv, {
    authTagLength: ENVELOPE_TAG_BYTES,
  });
  decipher.setAAD(authenticatedData(envelope.header, aad));
  decipher.setAuthTag(envelope.tag);
  try {
    const plaintext = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
    return new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  } catch {
    // The only failure here is the tag check; its message carries nothing,
    // and the caller decides between the plaintext fallback and an error.
    return undefined;
  }
}
