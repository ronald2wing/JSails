/**
 * The keyring's seal layer, without a database: every encryptable kind
 * round-trips, the envelope is the same on every dialect, random and
 * deterministic modes, the `maxLength` limit in code points before any SQL,
 * equality lookups across every ring key (and the raw plaintext when the
 * column accepts it), the plaintext fallback, and the failures that stay
 * closed: plaintext without `acceptPlaintext`, an unknown key, another AAD.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  decodeColumn,
  encodeColumn,
  modelCodecs,
  type CodecColumn,
} from '../../src/codec/index.js';
import type { Dialect } from '../../src/engine/index.js';
import { EncryptionErrors, Keyring, parseEnvelope } from '../../src/encryption/index.js';
import { keyringSeal } from '../../src/encryption/seal.js';
import {
  ColumnValueError,
  column,
  defineTable,
  type ColumnSpec,
  type EncryptionSpec,
} from '../../src/model/index.js';
import { compileWhere } from '../../src/statement/index.js';

const key = (fill: number): string => Buffer.alloc(32, fill).toString('base64');
const RING_A = Keyring.parse(`a:${key(1)}`);
const RING_BA = Keyring.parse(`b:${key(2)}, a:${key(1)}`);
const RING_B = Keyring.parse(`b:${key(2)}`);
const DIALECTS: readonly Dialect[] = ['sqlite', 'postgres', 'mariadb'];

let tables = 0;
function sealedColumn(
  type: ColumnSpec,
  ring: Keyring,
  dialect: Dialect = 'sqlite',
  table = `sl_t${(tables += 1)}`,
): CodecColumn {
  const Table = defineTable({ table, columns: { value: type } });
  return modelCodecs(Table, dialect, { seal: keyringSeal(ring) }).property('value') as CodecColumn;
}

const valueError = (code: string) => (error: unknown) =>
  error instanceof ColumnValueError && error.code === code;
const encryptionError = (code: 'decryption_failed' | 'unknown_key') => (error: unknown) =>
  EncryptionErrors.is(error, code);

function encrypted(
  mode: EncryptionSpec['mode'],
  extra: Omit<EncryptionSpec, 'mode'> = {},
): { encrypted: EncryptionSpec } {
  const encryption: EncryptionSpec = { mode, ...extra };
  return { encrypted: encryption };
}

describe('the seal layer', () => {
  it('round-trips every encryptable kind, identically on every dialect', () => {
    const cases: [ColumnSpec, unknown][] = [
      [column.string(20, encrypted('random')), 'héllo \u{1F600}'],
      [column.text(encrypted('random')), 'a\nlong text'],
      [column.json(encrypted('random')), { a: [1, 'two', null] }],
      [column.integer(encrypted('random')), -2147483648],
      [column.bigint(encrypted('random')), -9223372036854775808n],
      [column.float(encrypted('random')), -1.5e-300],
      [column.decimal(12, 2, encrypted('random')), '-1234567890.50'],
    ];
    for (const [type, value] of cases) {
      const plaintexts = new Set<string>();
      for (const dialect of DIALECTS) {
        const codec = sealedColumn(type, RING_A, dialect, 'sl_same');
        const stored = encodeColumn(codec, value);
        assert.ok(stored instanceof Uint8Array);
        assert.deepEqual(decodeColumn(codec, Buffer.from(stored)), value);
        plaintexts.add(String(decodeColumn(codec, stored)));
      }
      assert.equal(plaintexts.size, 1);
    }
  });

  it('seals random values to fresh bytes and deterministic ones to the same bytes', () => {
    const random = sealedColumn(column.string(20, encrypted('random')), RING_A);
    assert.notDeepEqual(encodeColumn(random, 'x'), encodeColumn(random, 'x'));
    assert.equal(random.codec.queryable, 'none');
    const deterministic = sealedColumn(column.string(20, encrypted('deterministic')), RING_A);
    assert.deepEqual(encodeColumn(deterministic, 'x'), encodeColumn(deterministic, 'x'));
    assert.notDeepEqual(encodeColumn(deterministic, 'x'), encodeColumn(deterministic, 'y'));
    assert.equal(deterministic.codec.queryable, 'equality');
  });

  it('counts maxLength in code points and refuses one more before any SQL', () => {
    const codec = sealedColumn(column.text(encrypted('random', { maxLength: 3 })), RING_A);
    const stored = encodeColumn(codec, '\u{1F600}\u{1F600}\u{1F600}');
    assert.equal(decodeColumn(codec, stored), '\u{1F600}\u{1F600}\u{1F600}');
    assert.throws(() => encodeColumn(codec, '\u{1F600}'.repeat(4)), valueError('too_long'));
    const bounded = sealedColumn(column.string(2, encrypted('random')), RING_A);
    assert.throws(() => encodeColumn(bounded, 'abc'), valueError('too_long'));
    assert.throws(() => encodeColumn(bounded, 7), valueError('invalid_value'));
  });

  it('seals under the primary and looks a value up under every ring key', () => {
    const before = sealedColumn(
      column.string(30, encrypted('deterministic')),
      RING_A,
      'sqlite',
      'sl_rot',
    );
    const during = sealedColumn(
      column.string(30, encrypted('deterministic')),
      RING_BA,
      'sqlite',
      'sl_rot',
    );
    const underA = encodeColumn(before, 'alice') as Uint8Array;
    const underB = encodeColumn(during, 'alice') as Uint8Array;
    assert.equal(parseEnvelope(underB)?.keyId, 'b');
    const forms = during.codec.encodeForLookup?.('alice') ?? [];
    assert.deepEqual(forms, [underB, underA]);
    assert.equal(decodeColumn(during, underA), 'alice');
    const after = sealedColumn(
      column.string(30, encrypted('deterministic')),
      RING_B,
      'sqlite',
      'sl_rot',
    );
    assert.equal(decodeColumn(after, underB), 'alice');
    assert.throws(() => decodeColumn(after, underA), encryptionError('unknown_key'));
  });

  it('compiles an equality lookup to every stored form', () => {
    const Table = defineTable({
      table: 'sl_lookup',
      columns: {
        email: column.string(50, encrypted('deterministic', { acceptPlaintext: true })),
      },
    });
    const codecs = modelCodecs(Table, 'postgres', { seal: keyringSeal(RING_BA) });
    const where = compileWhere(codecs, { email: 'alice' });
    assert.ok(where.op === 'in');
    assert.equal(where.op === 'in' ? where.values.length : 0, 3);
    const raw = where.op === 'in' ? where.values[2] : undefined;
    assert.equal(new TextDecoder().decode(raw as Uint8Array), 'alice');
  });

  it('reads plaintext only from a column that accepts it', () => {
    const plain = new TextEncoder().encode('alice');
    const strict = sealedColumn(column.string(30, encrypted('random')), RING_A);
    assert.throws(() => decodeColumn(strict, plain), encryptionError('decryption_failed'));
    assert.throws(() => decodeColumn(strict, 'alice'), encryptionError('decryption_failed'));
    const accepting = sealedColumn(
      column.string(30, encrypted('random', { acceptPlaintext: true })),
      RING_A,
    );
    assert.equal(decodeColumn(accepting, plain), 'alice');
    assert.equal(decodeColumn(accepting, 'alice'), 'alice');
    const number = sealedColumn(
      column.integer(encrypted('random', { acceptPlaintext: true })),
      RING_A,
    );
    assert.equal(decodeColumn(number, new TextEncoder().encode('42')), 42);
    assert.throws(
      () => decodeColumn(number, new TextEncoder().encode('forty-two')),
      encryptionError('decryption_failed'),
    );
    assert.throws(
      () => decodeColumn(accepting, Uint8Array.of(0xff, 0xfe)),
      encryptionError('decryption_failed'),
    );
  });

  it('fails closed on another AAD, and reads under a pinned one', () => {
    const users = sealedColumn(
      column.string(30, encrypted('random')),
      RING_A,
      'sqlite',
      'sl_users',
    );
    const sealed = encodeColumn(users, 'alice');
    const renamed = sealedColumn(
      column.string(30, encrypted('random')),
      RING_A,
      'sqlite',
      'sl_people',
    );
    assert.throws(() => decodeColumn(renamed, sealed), encryptionError('decryption_failed'));
    const pinned = sealedColumn(
      column.string(30, encrypted('random', { aad: 'sl_users.value' })),
      RING_A,
      'sqlite',
      'sl_people2',
    );
    assert.equal(decodeColumn(pinned, sealed), 'alice');
  });
});
