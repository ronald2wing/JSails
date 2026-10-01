/**
 * Encrypted columns on the run's driver (SQLite in the default suite,
 * MariaDB and PostgreSQL in the database suite's legs):
 *
 * - `maxLength` counts code points: a value of that many four-byte code
 *   points is stored and read back, one more is refused before any SQL;
 * - a deterministic column bounded to 254 code points carries a unique
 *   index (MariaDB's key limit included), which refuses a duplicate, and
 *   equality finds a row;
 * - rotation: with key A primary, then B before A, lookups find the rows
 *   sealed under A; `encryptColumns` leaves no A envelope and prunes A's
 *   in-use record; with A removed every read succeeds, while removing A
 *   before the backfill fails the boot check;
 * - migration: a plaintext column redeclared as encrypted with
 *   `acceptPlaintext` keeps its bytes, a lookup finds a row still in
 *   plaintext while the backfill is interrupted (by a value that is neither
 *   an envelope nor valid plaintext), the backfill resumes from its cursor,
 *   and once complete the boot check warns about `acceptPlaintext` and the
 *   sealed declaration passes it;
 * - every kind a database stores in a form of its own (a decimal, a bigint, a
 *   float, JSON) keeps its value and its equality through that migration;
 * - a unique index refuses a value already stored under another key or as
 *   plaintext, for every write that could let it in (an insert, a set write,
 *   an update of any column of the index), and from two processes with
 *   different primaries at once; a duplicate a process without every key let
 *   in stops the backfill by name;
 * - the backfill reseals what an envelope holds, whatever the column's data
 *   contract and enum have become;
 * - a push that fails after it encrypted a column can be run again, and a
 *   table the server refused leaves no record;
 * - a release push holds back a plaintext column turning encrypted, says the
 *   declared code cannot serve, and leaves the values to the push that
 *   converts them; a column whose drop it holds back keeps its records, so
 *   the previous release can be declared again, and loses them with the drop;
 * - a sealed column fails closed on plaintext written behind its back;
 * - a table renamed out of band is refused by the schema diff unless the
 *   old AAD is pinned, and reads under the pinned AAD.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  createQueryLedger,
  isDatabaseError,
  withQueryLedger,
  type Conn,
  type DatabaseConfig,
} from '../../../src/engine/index.js';
import {
  recordBeforeApply,
  withdrawRecords,
} from '../../../src/encryption/encryption-continuity.js';
import {
  columnRecords,
  readEncryptionLedger,
  type ColumnRecords,
} from '../../../src/encryption/encryption-ledger.js';
import {
  encryptColumns,
  EncryptionErrors,
  Keyring,
  parseEnvelope,
  verifyEncryption,
} from '../../../src/encryption/index.js';
import { ColumnValueError, defineTable, type ModelTarget } from '../../../src/model/index.js';
import { JsailsDataSource } from '../../../src/record/index.js';
import { declaredTables } from '../../../src/schema/declared-tables.js';
import { diffSchema, introspect, pushSchema, type PushReport } from '../../../src/schema/index.js';
import { forEachDriver, lastInFirstOut, type MatrixLifecycle } from '../../../src/testing/index.js';
import { transaction } from '../../../src/transaction/index.js';
import { unguarded } from '../../../src/unguarded/index.js';
import { matrixEngineConfig } from '../engine/fixtures/matrix-engine.js';
import {
  Account,
  ChangedProfile,
  Contact,
  IndexedContact,
  LabelledContact,
  LoosenedReading,
  Member,
  MigratingContact,
  MigratingMember,
  MigratingReading,
  OtherAccount,
  PinnedVault,
  PlainMember,
  Profile,
  Reading,
  RenamedVault,
  SealedContact,
  SealedReading,
  Vault,
} from './fixtures/encryption-models.js';

const key = (fill: number): string => Buffer.alloc(32, fill).toString('base64');
const RING_A = Keyring.parse(`a:${key(1)}`);
const RING_AB = Keyring.parse(`a:${key(1)},b:${key(2)}`);
const RING_BA = Keyring.parse(`b:${key(2)},a:${key(1)}`);
const RING_B = Keyring.parse(`b:${key(2)}`);

const duplicate = (error: unknown): boolean => isDatabaseError(error, 'unique_violation');

interface Database {
  readonly config: DatabaseConfig;
  /** Open a data source; `lifecycle` closes it if the test does not. */
  open(models: readonly ModelTarget[], keyring?: Keyring): JsailsDataSource;
  push(models: readonly ModelTarget[]): Promise<unknown>;
  /** The push a deploy runs before the new release serves. */
  release(models: readonly ModelTarget[], approve?: readonly string[]): Promise<PushReport>;
}

async function freshDatabase(lifecycle: MatrixLifecycle): Promise<Database> {
  const ordered = lastInFirstOut(lifecycle);
  const config = await matrixEngineConfig(ordered);
  return {
    config,
    open(models, keyring) {
      const dataSource = new JsailsDataSource({
        config,
        models,
        ...(keyring === undefined ? {} : { keyring }),
      });
      ordered.after(() => dataSource.close());
      return dataSource;
    },
    push: (models) =>
      pushSchema({ config, models }, { approve: 'all', environment: 'development' }),
    release: (models, approve = []) =>
      pushSchema({ config, models }, { phases: 'release', approve }),
  };
}

async function withConn<T>(
  dataSource: JsailsDataSource,
  fn: (conn: Conn) => Promise<T>,
): Promise<T> {
  const conn = await unguarded(dataSource).lease();
  try {
    return await fn(conn);
  } finally {
    await conn.release();
  }
}

/** The key id of every non-null raw value of `column`, `plaintext` for a non-envelope. */
function storedKeys(
  dataSource: JsailsDataSource,
  table: string,
  column: string,
): Promise<string[]> {
  return withConn(dataSource, async (conn) => {
    const { rows } = await conn.query(
      `SELECT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL ORDER BY id`,
    );
    return rows.map((row) => {
      const value = row.v;
      return value instanceof Uint8Array
        ? (parseEnvelope(value)?.keyId ?? 'plaintext')
        : 'plaintext';
    });
  });
}

/** The encryption records of one column in the schema ledger. */
function recordsOf(dataSource: JsailsDataSource, location: string): Promise<ColumnRecords> {
  return withConn(dataSource, async (conn) =>
    columnRecords(await readEncryptionLedger(conn, dataSource.dialect), location),
  );
}

void forEachDriver('encrypted columns', () => {
  it('counts maxLength in code points and refuses one more before any SQL', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Member]);
    database.open([Member], RING_A);
    const longest = '\u{1F600}'.repeat(254);
    const member = await Member.create({ email: longest });
    assert.equal((await Member.find(member.id)).email, longest);
    const ledger = createQueryLedger({ detail: true });
    await assert.rejects(
      withQueryLedger(ledger, () => Member.create({ email: `${longest}\u{1F600}` })),
      (error: unknown) => error instanceof ColumnValueError && error.code === 'too_long',
    );
    assert.deepEqual(
      ledger.records.filter((record) => record.origin !== 'engine').map((record) => record.sql),
      [],
    );
  });

  it('indexes a bounded deterministic column uniquely and finds a row by it', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Member]);
    const dataSource = database.open([Member], RING_A);
    const live = await withConn(dataSource, (conn) =>
      introspect(conn, dataSource.dialect, ['enc_members']),
    );
    const index = live.tables[0]?.indexes.find((entry) => entry.columns.includes('email'));
    assert.equal(index?.unique, true);
    await Member.create({ email: 'ada@example.com', note: 'first' });
    await Member.create({ email: 'grace@example.com' });
    await assert.rejects(Member.create({ email: 'ada@example.com' }));
    const found = await Member.where({ email: 'ada@example.com' }).getMany();
    assert.deepEqual(
      found.map((row) => row.note),
      ['first'],
    );
  });

  it('rotates from key A to key B and backfills every A envelope away', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Member]);
    const first = database.open([Member], RING_A);
    await verifyEncryption(first);
    await Member.create({ email: 'ada@example.com', note: 'one' });
    await Member.create({ email: 'grace@example.com' });
    await first.close();

    const early = database.open([Member], RING_B);
    await assert.rejects(verifyEncryption(early), (error: unknown) =>
      EncryptionErrors.is(error, 'key_not_in_ring'),
    );
    await early.close();

    const during = database.open([Member], RING_BA);
    await verifyEncryption(during);
    assert.equal(await Member.where({ email: 'ada@example.com' }).count(), 1);
    await Member.create({ email: 'edsger@example.com', note: 'three' });
    assert.deepEqual(await storedKeys(during, 'enc_members', 'email'), ['a', 'a', 'b']);
    const report = await encryptColumns(during, { batchSize: 1 });
    assert.equal(report.primaryKeyId, 'b');
    assert.deepEqual(
      report.columns.map((column) => [column.column, column.rewritten]),
      [
        ['email', 2],
        ['note', 1],
      ],
    );
    assert.deepEqual(await storedKeys(during, 'enc_members', 'email'), ['b', 'b', 'b']);
    assert.deepEqual(await storedKeys(during, 'enc_members', 'note'), ['b', 'b']);
    assert.deepEqual([...(await recordsOf(during, 'enc_members.email')).keys], ['b']);
    await during.close();

    const after = database.open([Member], RING_B);
    const outcome = await verifyEncryption(after);
    assert.deepEqual(outcome.problems, []);
    const rows = await Member.all().orderBy('id').getMany();
    assert.deepEqual(
      rows.map((row) => [row.email, row.note]),
      [
        ['ada@example.com', 'one'],
        ['grace@example.com', null],
        ['edsger@example.com', 'three'],
      ],
    );
    assert.equal(await Member.where({ email: 'grace@example.com' }).count(), 1);
  });

  it('migrates a plaintext column through acceptPlaintext and a resumable backfill', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Contact]);
    const plain = database.open([Contact]);
    for (const email of ['a@example.com', 'b@example.com', 'c@example.com']) {
      await Contact.create({ email });
    }
    await plain.close();

    await database.push([MigratingContact]);
    const migrating = database.open([MigratingContact], RING_A);
    assert.deepEqual(await verifyEncryption(migrating), { problems: [], warnings: [] });
    assert.deepEqual(await storedKeys(migrating, 'enc_contacts', 'email'), [
      'plaintext',
      'plaintext',
      'plaintext',
    ]);
    assert.equal(await MigratingContact.where({ email: 'b@example.com' }).count(), 1);
    await MigratingContact.create({ email: 'd@example.com' });

    // A value that is neither an envelope nor UTF-8 stops the backfill after the first batch.
    const raw = unguarded(migrating);
    await raw.sql`UPDATE enc_contacts SET email = ${Uint8Array.of(0xff, 0xfe)} WHERE id = ${2}`;
    await assert.rejects(encryptColumns(migrating, { batchSize: 1 }), (error: unknown) =>
      EncryptionErrors.is(error, 'decryption_failed'),
    );
    assert.deepEqual(await storedKeys(migrating, 'enc_contacts', 'email'), [
      'a',
      'plaintext',
      'plaintext',
      'a',
    ]);
    assert.ok((await recordsOf(migrating, 'enc_contacts.email')).cursors.has('a'));
    assert.equal(await MigratingContact.where({ email: 'c@example.com' }).count(), 1);
    assert.equal(await MigratingContact.where({ email: 'a@example.com' }).count(), 1);

    await raw.sql`UPDATE enc_contacts SET email = ${new TextEncoder().encode('b@example.com')} WHERE id = ${2}`;
    const report = await encryptColumns(migrating, { batchSize: 1 });
    assert.deepEqual(
      report.columns.map((column) => column.rewritten),
      [2],
    );
    assert.deepEqual(await storedKeys(migrating, 'enc_contacts', 'email'), ['a', 'a', 'a', 'a']);
    const records = await recordsOf(migrating, 'enc_contacts.email');
    assert.deepEqual([...records.cursors.keys()], []);
    assert.deepEqual([...records.done.keys()], ['a']);
    const done = await verifyEncryption(migrating);
    assert.deepEqual(
      done.warnings.map((warning) => warning.code),
      ['accepts_plaintext'],
    );
    await migrating.close();

    const sealed = database.open([SealedContact], RING_A);
    assert.deepEqual((await verifyEncryption(sealed)).problems, []);
    assert.deepEqual(
      (await SealedContact.all().orderBy('id').getMany()).map((row) => row.email),
      ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com'],
    );
  });

  it('refuses a half-migrated column at boot and fails closed on plaintext', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Contact]);
    const plain = database.open([Contact]);
    const contact = await Contact.create({ email: 'a@example.com' });
    await plain.close();

    await database.push([SealedContact]);
    const sealed = database.open([SealedContact], RING_A);
    await assert.rejects(verifyEncryption(sealed), (error: unknown) =>
      EncryptionErrors.is(error, 'backfill_incomplete'),
    );
    const lenient = await verifyEncryption(sealed, { environment: 'development' });
    assert.deepEqual(
      lenient.problems.map((problem) => problem.code),
      ['column_encryption.backfill_incomplete'],
    );
    await assert.rejects(SealedContact.find(contact.id), (error: unknown) =>
      EncryptionErrors.is(error, 'decryption_failed'),
    );
    const created = await SealedContact.create({ email: 'b@example.com' });
    await unguarded(sealed)
      .sql`UPDATE enc_contacts SET email = ${new TextEncoder().encode('b@example.com')} WHERE id = ${created.id}`;
    await assert.rejects(SealedContact.find(created.id), (error: unknown) =>
      EncryptionErrors.is(error, 'decryption_failed'),
    );
  });

  it('refuses an out-of-band rename unless the old AAD is pinned', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Vault]);
    const before = database.open([Vault], RING_A);
    await Vault.create({ secret: 'the formula' });
    await unguarded(before).sql`ALTER TABLE enc_vaults RENAME TO enc_safes`;
    await before.close();

    await assert.rejects(
      diffSchema({ config: database.config, models: [RenamedVault] }),
      (error: unknown) =>
        EncryptionErrors.is(error, 'aad_changed') && error.context.table === 'enc_safes',
    );
    await diffSchema({ config: database.config, models: [PinnedVault] });
    database.open([PinnedVault], RING_A);
    assert.deepEqual(
      (await PinnedVault.all().getMany()).map((row) => row.secret),
      ['the formula'],
    );
  });

  it('keeps the value of every kind when a plaintext column becomes encrypted', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Reading]);
    const plain = database.open([Reading]);
    const rows = [
      { narrow: '12.34', whole: '1234', wide: '123456789.1234', total: 42n },
      { narrow: '-0.05', whole: '-7', wide: '-0.0001', total: -9223372036854775808n },
      { narrow: '0.00', whole: '0', wide: '0.0000', total: 0n },
      {
        narrow: '-99999999.99',
        whole: '-999999999999',
        wide: '-99999999999999999999999998.7654',
        total: 9223372036854775807n,
      },
      {
        narrow: '99999999.90',
        whole: '100000000000',
        wide: '10000000000000000000000000.0000',
        total: 1n,
      },
    ];
    const ratios = [0.1 + 0.2, -1.5e-300, 1e21, 5e-324, 1.7976931348623157e308];
    const doc = { b: [1, 'two'], a: { c: null, d: 'ü' } };
    await Reading.insertAll(
      rows.map((row, index) => ({ ...row, ratio: ratios[index] as number, doc })),
    );
    await plain.close();

    const expected = rows.map((row, index) => ({ ...row, ratio: ratios[index], doc }));
    const values = (found: readonly Reading[]) =>
      found.map(({ narrow, whole, wide, total, ratio, doc: stored }) => ({
        narrow,
        whole,
        wide,
        total,
        ratio,
        doc: stored,
      }));
    await database.push([MigratingReading]);
    const migrating = database.open([MigratingReading], RING_A);
    assert.deepEqual(values(await MigratingReading.all().orderBy('id').getMany()), expected);
    for (const { narrow, whole, wide, total } of rows) {
      assert.equal(await MigratingReading.where({ narrow, whole, wide, total }).count(), 1);
    }
    await encryptColumns(migrating);
    await migrating.close();

    const sealed = database.open([SealedReading], RING_A);
    assert.deepEqual((await verifyEncryption(sealed)).problems, []);
    assert.deepEqual(values(await SealedReading.all().orderBy('id').getMany()), expected);
    for (const { narrow, whole, wide, total } of rows) {
      assert.equal(await SealedReading.where({ narrow, whole, wide, total }).count(), 1);
    }
  });

  it('refuses a value of a unique column that is stored under another key', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Account, Member]);
    const first = database.open([Account, Member], RING_A);
    await verifyEncryption(first);
    await Member.create({ email: 'ada@example.com' });
    await Member.create({ email: 'grace@example.com' });
    await first.close();

    const during = database.open([Account, Member], RING_BA);
    await assert.rejects(Member.create({ email: 'ada@example.com' }), duplicate);
    await assert.rejects(
      Member.insertAll([{ email: 'new@example.com' }, { email: 'ada@example.com' }]),
      duplicate,
    );
    await assert.rejects(
      transaction(during, () => Member.create({ email: 'ada@example.com' })),
      duplicate,
    );
    const edsger = await Member.create({ email: 'edsger@example.com' });
    edsger.email = 'grace@example.com';
    await assert.rejects(edsger.save(), duplicate);
    await assert.rejects(
      Member.where({ email: 'edsger@example.com' }).updateAll({ email: 'ada@example.com' }),
      duplicate,
    );

    // Only the other column of a composite index changes, and the rows it
    // brings together hold the value under different keys.
    await Account.create({ org: 1, email: 'ada@example.com' });
    const old = database.open([OtherAccount], RING_A);
    await OtherAccount.create({ org: 2, email: 'ada@example.com' });
    await OtherAccount.create({ org: 3, email: 'grace@example.com' });
    await old.close();
    assert.deepEqual(await storedKeys(during, 'enc_accounts', 'email'), ['b', 'a', 'a']);
    await assert.rejects(Account.where({ org: 2 }).updateAll({ org: 1 }), duplicate);
    await Account.where({ org: 3 }).updateAll({ org: 1 });
    await Account.create({ org: 4, email: 'ada@example.com' });
    assert.equal(await Member.where({ email: 'ada@example.com' }).count(), 1);
    assert.equal(await Member.where({ email: 'new@example.com' }).count(), 0);

    await encryptColumns(during, { batchSize: 1 });
    assert.deepEqual([...(await recordsOf(during, 'enc_members.email')).keys], ['b']);
    assert.deepEqual(await storedKeys(during, 'enc_accounts', 'email'), ['b', 'b', 'b', 'b']);
  });

  it('refuses a value of a unique column that is stored as plaintext', async (t) => {
    const database = await freshDatabase(t);
    await database.push([PlainMember]);
    const plain = database.open([PlainMember]);
    await PlainMember.create({ email: 'ada@example.com' });
    await plain.close();

    await database.push([MigratingMember]);
    const migrating = database.open([MigratingMember], RING_A);
    await assert.rejects(MigratingMember.create({ email: 'ada@example.com' }), duplicate);
    await encryptColumns(migrating);
    assert.equal(await MigratingMember.where({ email: 'ada@example.com' }).count(), 1);
  });

  it('lets one of two processes with different primaries write a unique value', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Account]);
    const older = database.open([Account], RING_AB);
    const newer = database.open([OtherAccount], RING_BA);
    await verifyEncryption(older);
    await verifyEncryption(newer);
    for (let round = 0; round < 8; round += 1) {
      const row = { org: 1, email: `round-${round}@example.com` };
      const options = {
        retry: { attempts: 10 },
        isolation: round % 2 === 0 ? 'read committed' : 'repeatable read',
      } as const;
      // The count starts the transaction's snapshot before either writes.
      const outcomes = await Promise.allSettled([
        transaction(
          older,
          async () => {
            await Account.where(row).count();
            await Account.create(row);
          },
          options,
        ),
        transaction(
          newer,
          async () => {
            await OtherAccount.where(row).count();
            await OtherAccount.create(row);
          },
          options,
        ),
      ]);
      const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
      assert.equal(refused.length, 1);
      assert.ok(duplicate(refused[0]?.reason));
      assert.equal(await Account.where(row).count(), 1);
    }
  });

  it('names the duplicate a process without every key let in', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Account]);
    const newer = database.open([OtherAccount], RING_BA);
    await verifyEncryption(newer);
    await OtherAccount.create({ org: 1, email: 'ada@example.com' });
    const older = database.open([Account], RING_A);
    const second = await Account.create({ org: 1, email: 'ada@example.com' });
    await assert.rejects(encryptColumns(newer), (error: unknown) =>
      EncryptionErrors.is(error, 'duplicate_values'),
    );
    await second.destroy();
    await older.close();
    await encryptColumns(newer);
    assert.deepEqual([...(await recordsOf(newer, 'enc_accounts.email')).keys], ['b']);
  });

  it('rotates values the data contract and enum no longer hold', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Profile]);
    const before = database.open([Profile], RING_A);
    await verifyEncryption(before);
    await Profile.create({ settings: { a: 1 }, status: 'active' });
    await Profile.create({ settings: { a: 'one' }, status: 'retired' });
    await before.close();

    const changed = database.open([ChangedProfile], RING_BA);
    const report = await encryptColumns(changed);
    assert.deepEqual(
      report.columns.map((column) => [column.column, column.rewritten]),
      [
        ['settings', 2],
        ['status', 2],
      ],
    );
    await changed.close();

    const after = database.open([Profile], RING_B);
    assert.deepEqual((await verifyEncryption(after)).problems, []);
    const rows = await Profile.all().orderBy('id').getMany();
    assert.deepEqual(
      rows.map((row) => [row.settings, row.status]),
      [
        [{ a: 1 }, 'active'],
        [{ a: 'one' }, 'retired'],
      ],
    );
  });

  it('can push again after a push failed past the encryption of a column', async (t) => {
    const database = await freshDatabase(t);
    await database.push([LabelledContact]);
    const plain = database.open([LabelledContact]);
    await LabelledContact.create({ email: 'a@example.com', label: 'same' });
    await LabelledContact.create({ email: 'b@example.com', label: 'same' });
    await plain.close();
    const models = [IndexedContact, Vault];
    const opened = database.open(models, RING_A);
    await assert.rejects(database.push(models), duplicate);
    await unguarded(opened).sql`UPDATE enc_labelled SET label = NULL WHERE id = ${2}`;
    await diffSchema({ config: database.config, models });
    await database.push(models);
    await Vault.create({ secret: 'the formula' });
    assert.deepEqual((await verifyEncryption(opened)).problems, []);
    assert.deepEqual(
      (await IndexedContact.all().orderBy('id').getMany()).map((row) => row.email),
      ['a@example.com', 'b@example.com'],
    );
    assert.equal((await recordsOf(opened, 'enc_labelled.email')).done.size, 0);
  });

  it('keeps the records of a column until its drop applies', async (t) => {
    const database = await freshDatabase(t);
    const bare = defineTable({ table: 'enc_vaults', columns: {} });
    await database.push([Vault]);
    const first = database.open([Vault], RING_A);
    await verifyEncryption(first);
    const { id } = await Vault.create({ secret: 'the formula' });
    await first.close();

    const held = await database.release([bare]);
    assert.deepEqual([held.serving, held.complete], [true, false]);
    const ledger = database.open([]);
    const records = await recordsOf(ledger, 'enc_vaults.secret');
    assert.equal(records.aad, 'enc_vaults.secret');
    assert.deepEqual([...records.keys], ['a']);

    // The previous release comes back: its column is still its own.
    assert.equal((await database.release([Vault])).serving, true);
    const back = database.open([Vault], RING_A);
    assert.deepEqual(await verifyEncryption(back), { problems: [], warnings: [] });
    assert.equal((await Vault.find(id)).secret, 'the formula');
    await back.close();

    await database.push([bare]);
    const gone = await recordsOf(ledger, 'enc_vaults.secret');
    assert.deepEqual([gone.aad, gone.keys.size, gone.done.size], [undefined, 0, 0]);
  });

  it('forgets the records of a dropped table, whoever owned it', async (t) => {
    const database = await freshDatabase(t);
    const { config } = database;
    const plugin = { owner: 'plugin:vaults', models: [Vault] };
    const pushed = (plugins: readonly (typeof plugin)[], approve: readonly string[]) =>
      pushSchema({ config, models: [], plugins }, { approve });
    await pushed([plugin], []);
    const orphaned = await pushed([], []);
    const ledger = database.open([]);
    assert.equal((await recordsOf(ledger, 'enc_vaults.secret')).aad, 'enc_vaults.secret');
    await pushed(
      [],
      orphaned.deferred.map((op) => op.digest),
    );
    assert.equal((await recordsOf(ledger, 'enc_vaults.secret')).aad, undefined);
  });

  it('holds back a plaintext column turning encrypted, and cannot serve without it', async (t) => {
    const database = await freshDatabase(t);
    await database.push([Reading]);
    const plain = database.open([Reading]);
    const row = {
      narrow: '-12.34',
      whole: '-7',
      wide: '-0.0001',
      total: 42n,
      ratio: 0.1,
      doc: { a: 1 },
    };
    const { id } = await Reading.create(row);

    const held = await database.release([MigratingReading]);
    assert.equal(held.serving, false, 'the declared code writes bytes the column does not hold');
    assert.deepEqual(
      new Set(held.deferred.map((op) => `${op.phase}:${op.reason}`)),
      new Set(['contract:phase']),
    );

    // Loosening one of the columns meanwhile leaves every value plaintext.
    const offered = await database.release([LoosenedReading]);
    const loosened = await database.release(
      [LoosenedReading],
      offered.deferred.filter((op) => op.phase === 'expand').map((op) => op.digest),
    );
    assert.equal(loosened.serving, false);
    assert.deepEqual(new Set(loosened.deferred.map((op) => op.phase)), new Set(['contract']));
    assert.equal((await Reading.find(id)).narrow, row.narrow, 'the previous release still reads');
    await Reading.create(row);
    await plain.close();
    const ledger = database.open([]);
    assert.equal((await recordsOf(ledger, 'enc_readings.narrow')).aad, undefined);

    await database.push([LoosenedReading]);
    database.open([LoosenedReading], RING_A);
    assert.equal((await recordsOf(ledger, 'enc_readings.narrow')).aad, 'enc_readings.narrow');
    const found = await LoosenedReading.where({ narrow: row.narrow, whole: row.whole }).getMany();
    assert.deepEqual(
      found.map(({ narrow, whole }) => [narrow, whole]),
      [
        [row.narrow, row.whole],
        [row.narrow, row.whole],
      ],
    );
  });

  it('takes back the records of a table the server refused', async (t) => {
    const database = await freshDatabase(t);
    await database.push([]);
    const dataSource = database.open([]);
    const { dialect } = dataSource;
    const [table] = declaredTables([Vault], dialect);
    assert.ok(table !== undefined);
    await withConn(dataSource, async (conn) => {
      const push = {
        conn,
        dialect,
        operation: { kind: 'create_table', table } as const,
        ledger: await readEncryptionLedger(conn, dialect),
        verify: () => Promise.resolve(),
      };
      await recordBeforeApply(push);
      const written = columnRecords(await readEncryptionLedger(conn, dialect), 'enc_vaults.secret');
      assert.deepEqual([written.aad, [...written.done]], ['enc_vaults.secret', ['@created']]);
      await withdrawRecords(push);
    });
    const records = await recordsOf(dataSource, 'enc_vaults.secret');
    assert.deepEqual([records.aad, records.done.size], [undefined, 0]);
  });
});
