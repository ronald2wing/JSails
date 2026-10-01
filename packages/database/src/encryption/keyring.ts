/**
 * The encryption keyring: the ordered keys encrypted columns are sealed
 * with, read from `JSAILS_ENCRYPTION_KEYS` and nowhere else.
 *
 * The variable lists `id:key` entries separated by commas or whitespace,
 * the primary first: an id of 1-32 letters, digits, `_` or `-`, which every
 * envelope names, and a key of 32 random bytes in base64 or base64url. New
 * values are sealed under the primary; any key in the ring opens the values
 * it sealed. Rotation is additive: put the new key first, run
 * `jsails db:encrypt`, then drop the old one. There is no separate
 * deterministic key and no previous-keys variable.
 *
 * Each key is never used directly: HKDF-SHA256 derives one subkey per
 * purpose (the AES-256-GCM key, and the HMAC key a deterministic column's
 * IV is derived with), so the two uses never share key material. The
 * subkeys live in a module-private table that only the seal reaches:
 * logging, inspecting or serializing a ring shows its ids only.
 */

import { hkdfSync } from 'node:crypto';
import { inspect } from 'node:util';

import { isKeyId } from './envelope.js';
import { EncryptionErrors } from './encryption-errors.js';

/** The environment variable that holds the keyring. */
export const ENCRYPTION_KEYS_ENV = 'JSAILS_ENCRYPTION_KEYS';

const KEY_BYTES = 32;
const MAX_KEYS = 16;
const BASE64 = /^(?:[A-Za-z0-9+/]{43}|[A-Za-z0-9_-]{43})=?$/;
const CIPHER_INFO = 'jsails/encryption/v3/aes-256-gcm';
const IV_INFO = 'jsails/encryption/v3/synthetic-iv';

/** The subkeys of one ring key. */
export interface RingSubkeys {
  /** The AES-256-GCM key. */
  readonly cipher: Uint8Array;
  /** The HMAC-SHA256 key a deterministic column's IV is derived with. */
  readonly syntheticIv: Uint8Array;
}

function subkey(key: Uint8Array, info: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), info, KEY_BYTES));
}

function decodeKey(text: string): Uint8Array | undefined {
  if (!BASE64.test(text)) return undefined;
  const bytes = Buffer.from(
    text,
    text.includes('-') || text.includes('_') ? 'base64url' : 'base64',
  );
  return bytes.length === KEY_BYTES ? new Uint8Array(bytes) : undefined;
}

/** Each ring's subkeys, reachable only through {@link ringSubkeys} inside this package. */
const SUBKEYS = new WeakMap<Keyring, ReadonlyMap<string, RingSubkeys>>();

/** The ordered keys encrypted columns are sealed with; the first is the primary. */
export class Keyring {
  /** The key ids, the primary first. */
  readonly ids: readonly string[];

  private constructor(entries: readonly (readonly [string, Uint8Array])[]) {
    this.ids = Object.freeze(entries.map(([id]) => id));
    SUBKEYS.set(
      this,
      new Map(
        entries.map(([id, key]) => [
          id,
          Object.freeze({ cipher: subkey(key, CIPHER_INFO), syntheticIv: subkey(key, IV_INFO) }),
        ]),
      ),
    );
    Object.freeze(this);
  }

  /**
   * Parse a keyring from the text of `JSAILS_ENCRYPTION_KEYS`.
   *
   * @throws `column_encryption.invalid_keyring` (with the 1-based entry that
   *   is wrong, or 0 for an empty or over-long ring) for a malformed entry,
   *   a repeated id or key, no entry, or more than 16.
   */
  static parse(text: string): Keyring {
    if (typeof text !== 'string') throw new EncryptionErrors.Error('invalid_keyring', { entry: 0 });
    const tokens = text.split(/[\s,]+/).filter((token) => token !== '');
    if (tokens.length === 0 || tokens.length > MAX_KEYS) {
      throw new EncryptionErrors.Error('invalid_keyring', { entry: 0 });
    }
    const entries: (readonly [string, Uint8Array])[] = [];
    const seenKeys = new Set<string>();
    tokens.forEach((token, index) => {
      const separator = token.indexOf(':');
      const id = token.slice(0, separator);
      const key = separator === -1 ? undefined : decodeKey(token.slice(separator + 1));
      const fingerprint = key === undefined ? '' : Buffer.from(key).toString('hex');
      if (
        key === undefined ||
        !isKeyId(id) ||
        entries.some(([seen]) => seen === id) ||
        seenKeys.has(fingerprint)
      ) {
        throw new EncryptionErrors.Error('invalid_keyring', { entry: index + 1 });
      }
      seenKeys.add(fingerprint);
      entries.push([id, key]);
    });
    return new Keyring(entries);
  }

  /** The id new values are sealed under. */
  get primaryId(): string {
    return this.ids[0] as string;
  }

  /** Whether the ring holds the key `id`. */
  has(id: string): boolean {
    return this.ids.includes(id);
  }

  /** What `JSON.stringify` and logging see: the ids only. */
  toJSON(): { readonly ids: readonly string[] } {
    return { ids: this.ids };
  }
}

// What `util.inspect` (and so `console.log`) shows: the ids only. Defined
// off the class body, since a declaration cannot name `inspect.custom`.
Object.defineProperty(Keyring.prototype, inspect.custom, {
  value(this: Keyring): string {
    return `Keyring { ids: [${this.ids.join(', ')}] }`;
  },
});

/**
 * The subkeys of `ring`'s key `id`, or `undefined` when the ring lacks it
 * or `ring` is not a keyring this package parsed. Package-internal: the
 * barrel does not export it, so key material leaves a ring only into a seal.
 */
export function ringSubkeys(ring: Keyring, id: string): RingSubkeys | undefined {
  return SUBKEYS.get(ring)?.get(id);
}

/** Whether `value` is a keyring this package parsed. */
export function isKeyring(value: unknown): value is Keyring {
  return typeof value === 'object' && value !== null && SUBKEYS.has(value as Keyring);
}

/**
 * The keyring of `env`'s `JSAILS_ENCRYPTION_KEYS`, or `undefined` when it is
 * unset or blank.
 *
 * @throws `column_encryption.invalid_keyring` for a malformed value.
 */
export function keyringFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Keyring | undefined {
  const text = env[ENCRYPTION_KEYS_ENV];
  if (text === undefined || text.trim() === '') return undefined;
  return Keyring.parse(text);
}
