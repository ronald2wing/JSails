/**
 * The entity the legacy bridge suites read and write: a flag-shaped row with
 * a generated key, strings, a boolean, a datetime and a unique index, on one
 * of the tables the bridge serves (the bridge knows tables, not packages),
 * and a store of the shape the first-party ones have, which captures a
 * repository of the data source once.
 */

import {
  BaseEntity,
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  type DataSource,
} from 'typeorm';

/** The table of {@link LegacyFlag}. */
export const LEGACY_FLAG_TABLE = 'jsails_notifications';

@Entity(LEGACY_FLAG_TABLE)
@Index('legacy_flag_scope_key', ['scope', 'key'], { unique: true })
export class LegacyFlag extends BaseEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 190, nullable: false })
  key!: string;

  @Column({ type: 'varchar', length: 190, nullable: false })
  scope!: string;

  @Column({ type: 'boolean', nullable: false })
  value!: boolean;

  @Column({ type: 'datetime', nullable: false })
  updatedAt!: Date;
}

export const legacyFlagEntities: readonly Function[] = Object.freeze([LegacyFlag]);

export interface LegacyFlagStore {
  get(key: string): Promise<boolean | null>;
  set(key: string, value: boolean): Promise<void>;
}

export function legacyFlagStore(dataSource: Pick<DataSource, 'getRepository'>): LegacyFlagStore {
  const repository = dataSource.getRepository(LegacyFlag);
  return {
    get: async (key) => (await repository.findOneBy({ key, scope: '' }))?.value ?? null,
    set: async (key, value) => {
      await repository.upsert(
        { key, scope: '', value, updatedAt: new Date() },
        { conflictPaths: ['scope', 'key'], skipUpdateIfNoValuesChanged: false },
      );
    },
  };
}
