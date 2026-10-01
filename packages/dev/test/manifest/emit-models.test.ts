/**
 * Tests for the model registry module: the calls it makes are the ones the
 * generated registry file made, byte for byte; only where a class is imported
 * from, and the types, are its own.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ExtractedColumn, ExtractedModel, ExtractedRelation } from 'jsails/build';

import { emitModelsRegistry } from '../../src/index.js';

function model(overrides: Partial<ExtractedModel> = {}): ExtractedModel {
  return {
    className: 'Post',
    exportName: overrides.className ?? 'Post',
    file: '/proj/models/post.ts',
    tableName: 'post',
    defined: false,
    fields: [],
    nullable: [],
    ...overrides,
  };
}

const at = { start: 0, end: 0 };

function column(name: string, kind: ExtractedColumn['kind'], rest: Partial<ExtractedColumn> = {}) {
  return { field: 'column', name, kind, nullable: false, ...at, ...rest } as const;
}

function relation(name: string, target: string, rest: Partial<ExtractedRelation> = {}) {
  return {
    field: 'relation',
    name,
    target,
    kind: 'belongsTo',
    nullable: false,
    overridden: false,
    ...at,
    ...rest,
  } as const;
}

describe('emitModelsRegistry', () => {
  it('lists nothing, and needs no data layer, when there are no models', async () => {
    assert.equal(await emitModelsRegistry([], '/proj'), 'export const models = [];\n');
  });

  it('infers each model from its fields and lists it', async () => {
    const author = model({
      className: 'Author',
      file: '/proj/models/author.ts',
      tableName: 'authors',
      fields: [
        column('name', 'string'),
        column('digest', 'binary', { nullable: true }),
        column('key', 'binary'),
        column('role', 'string', { nullable: true, enum: ['admin', 'user'] }),
        relation('posts', 'Post', { kind: 'hasMany', inverse: 'author' }),
      ],
    });
    const post = model({
      fields: [
        column('views', 'integer'),
        relation('author', 'Author', { nullable: true }),
        relation('editor', 'Author'),
      ],
    });
    assert.equal(
      await emitModelsRegistry([author, post], '/proj'),
      `import { column, defineAppModel } from '@jsails/database/model';
import { Author } from 'jsails-project:models/author.ts';
import { Post } from 'jsails-project:models/post.ts';

defineAppModel(Author, {
  table: 'authors',
  columns: {
    name: column.string(255),
    digest: column.binary(undefined, { nullable: true }),
    key: column.binary(),
    role: column.string(255, { nullable: true, enum: ['admin', 'user'] }),
  },
  relations: {
    posts: { kind: 'hasMany', target: () => Post, inverse: 'author' },
  },
});

defineAppModel(Post, {
  table: 'post',
  columns: {
    views: column.integer(),
  },
  relations: {
    author: { kind: 'belongsTo', target: () => Author, nullable: true },
    editor: { kind: 'belongsTo', target: () => Author },
  },
});

export const models = [
  Author,
  Post,
];
`,
    );
  });

  it('names the nullable fields whose columns the options declare', async () => {
    const out = await emitModelsRegistry([model({ nullable: ['tags', 'meta'] })], '/proj');
    assert.match(out, / {2}relations: \{\},\n {2}nullable: \['tags', 'meta'\],\n\}\);/);
    assert.doesNotMatch(await emitModelsRegistry([model()], '/proj'), /nullable/);
  });

  it('only lists what its own module defines', async () => {
    const out = await emitModelsRegistry(
      [model({ className: 'Tagging', file: '/proj/models/tagging.ts', defined: true })],
      '/proj',
    );
    assert.doesNotMatch(out, /defineAppModel|column/);
    assert.match(out, /import \{ Tagging \} from 'jsails-project:models\/tagging\.ts';/);
    assert.match(out, /\[\n {2}Tagging,\n\];/);
  });

  it('imports a model from its scanned file, under the name it is exported as', async () => {
    const out = await emitModelsRegistry(
      [
        model({ className: 'Bill', exportName: 'default', file: '/proj/models/billing/b.mts' }),
        model({ className: 'Line', exportName: 'Row', file: 'models/billing/line.ts' }),
      ],
      '/proj',
    );
    assert.match(out, /import Bill from 'jsails-project:models\/billing\/b\.mts';/);
    assert.match(out, /import \{ Row as Line \} from 'jsails-project:models\/billing\/line\.ts';/);
  });

  it('leaves a relation to an unknown class to the options of the model', async () => {
    const out = await emitModelsRegistry(
      [model({ fields: [relation('author', 'Elsewhere', { overridden: true })] })],
      '/proj',
    );
    assert.doesNotMatch(out, /Elsewhere/);
    assert.match(out, /relations: \{\},/);
  });

  it('escapes every string it interpolates', async () => {
    const out = await emitModelsRegistry(
      [
        model({
          tableName: "po'st",
          fields: [column('kind', 'string', { enum: ["a'b", 'po\\s\nts\u2028'] })],
        }),
      ],
      '/proj',
    );
    assert.match(out, /table: 'po\\'st'/);
    assert.ok(out.includes(String.raw`enum: ['a\'b', 'po\\s\nts\u2028']`));
  });
});
