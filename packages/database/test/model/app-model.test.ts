/**
 * `defineAppModel` and the merge of a class's `static model` over the spec the
 * build read from its fields: what each option replaces, what it extends, and
 * which inferred columns a relation, `lockVersion` or an explicit key column
 * takes over. The merged spec is the one a hand-written `defineModel` gives.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApplicationRecord, type ModelOptions, type Relation } from '../../src/index.js';
import { mergeModelSpec, type InferredModel } from '../../src/model/app-model.js';
import {
  column,
  defineAppModel,
  defineModel,
  modelDefinition,
  modelSpec,
  ModelSpecError,
} from '../../src/model/index.js';

class Author extends ApplicationRecord {
  declare id: number;
  declare name: string;
}
defineAppModel(Author, {
  table: 'app_author',
  columns: { name: column.string(255) },
  relations: {},
});

const POST: InferredModel = {
  table: 'app_post',
  columns: {
    title: column.string(255),
    status: column.string(255, { enum: ['draft', 'published'] }),
    subtitle: column.string(255, { nullable: true }),
    authorId: column.integer(),
  },
  relations: { author: { kind: 'belongsTo', target: () => Author } },
};

describe('mergeModelSpec', () => {
  it('takes the inferred spec when the class states nothing, without a relation key column', () => {
    assert.deepEqual(mergeModelSpec(POST, {}).columns, {
      title: POST.columns.title,
      status: POST.columns.status,
      subtitle: POST.columns.subtitle,
    });
  });

  it("a stated column keeps the field's nullability and enum unless it states its own", () => {
    const { columns } = mergeModelSpec(POST, {
      columns: {
        status: column.string(20),
        subtitle: column.text(),
        title: column.string(80, { nullable: true }),
      },
    });
    assert.deepEqual(columns.status, column.string(20, { enum: ['draft', 'published'] }));
    assert.deepEqual(columns.subtitle, column.text({ nullable: true }));
    assert.deepEqual(columns.title, column.string(80, { nullable: true }));
  });

  it('a stated column is nullable when its field is, even one no column is inferred from', () => {
    const inferred: InferredModel = { ...POST, nullable: ['tags', 'meta', 'derived'] };
    const { columns } = mergeModelSpec(inferred, {
      columns: {
        tags: column.json(),
        meta: column.json({ nullable: false }),
        strict: column.json(),
      },
    });
    assert.deepEqual(columns.tags, column.json({ nullable: true }));
    assert.deepEqual(columns.meta, column.json({ nullable: false }));
    assert.deepEqual(columns.strict, column.json());
    assert.equal(columns.derived, undefined);
  });

  it('extends a relation, or replaces it with a whole one', () => {
    const extended = mergeModelSpec(POST, { relations: { author: { onDelete: 'cascade' } } });
    assert.equal(extended.relations?.author?.kind, 'belongsTo');
    assert.equal((extended.relations?.author as { onDelete?: string }).onDelete, 'cascade');
    const whole = { kind: 'hasMany', target: () => Author, inverse: 'post' } as const;
    assert.equal(mergeModelSpec(POST, { relations: { author: whole } }).relations?.author, whole);
  });

  it('a nullable key field makes its relation nullable', () => {
    const { relations, columns } = mergeModelSpec(
      { ...POST, columns: { authorId: column.integer({ nullable: true }) } },
      {},
    );
    assert.equal((relations?.author as { nullable?: boolean }).nullable, true);
    assert.deepEqual(columns, {});
  });

  it('a stated key column stays, and takes the nullability of the relation field', () => {
    const { relations, columns } = mergeModelSpec(
      {
        ...POST,
        columns: {},
        relations: { author: { kind: 'belongsTo', target: () => Author, nullable: true } },
      },
      { columns: { authorId: column.id() } },
    );
    assert.equal((relations?.author as { nullable?: boolean }).nullable, undefined);
    assert.equal(columns?.authorId?.nullable, true);
  });

  it('drops the inferred columns of a polymorphic relation and of lockVersion', () => {
    const { columns } = mergeModelSpec(
      {
        table: 'app_note',
        columns: {
          body: column.text(),
          ownerId: column.integer(),
          ownerType: column.string(255),
          lockVersion: column.integer(),
        },
        relations: {},
      },
      {
        lockVersion: true,
        relations: {
          owner: { kind: 'belongsTo', polymorphic: true, targets: { author: () => Author } },
        },
      },
    );
    assert.deepEqual(Object.keys(columns ?? {}), ['body']);
  });
});

describe('defineAppModel', () => {
  it('defines what defineModel defines from the same declaration by hand', () => {
    class Inferred extends ApplicationRecord {
      declare id: number;
      declare title: string;
      declare authorId: number;
      declare author: Relation<Author>;
      static readonly model = {
        name: 'Article',
        table: 'articles',
        columns: { title: column.string(80) },
        relations: { author: { onDelete: 'cascade' } },
        indexes: [{ columns: ['title'], unique: true }],
      } satisfies ModelOptions<Inferred>;
    }
    defineAppModel(Inferred, {
      table: 'inferred',
      columns: { title: column.string(255), authorId: column.integer() },
      relations: { author: { kind: 'belongsTo', target: () => Author } },
    });

    class ByHand extends ApplicationRecord {
      declare id: number;
      declare title: string;
      declare author: Relation<Author>;
    }
    defineModel(ByHand, {
      name: 'Article',
      table: 'articles',
      columns: { title: column.string(80) },
      relations: {
        author: { kind: 'belongsTo', target: () => Author, onDelete: 'cascade' },
      },
      indexes: [{ columns: ['title'], unique: true }],
    });

    const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    assert.deepEqual(plain(modelSpec(Inferred)), plain(modelSpec(ByHand)));
  });

  it('hands hooks and validation to the model', () => {
    class Hooked extends ApplicationRecord {
      declare id: number;
      declare title: string;
      static readonly model = { hooks: { beforeSave: () => undefined } };
    }
    defineAppModel(Hooked, {
      table: 'app_hooked',
      columns: { title: column.string(10) },
      relations: {},
    });
    assert.equal(typeof modelDefinition(Hooked)?.behavior?.hooks?.beforeSave, 'function');
  });

  it('does not read the options of a base class', () => {
    class Base extends ApplicationRecord {
      static readonly model = { table: 'base_table' };
    }
    class Derived extends Base {
      declare id: number;
    }
    defineAppModel(Derived, { table: 'derived', columns: {}, relations: {} });
    assert.equal(modelSpec(Derived).table, 'derived');
  });

  for (const [why, model] of [
    ['options that are no object', 'posts'],
    ['an unknown option', { tabel: 'posts' }],
    ['columns that are no object', { columns: [] }],
  ] as const) {
    it(`refuses ${why}`, () => {
      class Refused extends ApplicationRecord {
        static readonly model = model;
      }
      assert.throws(
        () => defineAppModel(Refused, { table: 'refused', columns: {}, relations: {} }),
        (error: unknown) => error instanceof ModelSpecError && error.code === 'invalid_spec',
      );
    });
  }
});
