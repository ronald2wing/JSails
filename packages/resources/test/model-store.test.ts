/**
 * End-to-end tests for a model resource: requests go through the generated
 * handlers into the row-scoped store and an on-disk SQLite database.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { integer, string, type ResourceAuthorize } from 'jsails/api';
import { qEq, type JsailsDataSource } from 'jsails/database';
import { anonymousActor, type Actor } from 'jsails/security';

import { defineModelResource, scopedBy, unscoped } from '../src/index.js';
import {
  call,
  createNoteDataSource,
  defineNoteEntity,
  ownerOf,
  sessionFor,
  type NoteRecord,
} from './fixtures.js';

const Note = defineNoteEntity('store_note');
const allow: ResourceAuthorize<NoteRecord> = () => true;
const ALICE = sessionFor(1);
const BOB = sessionFor(2);

const notes = defineModelResource(Note, {
  name: 'notes',
  fields: {
    id: { schema: integer(), access: 'read', sort: true },
    title: { schema: string({ min: 1, max: 200 }), access: 'readWrite', sort: true, search: true },
    body: { schema: string({ optional: true }), access: 'readWrite', search: true },
    rank: {
      schema: integer({ optional: true }),
      access: 'readWrite',
      sort: true,
      filter: { type: 'integer', operators: ['eq', 'gte', 'lt', 'in'] },
    },
    ownerId: { schema: integer(), access: 'read' },
    secret: { schema: string({ optional: true }), access: 'write' },
  },
  scope: scopedBy((context) => {
    const owner = ownerOf(context);
    return owner === null ? null : qEq('ownerId', owner);
  }),
  stamp: { ownerId: (context) => ownerOf(context) },
  defaultSort: [{ field: 'rank', direction: 'desc' }],
  authorize: allow,
});

const { collection, detail } = notes.handlers;

type Page = { results: Record<string, unknown>[]; count: number };

async function list(path: string, actor: Actor = ALICE): Promise<Page> {
  const response = await call(collection.GET, 'GET', path, { actor });
  assert.equal(response.status, 200);
  return response.body as Page;
}

async function seed(ownerId: number, title: string, rank: number, body = ''): Promise<number> {
  const row = Note.create({ title, rank, body, ownerId, secret: `hash-${title}` });
  await row.save();
  return row.id;
}

describe('model resource over SQLite', () => {
  let dataSource: JsailsDataSource;
  let aliceFirst: number;
  let bobOnly: number;

  beforeEach(async () => {
    dataSource = await createNoteDataSource(Note);
    aliceFirst = await seed(1, 'Alpha', 3, 'first body');
    await seed(1, 'Beta 100%', 1);
    await seed(1, 'Gamma_x', 2);
    bobOnly = await seed(2, 'Bob note', 9);
  });

  afterEach(async () => {
    await dataSource.destroy();
  });

  it('lists only rows in scope, in the default order, without write-only fields', async () => {
    const page = await list('/api/notes');
    assert.equal(page.count, 3);
    assert.deepEqual(
      page.results.map((row) => row['title']),
      ['Alpha', 'Gamma_x', 'Beta 100%'],
    );
    for (const row of page.results) {
      assert.deepEqual(Object.keys(row).sort(), ['body', 'id', 'ownerId', 'rank', 'title']);
    }
  });

  it('treats a null scope as no rows', async () => {
    const response = await call(collection.GET, 'GET', '/api/notes', {});
    assert.equal(response.status, 200);
    assert.equal((response.body as Page).count, 0);
    const missing = await call(detail.GET, 'GET', `/api/notes/${aliceFirst}`, {
      params: { id: String(aliceFirst) },
    });
    assert.equal(missing.status, 404);
  });

  it('applies declared sorts and filters, and the count matches them', async () => {
    const sorted = await list('/api/notes?sort=title');
    assert.deepEqual(
      sorted.results.map((row) => row['title']),
      ['Alpha', 'Beta 100%', 'Gamma_x'],
    );
    const ranged = await list('/api/notes?filter[rank][gte]=2&sort=-rank');
    assert.equal(ranged.count, 2);
    assert.deepEqual(
      ranged.results.map((row) => row['rank']),
      [3, 2],
    );
    const either = await list('/api/notes?filter[rank][in]=1&filter[rank][in]=3');
    assert.equal(either.count, 2);
  });

  it('rejects sorting or filtering an undeclared or write-only field', async () => {
    for (const query of [
      'sort=secret',
      'sort=body',
      'filter[secret][gte]=a',
      'filter[ownerId]=2',
      'filter[rank][neq]=1',
    ]) {
      const response = await call(collection.GET, 'GET', `/api/notes?${query}`, { actor: ALICE });
      assert.equal(response.status, 422, query);
    }
  });

  it('searches declared text fields literally', async () => {
    assert.equal((await list('/api/notes?search=100%25')).count, 1);
    assert.equal((await list('/api/notes?search=a_x')).count, 1);
    assert.equal((await list('/api/notes?search=_')).count, 1);
    assert.equal((await list('/api/notes?search=first')).count, 1);
    assert.equal((await list('/api/notes?search=Bob')).count, 0);
  });

  it('answers 404 for a row outside the scope or a malformed id', async () => {
    for (const id of [String(bobOnly), '0', '01', '1e3', '-1', 'abc', '99999999999999999999']) {
      for (const handler of [detail.GET, detail.PATCH, detail.DELETE]) {
        const response = await call(handler, handler === detail.GET ? 'GET' : 'PATCH', '/x', {
          actor: ALICE,
          params: { id },
          body: handler === detail.PATCH ? { title: 'stolen' } : undefined,
        });
        assert.equal(response.status, 404, id);
      }
    }
    const untouched = await Note.findOneByOrFail({ id: bobOnly });
    assert.equal(untouched.title, 'Bob note');
  });

  it('creates with the stamped owner and refuses a client-sent owner', async () => {
    const forged = await call(collection.POST, 'POST', '/api/notes', {
      actor: ALICE,
      body: { title: 'Forged', ownerId: 2 },
    });
    assert.equal(forged.status, 422);
    assert.equal(await Note.countBy({ title: 'Forged' }), 0);

    const created = await call(collection.POST, 'POST', '/api/notes', {
      actor: ALICE,
      body: { title: 'New', secret: 'pw' },
    });
    assert.equal(created.status, 201);
    const body = created.body as Record<string, unknown>;
    assert.equal(body['ownerId'], 1);
    assert.equal('secret' in body, false);
    const stored = await Note.findOneByOrFail({ id: body['id'] as number });
    assert.equal(stored.ownerId, 1);
    assert.equal(stored.secret, 'pw');
  });

  it('refuses a body field that is not declared', async () => {
    const response = await call(collection.POST, 'POST', '/api/notes', {
      actor: ALICE,
      body: { title: 'New', meta: { admin: true } },
    });
    assert.equal(response.status, 422);
    assert.equal(await Note.countBy({ title: 'New' }), 0);
  });

  it('updates writable fields of an in-scope row and refuses read-only ones', async () => {
    for (const body of [{ ownerId: 2 }, { id: 77 }]) {
      const refused = await call(detail.PATCH, 'PATCH', '/x', {
        actor: ALICE,
        params: { id: String(aliceFirst) },
        body,
      });
      assert.equal(refused.status, 422);
    }
    const response = await call(detail.PATCH, 'PATCH', '/x', {
      actor: ALICE,
      params: { id: String(aliceFirst) },
      body: { title: 'Renamed' },
    });
    assert.equal(response.status, 200);
    const stored = await Note.findOneByOrFail({ id: aliceFirst });
    assert.equal(stored.title, 'Renamed');
    assert.equal(stored.ownerId, 1);
  });

  it('deletes only an in-scope row', async () => {
    const theirs = await call(detail.DELETE, 'DELETE', '/x', {
      actor: ALICE,
      params: { id: String(bobOnly) },
    });
    assert.equal(theirs.status, 404);
    const mine = await call(detail.DELETE, 'DELETE', '/x', {
      actor: BOB,
      params: { id: String(bobOnly) },
    });
    assert.equal(mine.status, 204);
    assert.equal(await Note.countBy({ id: bobOnly }), 0);
  });

  it('serves every row through an explicit unscoped resource', async () => {
    const catalogue = defineModelResource(Note, {
      name: 'catalogue',
      fields: {
        id: { schema: integer(), access: 'read' },
        title: { schema: string(), access: 'read' },
      },
      scope: unscoped('public catalogue'),
      authorize: allow,
    });
    const response = await call(catalogue.handlers.collection.GET, 'GET', '/api/catalogue');
    assert.equal((response.body as Page).count, 4);
  });

  it('rejects a search on a resource without searchable fields', async () => {
    const plain = defineModelResource(Note, {
      name: 'plain',
      fields: { id: { schema: integer(), access: 'read' } },
      scope: unscoped('test fixture'),
      authorize: allow,
    });
    const response = await call(plain.handlers.collection.GET, 'GET', '/api/plain?search=x');
    assert.equal(response.status, 422);
  });

  it('refuses a create on a read-only resource without touching the table', async () => {
    const catalogue = defineModelResource(Note, {
      name: 'catalogue',
      fields: {
        id: { schema: integer(), access: 'read' },
        title: { schema: string(), access: 'read' },
      },
      scope: unscoped('public catalogue'),
      actions: ['list', 'retrieve'],
      authorize: allow,
    });
    const response = await call(catalogue.handlers.collection.POST, 'POST', '/api/catalogue', {
      actor: ALICE,
      body: {},
    });
    assert.equal(response.status, 405);
    assert.equal(await Note.count(), 4);
  });

  it('resolves the scope once per request', async () => {
    let resolutions = 0;
    const counted = defineModelResource(Note, {
      name: 'counted',
      fields: {
        id: { schema: integer(), access: 'read' },
        title: { schema: string({ min: 1 }), access: 'readWrite' },
      },
      scope: scopedBy((context) => {
        resolutions += 1;
        const owner = ownerOf(context);
        return owner === null ? null : qEq('ownerId', owner);
      }),
      authorize: allow,
    });

    const page = await call(counted.handlers.collection.GET, 'GET', '/api/counted', {
      actor: ALICE,
    });
    assert.equal((page.body as Page).count, 3);
    assert.equal(resolutions, 1, 'count and list share one resolution');

    resolutions = 0;
    const patched = await call(counted.handlers.detail.PATCH, 'PATCH', '/x', {
      actor: ALICE,
      params: { id: String(aliceFirst) },
      body: { title: 'Once' },
    });
    assert.equal(patched.status, 200);
    assert.equal(resolutions, 1, 'the get and the write share one resolution');
  });

  describe('with a client-writable scope column', () => {
    // A definition mistake the store must still contain: the tenant column is
    // writable and unstamped.
    const loose = defineModelResource(Note, {
      name: 'loose',
      fields: {
        id: { schema: integer(), access: 'read' },
        title: { schema: string({ min: 1 }), access: 'readWrite' },
        ownerId: { schema: integer({ optional: true }), access: 'readWrite' },
      },
      scope: scopedBy((context) => {
        const owner = ownerOf(context);
        return owner === null ? null : qEq('ownerId', owner);
      }),
      authorize: allow,
    });

    it('refuses a create that plants a row in another tenant', async () => {
      const response = await call(loose.handlers.collection.POST, 'POST', '/api/loose', {
        actor: ALICE,
        body: { title: 'Planted', ownerId: 2 },
      });
      assert.equal(response.status, 422);
      assert.equal(await Note.countBy({ title: 'Planted' }), 0);

      const own = await call(loose.handlers.collection.POST, 'POST', '/api/loose', {
        actor: ALICE,
        body: { title: 'Own', ownerId: 1 },
      });
      assert.equal(own.status, 201);
    });

    it('refuses an update that moves a row into another tenant', async () => {
      const response = await call(loose.handlers.detail.PATCH, 'PATCH', '/x', {
        actor: ALICE,
        params: { id: String(aliceFirst) },
        body: { title: 'Moved', ownerId: 2 },
      });
      assert.equal(response.status, 422);
      const stored = await Note.findOneByOrFail({ id: aliceFirst });
      assert.equal(stored.ownerId, 1);
      assert.equal(stored.title, 'Alpha');
    });

    it('refuses a signed-out create whose scope admits no rows', async () => {
      const response = await call(loose.handlers.collection.POST, 'POST', '/api/loose', {
        actor: anonymousActor,
        body: { title: 'Anonymous' },
      });
      assert.equal(response.status, 422);
      assert.equal(await Note.countBy({ title: 'Anonymous' }), 0);
    });
  });

  describe('with checkWrites: false', () => {
    // A moderation queue: rows are listed only once approved (rank > 0), and a
    // create always starts unapproved.
    const fields = {
      id: { schema: integer(), access: 'read' },
      title: { schema: string({ min: 1 }), access: 'readWrite' },
    } as const;
    const approved = (context: Parameters<typeof ownerOf>[0]) =>
      ownerOf(context) === null ? null : qEq('rank', 1);
    const queue = defineModelResource(Note, {
      name: 'queue',
      fields,
      scope: scopedBy(approved, { checkWrites: false, reason: 'submissions await moderation' }),
      stamp: { rank: () => 0, ownerId: (context) => ownerOf(context) ?? 0 },
      authorize: allow,
    });
    const checked = defineModelResource(Note, {
      name: 'checked-queue',
      fields,
      scope: scopedBy(approved),
      stamp: { rank: () => 0, ownerId: (context) => ownerOf(context) ?? 0 },
      authorize: allow,
    });

    it('accepts a create whose row falls outside the scope only with the opt-out', async () => {
      const refused = await call(checked.handlers.collection.POST, 'POST', '/api/checked', {
        actor: ALICE,
        body: { title: 'Pending' },
      });
      assert.equal(refused.status, 422);
      assert.equal(await Note.countBy({ title: 'Pending' }), 0);

      const accepted = await call(queue.handlers.collection.POST, 'POST', '/api/queue', {
        actor: ALICE,
        body: { title: 'Pending' },
      });
      assert.equal(accepted.status, 201);
      assert.equal(await Note.countBy({ title: 'Pending' }), 1);
    });

    it('accepts a create when the scope admits no rows for the caller', async () => {
      const accepted = await call(queue.handlers.collection.POST, 'POST', '/api/queue', {
        actor: anonymousActor,
        body: { title: 'Anonymous submission' },
      });
      assert.equal(accepted.status, 201);
      assert.equal(await Note.countBy({ title: 'Anonymous submission' }), 1);
    });

    it('still scopes the lookup of an update', async () => {
      const response = await call(queue.handlers.detail.PATCH, 'PATCH', '/x', {
        actor: ALICE,
        params: { id: String(aliceFirst) },
        body: { title: 'Edited' },
      });
      assert.equal(response.status, 404);
    });

    it('requires a reason', () => {
      assert.throws(
        () => scopedBy(approved, { checkWrites: false, reason: ' ' }),
        (error: unknown) =>
          error instanceof Error && 'code' in error && error.code === 'invalid_scope',
      );
    });
  });
});
