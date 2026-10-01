/**
 * Envelope v3 and the keyring: known-answer vectors computed independently
 * (Python `cryptography`: AES-256-GCM, HKDF-SHA256, HMAC-SHA256) for the raw
 * envelope layout and for a deterministic seal through a parsed keyring,
 * parsing that refuses every malformed envelope, and the keyring's parsing
 * rules.
 */

import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'node:test';

import { column, defineTable } from '../../src/model/index.js';
import {
  encodeColumn,
  decodeColumn,
  modelCodecs,
  type CodecColumn,
} from '../../src/codec/index.js';
import {
  ENCRYPTION_KEYS_ENV,
  EncryptionErrors,
  Keyring,
  keyringFromEnv,
  parseEnvelope,
} from '../../src/encryption/index.js';
import { openEnvelope, sealEnvelope } from '../../src/encryption/envelope.js';
import { keyringSeal } from '../../src/encryption/seal.js';

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const IV = Uint8Array.from({ length: 12 }, (_, index) => index);
const RING_TEXT = 'k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'hex'));

describe('envelope v3', () => {
  it('matches the known-answer vectors', () => {
    const sealed = sealEnvelope({
      keyId: 'k1',
      key: KEY,
      iv: IV,
      aad: 'users.email',
      plaintext: new TextEncoder().encode('hello'),
    });
    assert.equal(
      hex(sealed),
      '03026b31000102030405060708090a0b2f67ba77aa23994ffa95637486cc41e3358e71d2cb',
    );
    const empty = sealEnvelope({
      keyId: 'k1',
      key: KEY,
      iv: IV,
      aad: 'users.email',
      plaintext: new Uint8Array(0),
    });
    assert.equal(hex(empty), '03026b31000102030405060708090a0ba56d2b359428d9608ac527627c5e287b');
  });

  it('opens only under the same key and AAD', () => {
    const sealed = sealEnvelope({
      keyId: 'k1',
      key: KEY,
      iv: IV,
      aad: 'users.email',
      plaintext: new TextEncoder().encode('hello'),
    });
    const parsed = parseEnvelope(sealed);
    assert.ok(parsed !== undefined);
    assert.equal(parsed.keyId, 'k1');
    assert.equal(new TextDecoder().decode(openEnvelope(parsed, KEY, 'users.email')), 'hello');
    assert.equal(openEnvelope(parsed, KEY, 'people.email'), undefined);
    assert.equal(openEnvelope(parsed, new Uint8Array(32), 'users.email'), undefined);
    const swapped = Uint8Array.from(sealed);
    swapped[3] = 0x32; // the key id 'k1' becomes 'k2': the header is authenticated
    const reparsed = parseEnvelope(swapped);
    assert.ok(reparsed !== undefined);
    assert.equal(openEnvelope(reparsed, KEY, 'users.email'), undefined);
  });

  it('refuses bytes that are not an envelope', () => {
    const valid = bytes('03026b31000102030405060708090a0ba56d2b359428d9608ac527627c5e287b');
    assert.ok(parseEnvelope(valid) !== undefined);
    for (const malformed of [
      new Uint8Array(0),
      Uint8Array.of(0x03),
      Uint8Array.of(0x02, ...valid.subarray(1)), // another version
      Uint8Array.of(0x03, 0x00, ...valid.subarray(2)), // empty key id
      Uint8Array.of(0x03, 33, ...valid.subarray(2)), // key id over 32 bytes
      valid.subarray(0, valid.length - 1), // too short for IV and tag
      Uint8Array.of(0x03, 0x02, 0x6b, 0x2e, ...valid.subarray(4)), // 'k.' is no key id
      new TextEncoder().encode('alice@example.com'),
    ]) {
      assert.equal(parseEnvelope(malformed), undefined);
    }
  });
});

describe('the keyring', () => {
  it('parses `id:key` entries, primary first, and shows only ids', () => {
    const key2 = Buffer.alloc(32, 9).toString('base64url');
    const ring = Keyring.parse(` k2:${key2},\n ${RING_TEXT} `);
    assert.deepEqual(ring.ids, ['k2', 'k1']);
    assert.equal(ring.primaryId, 'k2');
    assert.ok(ring.has('k1') && !ring.has('k3'));
    assert.equal(JSON.stringify(ring), '{"ids":["k2","k1"]}');
    assert.equal(inspect(ring), 'Keyring { ids: [k2, k1] }');
    assert.ok(!inspect(ring).includes(key2) && !JSON.stringify(ring).includes(key2));
  });

  it('refuses a malformed ring, naming only the entry', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    const cases: [string, number][] = [
      ['', 0],
      [' , ', 0],
      ['k1', 1],
      [`:${key}`, 1],
      [`k.1:${key}`, 1],
      [`${'k'.repeat(33)}:${key}`, 1],
      [`k1:${Buffer.alloc(31).toString('base64')}`, 1],
      [`k1:${key.slice(0, 20)}`, 1],
      [`k1:${key},k1:${Buffer.alloc(32, 2).toString('base64')}`, 2],
      [`k1:${key},k2:${key}`, 2],
      [
        Array.from(
          { length: 17 },
          (_, index) => `k${index}:${Buffer.alloc(32, index).toString('base64')}`,
        ).join(','),
        0,
      ],
    ];
    for (const [text, entry] of cases) {
      assert.throws(
        () => Keyring.parse(text),
        (error: unknown) =>
          EncryptionErrors.is(error, 'invalid_keyring') &&
          error.context.entry === entry &&
          !error.message.includes(key),
      );
    }
  });

  it('reads JSAILS_ENCRYPTION_KEYS, unset and blank as none', () => {
    assert.equal(ENCRYPTION_KEYS_ENV, 'JSAILS_ENCRYPTION_KEYS');
    assert.equal(keyringFromEnv({}), undefined);
    assert.equal(keyringFromEnv({ JSAILS_ENCRYPTION_KEYS: '  ' }), undefined);
    assert.deepEqual(keyringFromEnv({ JSAILS_ENCRYPTION_KEYS: RING_TEXT })?.ids, ['k1']);
  });

  it('seals deterministically to the known-answer vectors through HKDF subkeys', () => {
    const Users = defineTable({
      table: 'users',
      columns: { email: column.string(254, { encrypted: { mode: 'deterministic' } }) },
    });
    const People = defineTable({
      table: 'people',
      columns: { email: column.string(254, { encrypted: { mode: 'deterministic' } }) },
    });
    const seal = keyringSeal(Keyring.parse(RING_TEXT));
    const users = modelCodecs(Users, 'postgres', { seal }).property('email') as CodecColumn;
    const people = modelCodecs(People, 'sqlite', { seal }).property('email') as CodecColumn;
    const alice =
      '03026b318f1dd7733edc6821a0d839385dbda205ffe56c053b268187a9b21757157109be5cbb948f88a4d246e60ee5ca20';
    assert.equal(hex(encodeColumn(users, 'alice@example.com') as Uint8Array), alice);
    assert.equal(
      hex(encodeColumn(users, 'bob@example.com') as Uint8Array),
      '03026b31e57f09a73db3d69957ac60a3acbef1262d35bfcac03b5428415e41cf377ad77b33274e4eaf95d22b0dcbdf',
    );
    assert.equal(
      hex(encodeColumn(people, 'alice@example.com') as Uint8Array),
      '03026b312fbb471fbca895846e7f689574c274749e8f0e0d01e6a58844c3cd64ab3548bd8311972a64df90ae338f6dfaea',
    );
    assert.equal(decodeColumn(users, Buffer.from(bytes(alice))), 'alice@example.com');
  });
});
