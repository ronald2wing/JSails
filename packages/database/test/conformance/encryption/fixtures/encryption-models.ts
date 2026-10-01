/**
 * Models for the encryption conformance suite. Members carry a
 * deterministic, uniquely indexed email bounded by `maxLength` and a random
 * note. A member's table is also declared as a plaintext one migrating to it.
 * Contacts are one table declared three ways: plaintext, encrypted
 * accepting plaintext (the migration), and encrypted without it (sealed).
 * Vaults are one sealed column declared under its first table name and,
 * after an out-of-band rename, under the new name with and without its old
 * AAD pinned. Readings carry one column of every encryptable kind whose
 * databases store it differently, declared the three ways contacts are, and
 * once more migrating with one column made nullable as well.
 * Accounts have a composite unique index over a deterministic column, and
 * are declared twice, so two data sources (two rings) can serve them at
 * once. Profiles are one table whose data contract and enum changed.
 */

import { z } from 'zod';

import { column, defineModel, type EncryptionSpec } from '../../../../src/model/index.js';
import { ApplicationRecord } from '../../../../src/record/index.js';

export class Member extends ApplicationRecord {
  declare id: number;
  declare email: string;
  declare note: string | null;
}

defineModel(Member, {
  table: 'enc_members',
  columns: {
    email: column.text({ encrypted: { mode: 'deterministic', maxLength: 254 } }),
    note: column.text({ nullable: true, encrypted: { mode: 'random' } }),
  },
  indexes: [{ columns: ['email'], unique: true }],
});

export class PlainMember extends ApplicationRecord {
  declare id: number;
  declare email: string;
}

export class MigratingMember extends ApplicationRecord {
  declare id: number;
  declare email: string;
}

const memberIndex = [{ columns: ['email'], unique: true }] as const;

defineModel(PlainMember, {
  table: 'enc_plain_members',
  columns: { email: column.string(100) },
  indexes: memberIndex,
});
defineModel(MigratingMember, {
  table: 'enc_plain_members',
  columns: {
    email: column.string(100, { encrypted: { mode: 'deterministic', acceptPlaintext: true } }),
  },
  indexes: memberIndex,
});

export class Contact extends ApplicationRecord {
  declare id: number;
  declare email: string;
}

export class MigratingContact extends ApplicationRecord {
  declare id: number;
  declare email: string;
}

export class SealedContact extends ApplicationRecord {
  declare id: number;
  declare email: string;
}

const contactEmail = (encrypted?: EncryptionSpec) =>
  column.string(100, encrypted === undefined ? {} : { encrypted });

defineModel(Contact, { table: 'enc_contacts', columns: { email: contactEmail() } });
defineModel(MigratingContact, {
  table: 'enc_contacts',
  columns: { email: contactEmail({ mode: 'deterministic', acceptPlaintext: true }) },
});
defineModel(SealedContact, {
  table: 'enc_contacts',
  columns: { email: contactEmail({ mode: 'deterministic' }) },
});

export class Vault extends ApplicationRecord {
  declare id: number;
  declare secret: string;
}

export class RenamedVault extends ApplicationRecord {
  declare id: number;
  declare secret: string;
}

export class PinnedVault extends ApplicationRecord {
  declare id: number;
  declare secret: string;
}

defineModel(Vault, {
  table: 'enc_vaults',
  columns: { secret: column.string(60, { encrypted: { mode: 'random' } }) },
});
defineModel(RenamedVault, {
  table: 'enc_safes',
  columns: { secret: column.string(60, { encrypted: { mode: 'random' } }) },
});
defineModel(PinnedVault, {
  table: 'enc_safes',
  columns: {
    secret: column.string(60, { encrypted: { mode: 'random', aad: 'enc_vaults.secret' } }),
  },
});

abstract class ReadingRecord extends ApplicationRecord {
  declare id: number;
  declare narrow: string;
  declare whole: string;
  declare wide: string;
  declare total: bigint;
  declare ratio: number;
  declare doc: unknown;
}

export class Reading extends ReadingRecord {}

export class MigratingReading extends ReadingRecord {}

export class SealedReading extends ReadingRecord {}

export class LoosenedReading extends ApplicationRecord {
  declare id: number;
  declare narrow: string;
  declare whole: string | null;
}

const readingColumns = (encrypted?: (mode: EncryptionSpec['mode']) => EncryptionSpec) => {
  const sealed = (mode: EncryptionSpec['mode']) =>
    encrypted === undefined ? {} : { encrypted: encrypted(mode) };
  return {
    narrow: column.decimal(10, 2, sealed('deterministic')),
    whole: column.decimal(12, 0, sealed('deterministic')),
    wide: column.decimal(30, 4, sealed('deterministic')),
    total: column.bigint(sealed('deterministic')),
    ratio: column.float(sealed('random')),
    doc: column.json(sealed('random')),
  };
};

defineModel(Reading, { table: 'enc_readings', columns: readingColumns() });
defineModel(MigratingReading, {
  table: 'enc_readings',
  columns: readingColumns((mode) => ({ mode, acceptPlaintext: true })),
});
defineModel(LoosenedReading, {
  table: 'enc_readings',
  columns: {
    ...readingColumns((mode) => ({ mode, acceptPlaintext: true })),
    whole: column.decimal(12, 0, {
      nullable: true,
      encrypted: { mode: 'deterministic', acceptPlaintext: true },
    }),
  },
});
defineModel(SealedReading, {
  table: 'enc_readings',
  columns: readingColumns((mode) => ({ mode })),
});

abstract class AccountRecord extends ApplicationRecord {
  declare id: number;
  declare org: number;
  declare email: string;
}

export class Account extends AccountRecord {}

/** The same table, for a second data source open at the same time. */
export class OtherAccount extends AccountRecord {}

const accountSpec = {
  table: 'enc_accounts',
  columns: {
    org: column.integer(),
    email: column.string(60, { encrypted: { mode: 'deterministic' } }),
  },
  indexes: [{ columns: ['org', 'email'], unique: true }],
} as const;

defineModel(Account, accountSpec);
defineModel(OtherAccount, accountSpec);

export class Profile extends ApplicationRecord {
  declare id: number;
  declare settings: unknown;
  declare status: string;
}

export class ChangedProfile extends ApplicationRecord {
  declare id: number;
  declare settings: unknown;
  declare status: string;
}

defineModel(Profile, {
  table: 'enc_profiles',
  columns: {
    settings: column.json({ encrypted: { mode: 'random' } }),
    status: column.string(20, { encrypted: { mode: 'deterministic' } }),
  },
});
defineModel(ChangedProfile, {
  table: 'enc_profiles',
  columns: {
    settings: column.json({
      encrypted: { mode: 'random' },
      data: {
        name: 'settings',
        schema: z.object({ a: z.number(), b: z.number().default(0) }),
      },
    }),
    status: column.string(20, { encrypted: { mode: 'deterministic' }, enum: ['active'] }),
  },
});

/** Contacts again, with the unique index a push of duplicate rows fails on. */
export class IndexedContact extends ApplicationRecord {
  declare id: number;
  declare email: string;
  declare label: string | null;
}

/** Contacts before {@link IndexedContact}: the same columns, all plaintext, no index. */
export class LabelledContact extends ApplicationRecord {
  declare id: number;
  declare email: string;
  declare label: string | null;
}

defineModel(LabelledContact, {
  table: 'enc_labelled',
  columns: { email: contactEmail(), label: column.string(20, { nullable: true }) },
});
defineModel(IndexedContact, {
  table: 'enc_labelled',
  columns: {
    email: contactEmail({ mode: 'deterministic', acceptPlaintext: true }),
    label: column.string(20, { nullable: true }),
  },
  indexes: [{ columns: ['label'], unique: true }],
});
