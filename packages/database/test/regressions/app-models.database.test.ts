/**
 * Audit findings on application models, on every driver: "every app model with
 * a Date field fails on Postgres" (the old lowering named the MySQL type
 * `datetime` before the driver was known, and dropped milliseconds on MariaDB)
 * and "foreign keys without an index on the join column" (Postgres and
 * SQLite). Both models are declared as the generated registry declares them.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApplicationRecord, type Relation } from '../../src/index.js';
import { column, defineAppModel } from '../../src/model/index.js';
import { internalsOf } from '../../src/record/data-source.js';
import { introspect } from '../../src/schema/introspect.js';
import { createTestDataSource, matrixTestDatabase } from '../../src/testing/index.js';

class Author extends ApplicationRecord {
  declare id: number;
  declare name: string;
}
defineAppModel(Author, {
  table: 'regression_authors',
  columns: { name: column.string(255) },
  relations: {},
});

class Appointment extends ApplicationRecord {
  declare id: number;
  declare startsAt: Date;
  declare authorId: number;
  declare author: Relation<Author>;
}
defineAppModel(Appointment, {
  table: 'regression_appointments',
  columns: { startsAt: column.timestamp() },
  relations: { author: { kind: 'belongsTo', target: () => Author } },
});

describe('an application model', () => {
  it('reads back the Date it wrote, to the millisecond', async (t) => {
    const dataSource = await createTestDataSource([Author, Appointment], {
      database: matrixTestDatabase(),
    });
    t.after(() => dataSource.close());
    const author = await Author.create({ name: 'Ada' });
    const startsAt = new Date('2026-03-04T05:06:07.089Z');
    const { id } = await Appointment.create({ startsAt, authorId: author.id });
    const loaded = await Appointment.find(id);
    assert.equal(loaded.startsAt.toISOString(), startsAt.toISOString());
  });

  it('has an index on the column of a belongsTo', async (t) => {
    const dataSource = await createTestDataSource([Author, Appointment], {
      database: matrixTestDatabase(),
    });
    t.after(() => dataSource.close());
    const engine = await internalsOf(dataSource).engine();
    const conn = await engine.lease();
    try {
      const live = await introspect(conn, dataSource.dialect, ['regression_appointments']);
      const [table] = live.tables;
      const [foreignKey] = table?.foreignKeys ?? [];
      assert.ok(foreignKey !== undefined);
      assert.ok(
        table?.indexes.some((index) => index.columns[0] === foreignKey.columns[0]),
        'the join column has no index',
      );
    } finally {
      await conn.release();
    }
  });
});
