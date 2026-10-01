/**
 * The plaintext an encrypted column seals: the UTF-8 bytes of its value's
 * canonical text, the same on every dialect. A string or text is itself, a
 * JSON value its `JSON.stringify` text, an integer or bigint its decimal
 * digits, a float its shortest round-trip form, a decimal its canonical
 * digits padded to the scale.
 *
 * The value is checked exactly as the column's portable type checks it
 * (type, range, a string's length, text UTF-8 can carry, JSON depth) before
 * any SQL; an encrypted column also refuses text of more code points than
 * its `maxLength`. The checks reuse the portable codec of PostgreSQL, whose
 * stored form of these kinds is already their canonical text (a number
 * aside, which is formatted here), so the envelope never depends on the
 * dialect: SQLite stores a decimal scaled, but seals the same text.
 *
 * A plaintext column converted in place to an encrypted one holds bytes
 * `decode` reads (`schema/emit.ts` converts a kind whose stored form is
 * not its text), which is what lets `acceptPlaintext` read it. They are
 * exactly these bytes, which an equality lookup needs, except for a float
 * and a JSON value: each database spells those its own way (an exponent, a
 * `jsonb` key order), so a deterministic column of either accepts no
 * plaintext (`model/spec-validation.ts`).
 */

import { ColumnValueError } from '../model/model-error.js';
import type { EncryptionSpec } from '../model/model-spec.js';
import { portableCodec } from '../model/portable-codec.js';
import type { PortableType } from '../model/portable-type.js';

/** Converts an encrypted column's values to and from their sealed plaintext. */
export interface PlaintextCodec {
  /** The canonical text of `value` as UTF-8; throws `ColumnValueError` before any SQL. */
  encode(value: unknown): Uint8Array;
  /** The value of sealed plaintext; throws `ColumnValueError` (`invalid_stored_value`). */
  decode(bytes: Uint8Array): unknown;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The plaintext codec of a column of `type` encrypted as `encryption`. */
export function plaintextCodec(
  type: PortableType,
  encryption: EncryptionSpec,
  field: string,
): PlaintextCodec {
  const portable = portableCodec(type, 'postgres', field);
  const kind = type.kind;
  const invalidStored = (): never => {
    throw new ColumnValueError('invalid_stored_value', kind, field);
  };
  return Object.freeze({
    encode(value: unknown): Uint8Array {
      const stored = portable.encode(value as never);
      const text = typeof stored === 'string' ? stored : String(stored);
      if (encryption.maxLength !== undefined && codePoints(text) > encryption.maxLength) {
        throw new ColumnValueError('too_long', kind, field);
      }
      return encoder.encode(text);
    },
    decode(bytes: Uint8Array): unknown {
      let text: string;
      try {
        text = decoder.decode(bytes);
      } catch {
        // Not UTF-8, so no canonical text: the error names only the column.
        return invalidStored();
      }
      if (kind !== 'float') return portable.decode(text);
      const number = text.trim() === text && text !== '' ? Number(text) : Number.NaN;
      return Number.isFinite(number) ? portable.decode(number) : invalidStored();
    },
  });
}
