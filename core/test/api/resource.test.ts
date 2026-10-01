/**
 * Tests for `createResourceHandlers`: the collection and detail handlers'
 * validation, serialization, pagination, authorization, and error envelopes.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defineSerializer } from '../../src/api/serialization.js';
import { integer, string } from '../../src/api/validation.js';
import type { RequestContext } from '../../src/contracts/http.js';
import { EMPTY_QUERY } from '../../src/api/filters.js';
import type { NormalizedQuery } from '../../src/api/filters.js';
import { createResourceHandlers } from '../../src/api/resource.js';
import { fixtureRoutes } from '../fixtures/route-sources.js';
import { createApp } from '../../src/server/app.js';
import { writeFixture } from '../fixtures/app.js';
import type {
  ResourceAuthorize,
  CollectionHandlers,
  DetailHandlers,
  ResourceAction,
  ResourceHandler,
  ResourceHandlers,
  ResourceStore,
} from '../../src/api/resource.js';
import { anonymousActor, type Actor, type UserPrincipal } from '../../src/security/principal.js';
import { createRootTrace } from '../../src/context/trace-context.js';
import { createTestUser } from '../../src/testing/fixtures.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface UserRow {
  id: number;
  email: string;
  password: string;
  name?: string;
  ownerId?: string;
}

type UserInput = { email: string; password: string; name?: string };

/** A serializer with a readOnly id and a writeOnly password. */
const userSerializer = defineSerializer({
  id: { schema: integer(), readOnly: true },
  email: string({ min: 1 }),
  password: { schema: string({ min: 8 }), writeOnly: true },
  name: string({ optional: true }),
});

/** An API route whose resource store fails, mounted through `createApp`. */
const distDir = fileURLToPath(new URL('../../', import.meta.url));
const resourceAppRoot = mkdtempSync(join(distDir, 'resource-errors-'));
after(() => rmSync(resourceAppRoot, { recursive: true, force: true }));
writeFixture(
  resourceAppRoot,
  'api/users.mjs',
  `import { createResourceHandlers } from '${pathToFileURL(join(distDir, 'src/api/resource.js')).href}';
const { collection } = createResourceHandlers({
  serializer: { validate: (value) => value, toRepresentation: (record) => record },
  store: { count: async () => { throw new Error('secret store failure'); }, list: async () => [] },
  authorize: async () => true,
});
export const GET = collection.GET;
export const authorize = () => true;
`,
);
const resourceAppManifest = fixtureRoutes(resourceAppRoot);

const USER: UserPrincipal = createTestUser({ id: 'u1' });

const allowAll: ResourceAuthorize<UserRow> = async () => true;
const denyAll: ResourceAuthorize<UserRow> = async () => false;

function makeRequest(method: string, url: string, body?: string): Request {
  return new Request(url, { method, body });
}

function makeContext(
  request: Request,
  params: Record<string, string> = {},
  actor: Actor = anonymousActor,
): RequestContext {
  return { request, url: new URL(request.url), params, actor, trace: createRootTrace() };
}

/** Unscoped in-memory store; records method calls for deny-path assertions. */
function createMemoryStore(seed: UserRow[] = []) {
  const rows = new Map<string, UserRow>();
  const calls: string[] = [];
  let nextId = 1;
  for (const row of seed) {
    rows.set(String(row.id), row);
    nextId = Math.max(nextId, row.id + 1);
  }

  const store: ResourceStore<UserRow, UserInput> = {
    async count() {
      calls.push('count');
      return rows.size;
    },
    async list(offset, limit) {
      calls.push('list');
      return [...rows.values()].slice(offset, offset + limit);
    },
    async get(id) {
      calls.push('get');
      return rows.get(id) ?? null;
    },
    async create(data) {
      calls.push('create');
      const row: UserRow = { id: nextId++, ...data };
      rows.set(String(row.id), row);
      return row;
    },
    async update(id, data) {
      calls.push('update');
      const existing = rows.get(id);
      if (existing === undefined) {
        return null;
      }
      const updated: UserRow = { ...existing, ...data, id: existing.id };
      rows.set(id, updated);
      return updated;
    },
    async delete(id) {
      calls.push('delete');
      rows.delete(id);
    },
  };

  return { store, rows, calls };
}

/** Store that scopes `count`/`list` to the signed-in user's id. */
function createScopedStore(seed: UserRow[]) {
  const data = new Map<string, UserRow>();
  let nextId = 1;
  for (const row of seed) {
    data.set(String(row.id), row);
    nextId = Math.max(nextId, row.id + 1);
  }

  const ownerOf = (context: RequestContext): string | undefined =>
    context.actor.kind === 'user' ? context.actor.id : undefined;

  const store: ResourceStore<UserRow, UserInput> = {
    async count(context) {
      const owner = ownerOf(context);
      return [...data.values()].filter((row) => owner === undefined || row.ownerId === owner)
        .length;
    },
    async list(offset, limit, context) {
      const owner = ownerOf(context);
      const scoped = [...data.values()].filter(
        (row) => owner === undefined || row.ownerId === owner,
      );
      return scoped.slice(offset, offset + limit);
    },
    async get(id) {
      return data.get(id) ?? null;
    },
    async create(input) {
      const row: UserRow = { id: nextId++, ...input };
      data.set(String(row.id), row);
      return row;
    },
    async update(id, input) {
      const existing = data.get(id);
      if (existing === undefined) {
        return null;
      }
      const updated: UserRow = { ...existing, ...input, id: existing.id };
      data.set(id, updated);
      return updated;
    },
    async delete(id) {
      data.delete(id);
    },
  };

  return store;
}

function userRow(id: number, overrides: Partial<UserRow> = {}): UserRow {
  return { id, email: `user${id}@example.com`, password: 'secret123', ...overrides };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createResourceHandlers', () => {
  it('returns method-keyed handlers without needing an HTTP server', async () => {
    const { store } = createMemoryStore([userRow(1)]);
    const handlers: ResourceHandlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const collection: CollectionHandlers = handlers.collection;
    const detail: DetailHandlers = handlers.detail;
    const listHandler: ResourceHandler = collection.GET;

    assert.equal(typeof listHandler, 'function');
    assert.equal(typeof collection.POST, 'function');
    assert.equal(typeof detail.GET, 'function');
    assert.equal(typeof detail.PATCH, 'function');
    assert.equal(typeof detail.DELETE, 'function');
  });

  it('authorizes with the correct action names, general then object-level', async () => {
    const { store } = createMemoryStore([userRow(1)]);
    const actions: ResourceAction[] = [];
    const authorize: ResourceAuthorize<UserRow> = async (_context, action) => {
      actions.push(action);
      return true;
    };
    const handlers = createResourceHandlers({ serializer: userSerializer, store, authorize });

    const list = makeRequest('GET', 'https://x.test/api/users');
    await handlers.collection.GET(list, makeContext(list));
    assert.deepEqual(actions.splice(0), ['list']);

    const detail = makeRequest('GET', 'https://x.test/api/users/1');
    await handlers.detail.GET(detail, makeContext(detail, { id: '1' }));
    assert.deepEqual(actions.splice(0), ['retrieve', 'retrieve']);

    const create = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'n@x.test', password: 'secret123' }),
    );
    await handlers.collection.POST(create, makeContext(create));
    assert.deepEqual(actions.splice(0), ['create']);
  });

  it('denies by default without touching the store', async () => {
    const { store, calls } = createMemoryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: denyAll,
    });

    const list = makeRequest('GET', 'https://x.test/api/users');
    assert.equal((await handlers.collection.GET(list, makeContext(list))).status, 403);

    const detail = makeRequest('GET', 'https://x.test/api/users/1');
    assert.equal((await handlers.detail.GET(detail, makeContext(detail, { id: '1' }))).status, 403);

    const create = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'n@x.test', password: 'secret123' }),
    );
    assert.equal((await handlers.collection.POST(create, makeContext(create))).status, 403);

    const remove = makeRequest('DELETE', 'https://x.test/api/users/1');
    assert.equal(
      (await handlers.detail.DELETE(remove, makeContext(remove, { id: '1' }))).status,
      403,
    );

    assert.deepEqual(calls, []);
  });

  it('denies when authorize resolves a truthy non-boolean value', async () => {
    for (const value of [1, 'yes', {}, []]) {
      const { store, calls } = createMemoryStore([userRow(1)]);
      const authorize = (async () => value) as unknown as ResourceAuthorize<UserRow>;
      const handlers = createResourceHandlers({ serializer: userSerializer, store, authorize });

      const request = makeRequest('GET', 'https://x.test/api/users');
      const response = await handlers.collection.GET(request, makeContext(request));
      assert.equal(response.status, 403, JSON.stringify(value));
      assert.deepEqual(calls, [], `store touched for ${JSON.stringify(value)}`);
    }
  });

  it('denies when authorize throws, without touching the store', async () => {
    const { store, calls } = createMemoryStore([userRow(1)]);
    const authorize: ResourceAuthorize<UserRow> = async () => {
      throw new Error('boom');
    };
    const handlers = createResourceHandlers({ serializer: userSerializer, store, authorize });

    const request = makeRequest('GET', 'https://x.test/api/users');
    const response = await handlers.collection.GET(request, makeContext(request));
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);
  });

  it('scopes list and count to the caller via the store context', async () => {
    const store = createScopedStore([
      { ...userRow(1), ownerId: 'u1' },
      { ...userRow(2), ownerId: 'u2' },
      { ...userRow(3), ownerId: 'u1' },
    ]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users?page=1&pageSize=100');
    const response = await handlers.collection.GET(request, makeContext(request, {}, USER));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.count, 2);
    assert.equal(body.results.length, 2);
    assert.deepEqual(
      body.results.map((row: { id: number }) => row.id).sort((a: number, b: number) => a - b),
      [1, 3],
    );
    assert.ok(body.results.every((row: Record<string, unknown>) => !('password' in row)));
  });

  it('fetches then object-level authorizes before serializing on detail', async () => {
    const { store } = createMemoryStore([userRow(1), userRow(2)]);
    const authorize: ResourceAuthorize<UserRow> = async (_context, _action, resource) =>
      resource === undefined || resource.id === 1;
    const handlers = createResourceHandlers({ serializer: userSerializer, store, authorize });

    const allowed = makeRequest('GET', 'https://x.test/api/users/1');
    assert.equal(
      (await handlers.detail.GET(allowed, makeContext(allowed, { id: '1' }))).status,
      200,
    );

    const denied = makeRequest('GET', 'https://x.test/api/users/2');
    assert.equal((await handlers.detail.GET(denied, makeContext(denied, { id: '2' }))).status, 403);
  });

  it('allowlists response fields and hides the writeOnly password', async () => {
    const { store } = createMemoryStore([
      { ...userRow(1), password: 'hunter2-secret', name: 'Ada', ownerId: 'u9' },
    ]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users/1');
    const response = await handlers.detail.GET(request, makeContext(request, { id: '1' }));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, { id: 1, email: 'user1@example.com', name: 'Ada' });
    assert.ok(!('password' in body));
    assert.ok(!('ownerId' in body));
  });

  it('creates a record and returns 201 with the representation', async () => {
    const { store, rows } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'new@example.com', password: 'hunter2-secret' }),
    );
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.email, 'new@example.com');
    assert.equal(typeof body.id, 'number');
    assert.ok(!('password' in body));
    assert.equal(rows.get(String(body.id))?.password, 'hunter2-secret');
  });

  it('applies a partial update without defaulting or overwriting absent fields', async () => {
    const { store, rows } = createMemoryStore([{ ...userRow(1), name: 'Ada' }]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest(
      'PATCH',
      'https://x.test/api/users/1',
      JSON.stringify({ name: 'Grace' }),
    );
    const response = await handlers.detail.PATCH(request, makeContext(request, { id: '1' }));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.name, 'Grace');
    assert.equal(body.email, 'user1@example.com');
    assert.ok(!('password' in body));
    assert.equal(rows.get('1')?.password, 'secret123');
  });

  it('rejects unknown fields with a 422 and value-free messages', async () => {
    const { store } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const secret = 'hunter2-secret';
    const request = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'a@b.c', password: secret, admin: true }),
    );
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 422);
    const body = await response.json();
    const unknown = body.issues.find((issue: { code: string }) => issue.code === 'unknown_field');
    assert.deepEqual(unknown.path, ['admin']);
    assert.ok(!JSON.stringify(body).includes(secret));
  });

  it('rejects a missing required field with a 422', async () => {
    const { store } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'a@b.c' }),
    );
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 422);
    const body = await response.json();
    assert.ok(body.issues.some((issue: { code: string }) => issue.code === 'required'));
  });

  it('returns a generic 422 for malformed JSON', async () => {
    const { store } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('POST', 'https://x.test/api/users', '{ not json');
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.code, 'request.invalid');
    assert.equal(body.issues[0].code, 'invalid_json');
  });

  it('caps an oversized pageSize at the configured bound', async () => {
    const rows = Array.from({ length: 250 }, (_, index) => userRow(index + 1));
    const { store } = createMemoryStore(rows);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users?page=1&pageSize=1000000');
    const response = await handlers.collection.GET(request, makeContext(request));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.count, 250);
    assert.equal(body.pageSize, 100);
    assert.equal(body.results.length, 100);
    assert.equal(body.next, 2);
    assert.equal(body.previous, null);
  });

  it('rejects non-canonical page/pageSize strings with a 422', async () => {
    const { store } = createMemoryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    for (const query of [
      'page=2.5',
      'page=1e3',
      'page=0',
      'page=-1',
      'page=Infinity',
      'page=NaN',
      'pageSize=abc',
      'pageSize=1.0',
      'pageSize=+10',
    ]) {
      const request = makeRequest('GET', `https://x.test/api/users?${query}`);
      const response = await handlers.collection.GET(request, makeContext(request));
      assert.equal(response.status, 422, `expected 422 for ${query}`);
    }
  });

  it('rejects bodies larger than maxJsonBytes via the streamed reader', async () => {
    const { store } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
      maxJsonBytes: 16,
    });

    const request = makeRequest(
      'POST',
      'https://x.test/api/users',
      JSON.stringify({ email: 'a@b.c', password: 'x'.repeat(100) }),
    );
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'request.too_large');
  });

  it('rejects an oversized declared content-length before reading the body', async () => {
    const { store, calls } = createMemoryStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const headers = new Headers({ 'content-length': '100000' });
    const request = new Request('https://x.test/api/users', {
      method: 'POST',
      headers,
      body: '{}',
    });
    const response = await handlers.collection.POST(request, makeContext(request));

    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'request.too_large');
    assert.ok(!calls.includes('create'));
  });

  it('rethrows an unexpected store error so the app error handler reports it', async () => {
    const failure = new Error('secret db connection refused');
    const store: ResourceStore<UserRow, UserInput> = {
      async count() {
        throw failure;
      },
      async list() {
        return [];
      },
      async get() {
        return null;
      },
      async create() {
        return userRow(1);
      },
      async update() {
        return null;
      },
      async delete() {},
    };
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users');
    await assert.rejects(
      async () => handlers.collection.GET(request, makeContext(request)),
      (error: unknown) => error === failure,
    );
  });

  it('reaches onError through createApp with a value-free 500 problem', async () => {
    const reported: unknown[] = [];
    const app = await createApp({
      manifest: resourceAppManifest,
      onError: (error) => void reported.push(error),
    });

    const response = await app.fetch(new Request('http://localhost/api/users'));

    assert.equal(response.status, 500);
    const { traceId, ...body } = await response.json();
    assert.match(traceId, /^[0-9a-f]{32}$/);
    assert.deepEqual(body, { type: 'about:blank', title: 'Internal Server Error', status: 500 });
    assert.ok(!JSON.stringify(body).includes('secret'));
    assert.equal(reported.length, 1);
    assert.equal((reported[0] as Error).message, 'secret store failure');
  });

  it('returns 404 for a missing record', async () => {
    const { store } = createMemoryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users/999');
    const response = await handlers.detail.GET(request, makeContext(request, { id: '999' }));

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'The requested resource was not found.',
      code: 'request.not_found',
    });
  });

  it('deletes a record and returns 204 with no content', async () => {
    const { store, rows } = createMemoryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('DELETE', 'https://x.test/api/users/1');
    const response = await handlers.detail.DELETE(request, makeContext(request, { id: '1' }));

    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(rows.has('1'), false);
  });
});

describe('createResourceHandlers search, sort, and filter', () => {
  /** A store that records the query each call received and applies its eq filters. */
  function createQueryStore(seed: UserRow[]) {
    const { store } = createMemoryStore(seed);
    const queries: Array<{ method: 'count' | 'list'; query: NormalizedQuery }> = [];
    const matches = (row: UserRow, query: NormalizedQuery): boolean =>
      query.filterClauses.every(
        (clause) => clause.operator !== 'eq' || row[clause.field as keyof UserRow] === clause.value,
      );
    const queryStore: ResourceStore<UserRow, UserInput> = {
      ...store,
      async count(_context, query) {
        queries.push({ method: 'count', query });
        return seed.filter((row) => matches(row, query)).length;
      },
      async list(offset, limit, _context, query) {
        queries.push({ method: 'list', query });
        return seed.filter((row) => matches(row, query)).slice(offset, offset + limit);
      },
    };
    return { store: queryStore, queries };
  }

  it('hands count and list the same parsed query object', async () => {
    const seed = [userRow(1, { name: 'ann' }), userRow(2, { name: 'bob' })];
    const { store, queries } = createQueryStore(seed);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
      filters: { fields: { name: { type: 'string' }, id: { type: 'integer' } } },
    });

    const request = makeRequest(
      'GET',
      'https://x.test/api/users?filter[name]=bob&sort=-id&search=example',
    );
    const response = await handlers.collection.GET(request, makeContext(request));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.count, 1);
    assert.deepEqual(
      body.results.map((row: { id: number }) => row.id),
      [2],
    );
    assert.equal(queries.length, 2);
    assert.equal(queries[0]!.query, queries[1]!.query);
    assert.deepEqual(queries[0]!.query.filterClauses, [
      { field: 'name', operator: 'eq', value: 'bob' },
    ]);
    assert.deepEqual(queries[0]!.query.sorts, [{ field: 'id', direction: 'desc' }]);
    assert.equal(queries[0]!.query.search, 'example');
  });

  it('rejects an undeclared filter field with a value-free 422 before the store runs', async () => {
    const { store, queries } = createQueryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
      filters: { fields: { name: { type: 'string' } } },
    });

    const request = makeRequest('GET', 'https://x.test/api/users?filter[password]=x');
    const response = await handlers.collection.GET(request, makeContext(request));

    assert.equal(response.status, 422);
    assert.equal(queries.length, 0);
    const text = await response.text();
    assert.ok(!text.includes('password'), 'the undeclared field name must not be echoed');
  });

  it('passes EMPTY_QUERY and ignores filter parameters without filter options', async () => {
    const { store, queries } = createQueryStore([userRow(1, { name: 'ann' })]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });

    const request = makeRequest('GET', 'https://x.test/api/users?filter[name]=bob&sort=x');
    const response = await handlers.collection.GET(request, makeContext(request));

    assert.equal(response.status, 200);
    assert.equal((await response.json()).count, 1);
    assert.equal(queries[0]!.query, EMPTY_QUERY);
    assert.equal(queries[1]!.query, EMPTY_QUERY);
  });

  it('rejects a page past the offset cap with a 422 before the store runs', async () => {
    const { store, queries } = createQueryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
      pagination: { maxOffset: 100 },
    });

    const request = makeRequest('GET', 'https://x.test/api/users?page=7&pageSize=20');
    const response = await handlers.collection.GET(request, makeContext(request));

    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.issues[0].code, 'page_too_deep');
    assert.equal(queries.length, 0);
  });
});

describe('resource handlers reuse the authorized row', () => {
  function recordStore() {
    const { store, rows, calls } = createMemoryStore([userRow(1)]);
    const withRecords: ResourceStore<UserRow, UserInput> = {
      ...store,
      async updateRecord(record, data) {
        calls.push('updateRecord');
        const updated: UserRow = { ...record, ...data, id: record.id };
        rows.set(String(record.id), updated);
        return updated;
      },
      async deleteRecord(record) {
        calls.push('deleteRecord');
        rows.delete(String(record.id));
      },
    };
    return { store: withRecords, rows, calls };
  }

  it('hands the fetched row to updateRecord instead of reloading it by id', async () => {
    const { store, calls } = recordStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });
    const request = makeRequest(
      'PATCH',
      'https://x.test/api/users/1',
      JSON.stringify({ name: 'G' }),
    );
    const response = await handlers.detail.PATCH(request, makeContext(request, { id: '1' }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).name, 'G');
    assert.deepEqual(calls, ['get', 'updateRecord']);
  });

  it('hands the fetched row to deleteRecord instead of deleting by id', async () => {
    const { store, rows, calls } = recordStore();
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });
    const request = makeRequest('DELETE', 'https://x.test/api/users/1');
    const response = await handlers.detail.DELETE(request, makeContext(request, { id: '1' }));
    assert.equal(response.status, 204);
    assert.equal(rows.has('1'), false);
    assert.deepEqual(calls, ['get', 'deleteRecord']);
  });

  it('falls back to update/delete by id for a store without record methods', async () => {
    const { store, calls } = createMemoryStore([userRow(1)]);
    const handlers = createResourceHandlers({
      serializer: userSerializer,
      store,
      authorize: allowAll,
    });
    const request = makeRequest(
      'PATCH',
      'https://x.test/api/users/1',
      JSON.stringify({ name: 'G' }),
    );
    await handlers.detail.PATCH(request, makeContext(request, { id: '1' }));
    assert.deepEqual(calls, ['get', 'update']);
  });
});
