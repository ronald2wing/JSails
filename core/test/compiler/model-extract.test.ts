/**
 * Tests for extractModels: the models a module declares, the columns and
 * relations their `declare` fields are read as, what the `static model`
 * options change about that, and the diagnostics.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  extractModels,
  type ExtractedField,
  type ExtractedModel,
} from '../../src/compiler/model-extract.js';

interface Recorded {
  readonly code: string;
  readonly subject: string;
  readonly text: string;
}

function extract(
  source: string,
  fileName = 'models/post.ts',
): { models: readonly ExtractedModel[]; diagnostics: Recorded[] } {
  const diagnostics: Recorded[] = [];
  const models = extractModels(source, fileName, (code, _message, subject, start, end) => {
    diagnostics.push({ code, subject, text: source.slice(start, end) });
  });
  return { models, diagnostics };
}

/** The only model of a source with no diagnostics. */
function only(source: string, fileName?: string): ExtractedModel {
  const { models, diagnostics } = extract(source, fileName);
  assert.deepEqual(diagnostics, []);
  assert.equal(models.length, 1);
  return models[0] as ExtractedModel;
}

const codes = (source: string): string[] =>
  extract(source).diagnostics.map(({ code, subject }) => `${code} ${subject}`);

/** A field without its place in the source. */
function shape({ start: _start, end: _end, ...field }: ExtractedField): object {
  return field;
}

/** The fields of a `Post` with this class body. */
function fields(body: string): object[] {
  return only(`export class Post extends ApplicationRecord { ${body} }`).fields.map(shape);
}

const column = (name: string, kind: string, rest: object = {}): object => ({
  field: 'column',
  name,
  kind,
  nullable: false,
  ...rest,
});

describe('the models of a module', () => {
  it('is empty for a module without one', () => {
    assert.deepEqual(extract('export const x = 1;'), { models: [], diagnostics: [] });
    assert.deepEqual(extract('export class Post {}'), { models: [], diagnostics: [] });
    assert.deepEqual(extract('export abstract class Base extends ApplicationRecord {}').models, []);
  });

  it('reports a module that does not parse', () => {
    const { models, diagnostics } = extract('export class Post extends {');
    assert.deepEqual(models, []);
    assert.deepEqual(diagnostics, [{ code: 'unparseable', subject: 'post.ts', text: '' }]);
  });

  it('derives names, and reads the table the options state', () => {
    const post = only(
      'export class BlogPost extends ApplicationRecord { declare title: string; }',
      'models/blog-post.ts',
    );
    assert.equal(post.className, 'BlogPost');
    assert.equal(post.exportName, 'BlogPost');
    assert.equal(post.tableName, 'blog_post');
    assert.equal(post.file, 'models/blog-post.ts');
    assert.equal(post.defined, false);
    const legacy = only(
      `export class Post extends ApplicationRecord {
        static readonly model = { table: 'legacy_posts' } satisfies ModelOptions<Post>;
      }`,
    );
    assert.equal(legacy.tableName, 'legacy_posts');
  });

  it('reads every exported model, under the name it is exported as', () => {
    const { models, diagnostics } = extract(`
      export class A extends ApplicationRecord {}
      class B extends ApplicationRecord {}
      export default class extends ApplicationRecord {}
      export { B as Bee };
    `);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(
      models.map(({ className, exportName }) => [className, exportName]),
      [
        ['A', 'A'],
        ['B', 'Bee'],
        ['Post', 'default'],
      ],
    );
  });

  it('reads a class exported as the default by name', () => {
    const post = only('class Post extends ApplicationRecord {}\nexport default Post;');
    assert.equal(post.exportName, 'default');
  });

  it('reports a model the registry could not import', () => {
    assert.deepEqual(codes('class Post extends ApplicationRecord {}'), ['unresolved_model Post']);
  });

  it('lists what the module defines itself as it is', () => {
    const { models, diagnostics } = extract(`
      export class Account { declare id: number }
      defineModel(Account, { table: 'accounts', columns: {} });
      export class Plain extends ApplicationRecord { whatever = 1; }
      defineModel(Plain, SPEC);
      export const Tagging = defineTable({ table: 'post_tags', columns: {} });
      export const Order = defineModel(class Order extends ApplicationRecord {}, { table: 'ord' });
      const hidden = defineTable({ table: 'hidden', columns: {} });
    `);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(
      models.map(({ className, tableName, defined, fields: own }) => [
        className,
        tableName,
        defined,
        own.length,
      ]),
      [
        ['Account', 'accounts', true, 0],
        ['Plain', 'plain', true, 0],
        ['Tagging', 'post_tags', true, 0],
        ['Order', 'ord', true, 0],
      ],
    );
  });
});

describe('columns', () => {
  it('infers the kind of each type', () => {
    assert.deepEqual(
      fields(`
        declare id: number;
        declare title: string;
        declare views: number;
        declare size: bigint;
        declare published: boolean;
        declare publishedAt: Date;
        declare digest: Uint8Array;
      `),
      [
        column('title', 'string'),
        column('views', 'integer'),
        column('size', 'bigint'),
        column('published', 'boolean'),
        column('publishedAt', 'timestamp'),
        column('digest', 'binary'),
      ],
    );
  });

  it('reads null as nullable, in either order and in parentheses', () => {
    assert.deepEqual(
      fields('declare a: string | null; declare b: null | Date; declare c: (number | null);'),
      [
        column('a', 'string', { nullable: true }),
        column('b', 'timestamp', { nullable: true }),
        column('c', 'integer', { nullable: true }),
      ],
    );
  });

  it('reads a union of string literals as an enum', () => {
    assert.deepEqual(
      fields(`declare status: 'draft' | 'live'; declare kind: 'x'; declare maybe: 'a' | null;`),
      [
        column('status', 'string', { enum: ['draft', 'live'] }),
        column('kind', 'string', { enum: ['x'] }),
        column('maybe', 'string', { nullable: true, enum: ['a'] }),
      ],
    );
  });

  it('keeps an inferable column the options name, and drops one they declare whole', () => {
    const options = `static readonly model = { columns: { body: column.text(), meta: column.json<Meta>() } };`;
    assert.deepEqual(fields(`${options} declare body: string; declare meta: Meta;`), [
      column('body', 'string'),
    ]);
  });

  it('keeps the null of a type it infers no column from, for the column the options declare', () => {
    const options = `static readonly model = { columns: {
      tags: column.json(), one: column.json(), both: column.json(), mixed: column.json(),
      nested: column.json(), whole: column.json(),
    } };`;
    const post = only(
      `export class Post extends ApplicationRecord { ${options}
        declare tags: string[] | null;
        declare one: null | Meta;
        declare both: (Meta | null);
        declare mixed: string | number | null;
        declare nested: (Meta | null) | Other;
        declare whole: Meta;
        declare title: string | null;
      }`,
    );
    assert.deepEqual(post.nullable, ['tags', 'one', 'both', 'mixed', 'nested']);
    assert.deepEqual(post.fields.map(shape), [column('title', 'string', { nullable: true })]);
    const open = only(
      `export class Post extends ApplicationRecord {
        static readonly model = { columns: COLUMNS };
        declare meta: Meta | null;
      }`,
    );
    assert.deepEqual(open.nullable, ['meta']);
  });

  it('leaves the key to the options when they declare it', () => {
    const options = `static readonly model = { columns: { id: column.uuid() } };`;
    assert.deepEqual(fields(`${options} declare id: string;`), []);
    assert.deepEqual(codes('export class Post extends ApplicationRecord { declare id: string; }'), [
      'unresolved_model id',
    ]);
  });

  it('skips attachments, statics and private members', () => {
    assert.deepEqual(
      fields(`
        static readonly model = { attachments: { cover: attachment.one() } };
        static count = 0;
        #cache = 1;
        declare cover: AttachmentOne;
        method() {}
        get label(): string { return ''; }
      `),
      [],
    );
  });
});

describe('relations', () => {
  it('reads Relation<T> as a belongsTo, nullable for T | null', () => {
    assert.deepEqual(
      fields('declare author: Relation<Author>; declare editor: Relation<Author | null>;'),
      [
        {
          field: 'relation',
          name: 'author',
          kind: 'belongsTo',
          target: 'Author',
          nullable: false,
          overridden: false,
        },
        {
          field: 'relation',
          name: 'editor',
          kind: 'belongsTo',
          target: 'Author',
          nullable: true,
          overridden: false,
        },
      ],
    );
  });

  for (const type of ['Comment[]', 'readonly Comment[]', 'Array<Comment>', '(Comment[])']) {
    it(`reads Relation<${type}> as a hasMany through the model's name`, () => {
      assert.deepEqual(fields(`declare comments: Relation<${type}>;`), [
        {
          field: 'relation',
          name: 'comments',
          kind: 'hasMany',
          target: 'Comment',
          nullable: false,
          inverse: 'post',
          overridden: false,
        },
      ]);
    });
  }

  it('marks a relation the options name', () => {
    const [comments] = fields(`
      static readonly model = { relations: { comments: { inverse: 'article' } } };
      declare comments: Relation<Comment[]>;
    `);
    assert.equal((comments as { overridden: boolean }).overridden, true);
  });

  it('needs the inverse of a hasMany of its own model stated', () => {
    const tree = (options: string): string =>
      `export class Node extends ApplicationRecord {
        ${options}
        declare parent: Relation<Node | null>;
        declare children: Relation<Node[]>;
      }`;
    assert.deepEqual(codes(tree('')), ['ambiguous_relation children']);
    const model = only(
      tree(`static readonly model = { relations: { children: hasMany(() => Node, 'parent') } };`),
    );
    assert.equal('inverse' in (model.fields[1] as object), false);
  });

  it('leaves a relation the options declare as a column to them', () => {
    const options = 'static readonly model = { columns: { author: column.json() } };';
    assert.deepEqual(fields(`${options} declare author: Relation<Author>;`), []);
  });
});

describe('what inference refuses', () => {
  const refusals: readonly (readonly [body: string, diagnostic: string])[] = [
    ['declare meta: Record<string, string>;', 'unresolved_model meta'],
    ['declare author: Author;', 'unresolved_model author'],
    ['declare tags: string[];', 'unresolved_model tags'],
    ['declare both: string | number;', 'unresolved_model both'],
    ['declare key: ns.Key;', 'unresolved_model key'],
    ['declare any;', 'unresolved_model any'],
    ['declare made: Relation<Date>;', 'unresolved_model made'],
    ['declare two: Relation<A | B>;', 'unresolved_model two'],
    ['title = "";', 'unresolved_model title'],
    ['title!: string;', 'unresolved_model title'],
    ['@column() declare title: string;', 'unresolved_model title'],
    ['declare snake_case: string;', 'invalid_name snake_case'],
    ["declare 'a b': string;", 'invalid_name a b'],
    ['declare [computed]: string;', 'invalid_name Post'],
  ];
  for (const [body, diagnostic] of refusals) {
    it(`refuses ${body}`, () => {
      assert.deepEqual(codes(`export class Post extends ApplicationRecord { ${body} }`), [
        diagnostic,
      ]);
    });
  }

  it('points at the field', () => {
    const { diagnostics } = extract(
      'export class Post extends ApplicationRecord { declare ok: string; declare bad: Bad; }',
    );
    assert.equal(diagnostics[0]?.text, 'declare bad: Bad;');
  });

  it('accepts any type of a field that options it cannot read may name', () => {
    for (const options of [
      'static readonly model = OPTIONS;',
      'static readonly model = { ...SHARED };',
      'static readonly model = { columns: { ...SHARED } };',
      'static readonly model = { columns: COLUMNS };',
      'static readonly model = { attachments: ATTACHMENTS };',
    ]) {
      assert.deepEqual(fields(`${options} declare meta: Meta;`), []);
    }
  });
});
