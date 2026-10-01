---
title: Encryption
order: 26
section: Reference
---

# Encryption

Encryption is declared on a column, and every write path seals it
([below](#encrypted-columns)). The symmetric encrypter under `jsails/encryption`
is a separate primitive, for values that are not model columns
([The encrypter](#the-encrypter)).

The `jsails/encryption` subpath is a symmetric **AES-256-GCM**
encrypter built on `node:crypto` — no new dependency. It is server-only and must
never enter the browser-safe `jsails/api`/`jsails/client` graphs.

## Encrypted columns

The data layer encrypts a column as part of its type: an
encrypted column is stored as binary holding a sealed envelope, and every
write path (record saves, set writes, inserts, the data handle)
seals it through the column codec. There is no hook to forget and no
plaintext mode: a column that cannot be sealed refuses the write.

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Member extends ApplicationRecord {
  static readonly model = {
    columns: {
      email: column.text({ encrypted: { mode: 'deterministic', maxLength: 254 } }),
      notes: column.text({ encrypted: { mode: 'random' } }),
    },
    indexes: [{ columns: ['email'], unique: true }],
  } satisfies ModelOptions<Member>;

  declare id: number;
  declare email: string;
  declare notes: string | null;
}
```

`encrypted` takes `{ mode, maxLength?, acceptPlaintext?, aad? }` on a
string, text, json, integer, bigint, float or decimal column:

- `mode: 'random'` seals every write under a fresh IV. The column can be
  read and written, never filtered on.
- `mode: 'deterministic'` derives the IV from the value, so equal values
  seal to equal bytes: the column supports equality and `IN` filters and
  can carry a unique index, at the accepted cost of revealing which rows
  hold equal values. It must be bounded (a string's length, or
  `maxLength`), and its envelope must fit an index key on every driver
  (2704 bytes, so at most 660 code points).
- `maxLength` bounds a string, text or json value in **code points**; a
  string column is already bounded by its length, and `maxLength` may only
  lower it. The column is sized for four bytes per code point plus the
  envelope (`varbinary` on MariaDB, `bytea` on PostgreSQL, `blob` on
  SQLite), so any value of that many code points fits. A value over the
  bound fails with `too_long`, and a value of the wrong type with
  `invalid_value`, before any SQL is sent.
- `aad` pins the additional authenticated data (below).
- `acceptPlaintext: true` is the migration mode (below).

The plaintext sealed is the value's canonical text, the same on every
driver, so a database dumped from one driver and loaded into another
still opens.

### The keyring

The keys come from one variable, `JSAILS_ENCRYPTION_KEYS`, and nowhere
else: a comma- or whitespace-separated list of `id:key` entries, where the
id is 1 to 32 characters of `A-Z a-z 0-9 _ -` and the key is 32 random
bytes in base64 or base64url. The first entry is the **primary**: every new
value is sealed under it. The others only open values sealed earlier. At
most 16 entries; a repeated id or key, or any malformed entry, fails with
`column_encryption.invalid_keyring`, naming the entry's position and
nothing else.

```sh
# A new key
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"

JSAILS_ENCRYPTION_KEYS="k2:BASE64KEY2,k1:BASE64KEY1"
```

The `database()` plugin reads the variable; a data source built by hand
takes `keyring: Keyring.parse(text)` (or `keyringFromEnv(process.env)`).
A `Keyring` shows only its ids when printed or serialized. Each key is
expanded with HKDF-SHA256 into a cipher key and a separate key for the
deterministic IV, so a deterministic column needs no key of its own.

A model with encrypted columns and no keyring fails with
`column_encryption.missing_keyring` (and `codec.missing_seal` from the
codecs) in every environment.

### The envelope

A stored value is a version 3 envelope:

```text
0x03 | keyIdLength (1 byte) | keyId | iv (12 bytes) | ciphertext | tag (16 bytes)
```

sealed with AES-256-GCM under the subkey of `keyId`. The authenticated data
is the envelope header followed by the column's AAD, `<table>.<column>` by
default, so a value copied into another column, or under another key id,
fails to open. Reading a value that is not an envelope the ring opens fails
with `column_encryption.decryption_failed`; one sealed under a key id the
ring does not hold fails with `column_encryption.unknown_key`. Neither
names the value.

### Rotating a key

1. Add the new key after the primary, `JSAILS_ENCRYPTION_KEYS="k1:…,k2:…"`,
   and deploy, so every process can open values sealed under `k2`. (Skip
   this when no old process runs beside a new one.)
2. Put the new key first: `JSAILS_ENCRYPTION_KEYS="k2:…,k1:…"`, and deploy.
   New writes seal under `k2`; values under `k1` still open, and a
   deterministic filter matches both (it compares against the value sealed
   under every key in the ring).
3. Run `jsails db:encrypt`. It reseals every value that is not under the
   primary, in primary-key batches, each a transaction that also saves a
   cursor, so an interrupted run resumes. A row a concurrent write changed
   is never overwritten, and is looked at again. It reseals what the
   envelope holds, below the column's data contract and enum, so a value
   they would no longer accept rotates unchanged. When a whole pass finds
   nothing left it records the column complete under `k2` and forgets that
   `k1` sealed it.
4. Remove `k1` from the variable.

A unique index compares stored bytes, and a deterministic value has one form
per key. While the ring holds several keys (or the column accepts
plaintext), a write to a unique index with such a column first brings the
stored copies of its values to the primary's form, in the write's
transaction, so the index refuses a duplicate as it does with one key. Such
writes to one column wait for each other until their transaction commits,
so remove the old key once step 3 is done. A process whose ring lacks a key
cannot see that key's form: if one let a value in twice, `db:encrypt` stops
with `column_encryption.duplicate_values`, and a filter on the value finds
both rows.

### Encrypting an existing column

1. Redeclare the plaintext column with `encrypted: { mode, acceptPlaintext:
   true }`, keeping its type, and run `jsails db:push`: the column becomes
   binary and keeps each value's text. Reads fall back to the stored bytes as
   plaintext when they are not an envelope, and a deterministic filter also
   matches the plaintext, so the application works throughout the migration.
   A deterministic `json` or `float` column cannot accept plaintext (the
   databases spell those values in several ways): encrypt it `random`, or
   copy it into a new column.

   The change of type needs its `--approve <digest>`, and only one release can
   use the column: the previous one reads text, the new one bytes. A
   [`--release` push](/docs/migrations#deploying-with-phases) therefore holds it
   back and exits 3. Stop the previous release for it, or add a new encrypted
   column beside the old one and copy the values in the application.
2. Run `jsails db:encrypt`.
3. Remove `acceptPlaintext`. A value that is not an envelope now fails
   closed with `decryption_failed`, never read as plaintext.

`db:encrypt [--model <name>]… [--batch-size <rows>] [--json]` runs on a
`defineSchemaConfig()` database config (see [CLI](/docs/cli)), with the
keyring of `JSAILS_ENCRYPTION_KEYS`; in code it is `encryptColumns(dataSource,
{ models, batchSize })`. It writes no change records and runs no hooks: the
application values do not change.

### Renaming an encrypted table or column

The default AAD names the table and column, so a value sealed under one
name does not open under another. The schema push records the AAD each
encrypted column was sealed under, and `db:diff`/`db:push` refuse a
declaration whose AAD differs from the recorded one, or a sealed column that
holds values and has no record (a rename made outside the push), with
`column_encryption.aad_changed`. Pin the old AAD to rename:

```ts
import { column } from '@jsails/database/model';

export const secret = column.string(60, {
  encrypted: { mode: 'random', aad: 'vaults.secret' },
});
```

### The boot check

The `database()` plugin's `database.encryption` unit runs
`verifyEncryption` when the process starts, in every role. It first records
the primary key id as in use for each encrypted column, then fails the boot
outside development and test when:

- a key id recorded as in use is missing from the ring
  (`column_encryption.key_not_in_ring`);
- a column without `acceptPlaintext` has no completion record: a column the
  push created is complete, and so is one `db:encrypt` finished
  (`column_encryption.backfill_incomplete`).

In development and test each problem is a process warning and the unit's
readiness probe fails. A column that still accepts plaintext after its
backfill completed is a warning in every environment.

## The encrypter

For values that are not model columns: tokens, files, settings.

`new AesEncrypter({ key, previousKeys? })` builds an inert adapter with
`encrypt(plaintext, { aad? })` and `decrypt(token, { aad? })`. Construction
validates keys eagerly and performs no crypto until a method is called.

`Encrypter` is an interface, and `AesEncrypter` is the framework's
implementation; a plugin that requires `encryptionToken` accepts any object
with `encrypt` and `decrypt`.

```ts
import { AesEncrypter } from 'jsails/encryption';

const encrypter = new AesEncrypter({ key: process.env.APP_ENCRYPTION_KEY! });

const token = encrypter.encrypt('secret message');
const plaintext = encrypter.decrypt(token); // => 'secret message'
```

The primitive takes the key explicitly — it reads no environment variable — so a
call site that constructs one must name its key.

### Envelope

The ciphertext envelope is `v1.<iv>.<tag>.<ciphertext>`, each part base64url
(no padding). The `v1` version tag is mandatory so a future format is rejected
with `unsupported_version` rather than misparsed. The IV is 12 random bytes per
`encrypt` call (GCM-recommended) and the tag is 16 bytes. An encrypted column
has an envelope format of its own.

### Key model

- A `string` key is a high-entropy secret of at least 32 bytes from which a
  32-byte AES key is derived with **HKDF-SHA256** (a fixed domain-separation
  salt; the input is a secret, not a password).
- A `Uint8Array` key is used verbatim and must be exactly 32 bytes.

Truncation is deliberately avoided: two secrets sharing a 32-byte prefix must
not collide.

### Key rotation

`previousKeys` is **decrypt-only**. `encrypt` always uses `key`, while `decrypt`
tries `key` first, then each `previousKeys` entry in order, returning the first
that authenticates. The key is never stored in the envelope, so rotation needs
no format change.

```ts
import { AesEncrypter } from 'jsails/encryption';

const encrypter = new AesEncrypter({
  key: currentKey,
  previousKeys: [oldKey], // still decrypts old ciphertext; never encrypts
});
```

### AAD

An optional `aad` string is bound into the GCM tag; a mismatch (or a
missing/extra `aad`) fails authentication with `decryption_failed`.

### Errors

Every failure is a value-free `EncryptionError` with one of the codes
`invalid_key`, `invalid_options`, `invalid_token`, `decryption_failed`, or
`unsupported_version`. Errors never echo the key, plaintext, ciphertext, token,
or AAD. A wrong key or tampered ciphertext yields `decryption_failed` and never
partial plaintext.

## The plugin

`encryptionPlugin()` provides an `Encrypter` under the typed `encryptionToken`
service token. It takes no options: a key never sits in config. Instead it
declares two variables, and the host reads and checks them before any setup
runs:

| Variable | Rule |
| --- | --- |
| `JSAILS_ENCRYPTION_KEY` | Required secret, at least 32 characters; tooling may generate it. |
| `JSAILS_ENCRYPTION_PREVIOUS_KEYS` | Optional, comma-separated decrypt-only keys for rotation. |

A missing or short key fails the boot with `config.invalid_env`, naming the
variable and never its value; a key the `AesEncrypter` refuses throws its
value-free `EncryptionError` from setup.

```ts
import { encryptionPlugin, encryptionToken } from 'jsails/encryption';
import { definePlugin } from 'jsails/kernel';

export const encryption = encryptionPlugin();

export const sealer = definePlugin({
  name: 'sealer',
  requires: [encryptionToken],
  setup({ services }) {
    const encrypter = services.get(encryptionToken);
    encrypter.encrypt('first value');
  },
});
```

There is **no global secret** fallback in `AesEncrypter` itself. These
variables have nothing to do with `JSAILS_ENCRYPTION_KEYS`, the keyring of
encrypted columns.

## Next steps

- [Services & Utilities](/docs/services) — the cluster of small focused services.
- [Conventions](/docs/conventions) — the declarative model DSL and bare names.
