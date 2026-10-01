/**
 * Server-component uploads: the ticket and body lanes over the disk store.
 *
 * Covers the signed tokens, the ticket decision (component policy, size, type,
 * field, quota, anonymous opt-ins), the body lane (what is refused before a
 * byte is read, the stream bounds on a fake clock, and that a cut or failed
 * body gives its slot and reservation back), single use, `resolveUpload`, and
 * the HTTP mount. The lane boundary's refusals have their generated matrix
 * (`lane-matrix.ts`), and the store its own suite
 * (`disk-upload-store.test.ts`).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, describe, it, type TestContext } from 'node:test';

import { z } from 'zod';

import type { AppServerConfig } from '../../src/app/config/schema.js';
import type { RequestContext } from '../../src/contracts/http.js';
import {
  defineServerComponent,
  type ServerComponentDefinition,
  type ServerComponentUploadPolicy,
} from '../../src/server-components/component.js';
import { DiskUploadStore } from '../../src/server-components/disk-upload-store.js';
import { serverComponentsPlugin } from '../../src/server-components/extension.js';
import {
  COMPONENT_UPLOAD_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_HEADER,
} from '../../src/server-components/protocol.js';
import { componentRegistryFromMap } from '../../src/server-components/registry.js';
import type { LaneLimits } from '../../src/server-components/runtime/admission.js';
import {
  ComponentUploadErrors,
  createServerComponentsRuntime,
  type ServerComponentsRuntime,
  type ServerComponentsRuntimeUploads,
} from '../../src/server-components/runtime/index.js';
import { HmacComponentSigner, subjectIdOf } from '../../src/server-components/snapshot.js';
import {
  createUploadReferenceSigner,
  createUploadTicketSigner,
} from '../../src/server-components/upload-tokens.js';
import {
  UPLOAD_TICKET_TTL_MS,
  UploadError,
  uploadRefSchema,
  type UploadQuota,
  type UploadStore,
} from '../../src/server-components/uploads.js';
import { anonymousActor, type Actor } from '../../src/security/principal.js';
import { createRootTrace } from '../../src/context/trace-context.js';
import { userWithSession } from '../fixtures/actors.js';
import { createTestApp, type TestApplication } from '../../src/testing/app.js';
import { callUpload, callUploadTicket, type LaneAnswer } from './lane-calls.js';

const KEY = '0123456789abcdef0123456789abcdef';
const PREVIOUS_KEY = 'fedcba9876543210fedcba9876543210';
const ORIGIN = 'http://localhost';
const MEMBER = userWithSession('session-1');
const OTHER_SESSION = userWithSession('session-2');
const PNG = 'image/png';

/**
 * `token` with the character at `at` changed to a different one. The first
 * character of a base64url segment carries six significant bits, so the
 * result always decodes differently; overwriting the trailing characters does
 * not, since the decoder ignores the last character's unused low bits and the
 * old value may already be the replacement.
 */
function tamper(token: string, at: number): string {
  const tampered = `${token.slice(0, at)}${token[at] === 'A' ? 'B' : 'A'}${token.slice(at + 1)}`;
  assert.notEqual(tampered, token);
  return tampered;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A component with a `ref` field, and whatever upload policy it is given. */
function uploader(
  uploads: ServerComponentUploadPolicy | undefined,
  authorize: () => boolean | Promise<boolean> = () => true,
): ServerComponentDefinition<any> {
  return defineServerComponent<{ ref?: { __upload: string }; other?: string }>({
    stateSchema: z
      .object({ ref: uploadRefSchema().optional(), other: z.string().optional() })
      .strict(),
    writableKeys: ['ref'],
    initialState: () => ({}),
    authorize,
    ...(uploads === undefined ? {} : { uploads }),
    render: () => null,
  });
}

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'jsails-uploads-'));
  roots.push(root);
  return root;
}

interface FixtureOptions {
  readonly component?: ServerComponentDefinition<any>;
  readonly limits?: Partial<LaneLimits>;
  readonly uploads?: Partial<ServerComponentsRuntimeUploads>;
  /** Milliseconds a ticket verifies past its expiry. */
  readonly clockToleranceMs?: number;
  readonly store?: (store: DiskUploadStore) => UploadStore;
}

interface Fixture {
  readonly root: string;
  readonly runtime: ServerComponentsRuntime;
  readonly store: DiskUploadStore;
}

/** A runtime over a disk store in a temporary directory. */
function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = tempDir();
  const store = new DiskUploadStore({ rootDir: root });
  const tolerance =
    options.clockToleranceMs === undefined ? {} : { clockToleranceMs: options.clockToleranceMs };
  const runtime = createServerComponentsRuntime({
    components: componentRegistryFromMap({ Avatar: options.component ?? uploader({}) }),
    signer: new HmacComponentSigner({ key: KEY, ...tolerance }),
    store: options.store?.(store) ?? store,
    uploads: {
      signer: createUploadReferenceSigner({ key: KEY }),
      tickets: createUploadTicketSigner({ key: KEY, ...tolerance }),
      ...options.uploads,
    },
    ...(options.limits === undefined ? {} : { limits: { upload: options.limits } }),
  });
  return { root, runtime, store };
}

function makeSnapshot(subject: string | null, origin = ORIGIN, params = {}): string {
  return new HmacComponentSigner({ key: KEY }).sign({
    v: 1,
    component: 'Avatar',
    id: 'upload-snap-1',
    state: {},
    page: { path: '/avatar', params },
    origin,
    subject,
  });
}

function subjectOf(actor: Actor): string | null {
  return new HmacComponentSigner({ key: KEY }).subjectFor(subjectIdOf(actor));
}

/** Who a request comes from: an actor, or a client address. */
interface Caller {
  readonly actor?: Actor;
  readonly address?: string;
}

function contextOf(request: Request, caller: Caller): RequestContext {
  const { address } = caller;
  return {
    request,
    url: new URL(request.url),
    params: {},
    actor: caller.actor ?? MEMBER,
    trace: createRootTrace(),
    ...(address === undefined ? {} : { client: { via: 'socket', ip: address, bucket: address } }),
  };
}

interface TicketFields {
  readonly field?: string;
  readonly size?: unknown;
  readonly contentType?: string;
  readonly [extra: string]: unknown;
}

function askTicket(
  fixture: Fixture,
  fields: TicketFields = {},
  caller: Caller = {},
): Promise<LaneAnswer> {
  const request = new Request(`${ORIGIN}${COMPONENT_UPLOAD_TICKET_ENDPOINT}`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      snapshot: makeSnapshot(subjectOf(caller.actor ?? MEMBER)),
      field: 'ref',
      size: 5,
      contentType: PNG,
      ...fields,
    }),
  });
  return callUploadTicket(fixture.runtime, request, contextOf(request, caller));
}

async function ticketOf(
  fixture: Fixture,
  fields: TicketFields = {},
  caller: Caller = {},
): Promise<string> {
  const answer = await askTicket(fixture, fields, caller);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.ticket!;
}

function bodyRequest(
  ticket: string,
  body: Uint8Array | string | ReadableStream<Uint8Array> | null,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${COMPONENT_UPLOAD_ENDPOINT}`, {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      'content-type': PNG,
      [COMPONENT_UPLOAD_TICKET_HEADER]: ticket,
      ...headers,
    },
    body,
    duplex: 'half',
  } as RequestInit);
}

function sendBody(
  fixture: Fixture,
  ticket: string,
  body: Uint8Array | string | ReadableStream<Uint8Array> | null,
  caller: Caller = {},
  headers: Record<string, string> = {},
): Promise<LaneAnswer> {
  const request = bodyRequest(ticket, body, headers);
  return callUpload(fixture.runtime, request, contextOf(request, caller));
}

/** A whole upload: its ticket, then its body. */
async function upload(fixture: Fixture, bytes: string, caller: Caller = {}): Promise<LaneAnswer> {
  const answer = await askTicket(fixture, { size: bytes.length }, caller);
  return answer.status === 201 ? sendBody(fixture, answer.body.ticket!, bytes, caller) : answer;
}

/** A body a test feeds by hand, counting its pulls. */
function manualBody(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulls: () => number;
  readonly cancelled: () => boolean;
  send(bytes: number): void;
  end(): void;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        pulls += 1;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulls: () => pulls,
    cancelled: () => cancelled,
    send(bytes) {
      if (!cancelled) controller?.enqueue(new Uint8Array(bytes));
    },
    end: () => controller?.close(),
  };
}

/** Wait, in real time, until `ready`. */
async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Files the store holds, the ledger's and the bytes. */
function filesIn(fixture: Fixture): string[] {
  return readdirSync(fixture.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

async function collect(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function refused(answer: LaneAnswer, status: number, code: string): void {
  assert.deepEqual(
    { status: answer.status, code: answer.body.error?.code },
    { status, code },
    JSON.stringify(answer.body),
  );
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

describe('upload reference signer', () => {
  const claims = {
    uploadId: 'upload-1',
    component: 'Avatar',
    subject: null,
    owner: 'client:tag',
    field: 'ref',
    size: 12,
    contentType: PNG,
  } as const;

  it('signs a reference and verifies it back', () => {
    const signer = createUploadReferenceSigner({ key: KEY, now: () => 0 });
    const token = signer.sign(claims);
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(signer.verify(token), { ...claims, v: 1, expiresAt: 3_600_000 });
  });

  it('rejects a tampered, expired, or foreign token', () => {
    const signer = createUploadReferenceSigner({ key: KEY, now: () => 0, ttlMs: 100 });
    const token = signer.sign(claims);
    assert.throws(() => signer.verify(tamper(token, 0)), UploadError);
    assert.throws(
      () => createUploadReferenceSigner({ key: KEY, now: () => 101 }).verify(token),
      UploadError,
    );
    assert.throws(() => signer.verify(makeSnapshot(null)), UploadError);
  });

  it('rejects claims that name no owner or field', () => {
    const signer = createUploadReferenceSigner({ key: KEY });
    for (const bad of [
      { owner: 'tag' as 'client:tag' },
      { owner: 'client:../x' as const },
      { field: '' },
      { field: '__proto__' },
      { size: -1 },
    ]) {
      assert.throws(() => signer.sign({ ...claims, ...bad }), UploadError);
    }
  });

  it('verifies a reference minted under a retired key but signs with the current one', () => {
    const legacy = createUploadReferenceSigner({ key: PREVIOUS_KEY }).sign(claims);
    const rotated = createUploadReferenceSigner({ key: KEY, previousKeys: [PREVIOUS_KEY] });
    assert.equal(rotated.verify(legacy).uploadId, 'upload-1');
    const current = createUploadReferenceSigner({ key: KEY });
    assert.equal(current.verify(rotated.sign(claims)).uploadId, 'upload-1');
    assert.throws(() => current.verify(legacy), UploadError);
  });

  it('requires a key of at least 32 bytes', () => {
    assert.throws(() => createUploadReferenceSigner({ key: 'short' }), UploadError);
    assert.throws(() => createUploadTicketSigner({ key: 'short' }), UploadError);
  });
});

describe('upload ticket signer', () => {
  const claims = {
    uploadId: 'upload-1',
    component: 'Avatar',
    subject: null,
    origin: ORIGIN,
    page: { path: '/avatar', params: {} },
    owner: 'client:tag',
    field: 'ref',
    maxBytes: 12,
    contentType: PNG,
  } as const;

  it('lives a minute, and verifies a clock tolerance longer', () => {
    let now = 0;
    const signer = createUploadTicketSigner({ key: KEY, now: () => now, clockToleranceMs: 5000 });
    assert.equal(signer.ttlMs, UPLOAD_TICKET_TTL_MS);
    assert.equal(signer.validMs, UPLOAD_TICKET_TTL_MS + 5000);
    const token = signer.sign(claims);
    assert.deepEqual(signer.verify(token), { ...claims, v: 1, expiresAt: UPLOAD_TICKET_TTL_MS });
    now = signer.validMs - 1;
    assert.equal(signer.verify(token).uploadId, 'upload-1');
    now = signer.validMs;
    assert.throws(() => signer.verify(token), UploadError);
  });

  it('is no reference, and a reference is no ticket', () => {
    const tickets = createUploadTicketSigner({ key: KEY });
    const references = createUploadReferenceSigner({ key: KEY });
    assert.throws(() => references.verify(tickets.sign(claims)), UploadError);
    const reference = references.sign({ ...claims, size: 1 });
    assert.throws(() => tickets.verify(reference), UploadError);
  });

  it('refuses to mint a ticket too large for a request header', () => {
    const tickets = createUploadTicketSigner({ key: KEY });
    const secret = 's'.repeat(4096);
    assert.throws(
      () => tickets.sign({ ...claims, page: { path: '/avatar', params: { secret } } }),
      (error: unknown) =>
        error instanceof UploadError &&
        error.code === 'invalid_input' &&
        !error.message.includes('sss'),
    );
    const largest = tickets.sign({
      ...claims,
      page: { path: '/avatar', params: { slug: 's'.repeat(3500) } },
    });
    assert.ok(largest.length < 8192 - COMPONENT_UPLOAD_TICKET_HEADER.length);
  });
});

describe('uploadRefSchema', () => {
  it('accepts exactly { __upload: string }', () => {
    const schema = uploadRefSchema();
    assert.deepEqual(schema.parse({ __upload: 'token' }), { __upload: 'token' });
    for (const bad of [{}, { __upload: 123 }, { __upload: 'x', extra: true }]) {
      assert.throws(() => schema.parse(bad), z.ZodError);
    }
  });

  it('accepts the largest reference the runtime can mint', () => {
    const reference = createUploadReferenceSigner({ key: KEY }).sign({
      uploadId: 'i'.repeat(128),
      component: 'c'.repeat(255),
      subject: 's'.repeat(128),
      owner: `subject:${'s'.repeat(128)}`,
      field: 'f'.repeat(255),
      size: Number.MAX_SAFE_INTEGER,
      contentType: `${'t'.repeat(127)}/${'t'.repeat(127)}`,
    });
    assert.ok(uploadRefSchema().safeParse({ __upload: reference }).success);
  });
});

// ---------------------------------------------------------------------------
// The whole upload
// ---------------------------------------------------------------------------

describe('component upload', () => {
  it('answers a reference that resolveUpload reads back', async () => {
    const fixture = makeFixture();
    const answer = await askTicket(fixture);
    assert.equal(answer.status, 201);
    assert.equal(answer.body.expiresInMs, UPLOAD_TICKET_TTL_MS);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    const stored = await sendBody(fixture, answer.body.ticket!, 'hello');
    assert.equal(stored.status, 201, JSON.stringify(stored.body));
    const resolved = fixture.runtime.resolveUpload(stored.body.reference, {
      expectedComponent: 'Avatar',
      expectedSubjectId: subjectIdOf(MEMBER),
    });
    assert.deepEqual(
      { ...resolved, id: undefined, open: undefined, delete: undefined },
      {
        id: undefined,
        component: 'Avatar',
        subject: subjectOf(MEMBER),
        owner: `subject:${subjectOf(MEMBER)}`,
        field: 'ref',
        size: 5,
        contentType: PNG,
        open: undefined,
        delete: undefined,
      },
    );
    const stream = await resolved.open();
    assert.ok(stream);
    assert.equal(await collect(stream), 'hello');
    await resolved.delete();
    assert.equal(await resolved.open(), null);
    assert.deepEqual(filesIn(fixture), []);
  });

  it('takes a body without a declared length, shorter than declared, or empty', async () => {
    const fixture = makeFixture();
    const streamed = manualBody();
    const pending = sendBody(fixture, await ticketOf(fixture), streamed.stream);
    streamed.send(3);
    streamed.end();
    const answer = await pending;
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    const resolved = fixture.runtime.resolveUpload(answer.body.reference, {
      expectedComponent: 'Avatar',
    });
    assert.equal(resolved.size, 3);

    const empty = await sendBody(fixture, await ticketOf(fixture, { size: 0 }), null);
    assert.equal(empty.status, 201, JSON.stringify(empty.body));
  });

  it('takes one body per ticket', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    const first = await sendBody(fixture, ticket, 'hello');
    assert.equal(first.status, 201);
    refused(await sendBody(fixture, ticket, 'other'), 409, 'conflict');
    const resolved = fixture.runtime.resolveUpload(first.body.reference, {
      expectedComponent: 'Avatar',
    });
    const stream = await resolved.open();
    assert.ok(stream);
    assert.equal(await collect(stream), 'hello');
    await resolved.delete();
    refused(await sendBody(fixture, ticket, 'other'), 409, 'conflict');
  });

  it('takes one body per ticket while the first is still arriving', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    const body = manualBody();
    const first = sendBody(fixture, ticket, body.stream);
    await until(() => body.pulls() > 0);
    refused(await sendBody(fixture, ticket, 'other'), 409, 'conflict');
    body.send(5);
    body.end();
    assert.equal((await first).status, 201);
  });

  it('answers unavailable when uploads are not configured, and after close', async () => {
    const unconfigured = createServerComponentsRuntime({
      components: componentRegistryFromMap({ Avatar: uploader({}) }),
      signer: new HmacComponentSigner({ key: KEY }),
    });
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    fixture.runtime.close();
    for (const runtime of [unconfigured, fixture.runtime]) {
      const at: Fixture = { ...fixture, runtime };
      refused(await askTicket(at), 503, 'unavailable');
      refused(await sendBody(at, ticket, 'hello'), 503, 'unavailable');
    }
  });

  it('round-trips through a factory store, and refuses without a storage path', async () => {
    const asked: string[] = [];
    const fixture = makeFixture();
    const runtime = createServerComponentsRuntime({
      components: componentRegistryFromMap({ Avatar: uploader({}) }),
      signer: new HmacComponentSigner({ key: KEY }),
      store: (storagePath) => {
        asked.push(storagePath);
        return fixture.store;
      },
      uploads: {
        signer: createUploadReferenceSigner({ key: KEY }),
        tickets: createUploadTicketSigner({ key: KEY }),
      },
    });
    const at: Fixture = { ...fixture, runtime };
    refused(await askTicket(at), 503, 'unavailable');
    assert.deepEqual(asked, [], 'no store rooted at the working directory');

    const request = bodyRequest(await ticketOf(fixture), 'hello');
    const answer = await callUpload(runtime, request, {
      ...contextOf(request, {}),
      storagePath: '/srv/app/storage',
    });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    assert.deepEqual(asked, ['/srv/app/storage']);
  });
});

// ---------------------------------------------------------------------------
// The ticket
// ---------------------------------------------------------------------------

describe('component upload ticket', () => {
  it('refuses a request that is not one', async () => {
    const fixture = makeFixture();
    for (const fields of [
      { size: -1 },
      { size: 1.5 },
      { size: '5' },
      { size: Number.MAX_SAFE_INTEGER + 1 },
      { field: '' },
      { field: 'f'.repeat(256) },
      { contentType: '' },
      { snapshot: '' },
      { owner: 'subject:someone-else' },
    ]) {
      refused(await askTicket(fixture, fields), 400, 'invalid_request');
    }
    assert.deepEqual(filesIn(fixture), []);
  });

  it('refuses a component without an upload policy', async () => {
    refused(await askTicket(makeFixture({ component: uploader(undefined) })), 403, 'forbidden');
  });

  it('refuses a component that does not authorize, reserving nothing', async () => {
    const fixture = makeFixture({ component: uploader({}, () => false) });
    refused(await askTicket(fixture), 403, 'forbidden');
    assert.deepEqual(filesIn(fixture), []);
  });

  it('refuses a field that is not writable', async () => {
    const fixture = makeFixture();
    refused(await askTicket(fixture, { field: 'other' }), 403, 'forbidden');
    refused(await askTicket(fixture, { field: '__proto__' }), 403, 'forbidden');
  });

  it('holds size and type to the runtime and to the component', async () => {
    const fixture = makeFixture({
      component: uploader({ maxBytes: 100, contentTypes: ['Image/PNG', 'text/html'] }),
      uploads: { maxBytes: 1000, contentTypes: [PNG, 'image/gif'] },
    });
    assert.equal((await askTicket(fixture, { size: 100, contentType: 'IMAGE/png' })).status, 201);
    refused(await askTicket(fixture, { size: 101 }), 413, 'too_large');
    for (const contentType of ['image/gif', 'text/html', 'image/png; q=1', 'png', 'image/png\\n']) {
      refused(await askTicket(fixture, { contentType }), 415, 'unsupported_content_type');
    }
    const wide = makeFixture({
      component: uploader({ maxBytes: 5000 }),
      uploads: { maxBytes: 10 },
    });
    refused(await askTicket(wide, { size: 11 }), 413, 'too_large');
  });

  it('reserves the declared bytes, and gives unused ones back', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const fixture = makeFixture({
      uploads: { subjectQuota: { maxBytes: 100, maxFiles: 10 } },
      clockToleranceMs: 5000,
    });
    await ticketOf(fixture, { size: 60 });
    refused(await askTicket(fixture, { size: 41 }), 413, 'quota_exceeded');
    t.mock.timers.tick(UPLOAD_TICKET_TTL_MS + 4999);
    refused(await askTicket(fixture, { size: 41 }), 413, 'quota_exceeded');
    t.mock.timers.tick(1);
    await ticketOf(fixture, { size: 100 });
  });

  it('lets a ticket be used for as long as it verifies', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const fixture = makeFixture({ clockToleranceMs: 5000 });
    const ticket = await ticketOf(fixture);
    const late = await ticketOf(fixture);
    t.mock.timers.tick(UPLOAD_TICKET_TTL_MS + 4999);
    assert.equal((await sendBody(fixture, ticket, 'hello')).status, 201);
    t.mock.timers.tick(1);
    refused(await sendBody(fixture, late, 'hello'), 403, 'invalid_ticket');
  });

  it('refuses a page whose params do not fit a ticket, without echoing them', async () => {
    const fixture = makeFixture();
    const secret = 's'.repeat(4096);
    const answer = await askTicket(fixture, {
      snapshot: makeSnapshot(subjectOf(MEMBER), ORIGIN, { secret }),
    });
    refused(answer, 400, 'invalid_request');
    assert.ok(!JSON.stringify(answer.body).includes('sss'));
    assert.deepEqual(filesIn(fixture), []);
  });

  it('is bound to the subject it was minted for', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    for (const actor of [OTHER_SESSION, anonymousActor]) {
      const body = manualBody();
      refused(await sendBody(fixture, ticket, body.stream, { actor }), 403, 'invalid_ticket');
      assert.equal(body.pulls(), 0);
    }
    assert.equal((await sendBody(fixture, ticket, 'hello')).status, 201);
  });
});

// ---------------------------------------------------------------------------
// Anonymous uploads
// ---------------------------------------------------------------------------

describe('anonymous component uploads', () => {
  const quota: UploadQuota = { maxBytes: 10, maxFiles: 2, maxBytesTotal: 12 * 1024 };
  const open = uploader({ anonymous: true });

  it('are refused unless the component opts in', async () => {
    const fixture = makeFixture({ uploads: { anonymousQuota: quota } });
    refused(await askTicket(fixture, {}, { actor: anonymousActor }), 403, 'forbidden');
    assert.equal((await upload(fixture, 'hello')).status, 201, 'a session may');
  });

  it('fail the start when the component opts in and the app sets no quota', () => {
    assert.throws(
      () => makeFixture({ component: open }),
      (error: unknown) => ComponentUploadErrors.is(error, 'anonymous_quota_missing'),
    );
    assert.doesNotThrow(() => makeFixture({ component: uploader({ anonymous: false }) }));
  });

  it('are held to their client address, and to the ceiling over all of them', async () => {
    const fixture = makeFixture({ component: open, uploads: { anonymousQuota: quota } });
    const from = (address: string): Caller => ({ actor: anonymousActor, address });
    assert.equal((await upload(fixture, 'hello', from('a'))).status, 201);
    assert.equal((await upload(fixture, 'hello', from('a'))).status, 201);
    refused(await upload(fixture, 'x', from('a')), 413, 'quota_exceeded');
    assert.equal((await upload(fixture, 'hello', from('b'))).status, 201);
    refused(await upload(fixture, 'x', from('c')), 413, 'quota_exceeded');
    assert.equal((await upload(fixture, 'hello')).status, 201, 'a session is not counted');
  });

  it('hold the ceiling when many addresses upload at once', async () => {
    const fixture = makeFixture({ component: open, uploads: { anonymousQuota: quota } });
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        upload(fixture, 'hello', { actor: anonymousActor, address: `address-${n}` }),
      ),
    );
    const stored = answers.filter((answer) => answer.status === 201).length;
    assert.equal(stored, 3);
    assert.equal(
      answers.filter((answer) => answer.body.error?.code === 'quota_exceeded').length,
      answers.length - stored,
    );
  });

  it('let a visitor whose address changed use their own upload', async () => {
    const fixture = makeFixture({ component: open, uploads: { anonymousQuota: quota } });
    const ticket = await ticketOf(fixture, {}, { actor: anonymousActor, address: 'a' });
    const answer = await sendBody(fixture, ticket, 'hello', {
      actor: anonymousActor,
      address: 'b',
    });
    assert.equal(answer.status, 201);
    const resolved = fixture.runtime.resolveUpload(answer.body.reference, {
      expectedComponent: 'Avatar',
      expectedSubjectId: null,
    });
    const stream = await resolved.open();
    assert.ok(stream);
    assert.equal(await collect(stream), 'hello');
  });

  it('name no address in a ticket, a reference or a path', async () => {
    const fixture = makeFixture({ component: open, uploads: { anonymousQuota: quota } });
    const caller = { actor: anonymousActor, address: '203.0.113.7' };
    const ticket = await ticketOf(fixture, {}, caller);
    const answer = await sendBody(fixture, ticket, 'hello', caller);
    for (const token of [ticket, answer.body.reference!]) {
      const payload = Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8');
      assert.ok(!payload.includes('203.0.113.7'));
    }
    const names = readdirSync(fixture.root, { recursive: true }).map(String);
    assert.ok(names.every((name) => !name.includes('203.0.113.7')));
  });
});

// ---------------------------------------------------------------------------
// The body
// ---------------------------------------------------------------------------

describe('component upload body', () => {
  it('is refused unread without a ticket', async () => {
    const fixture = makeFixture();
    const body = manualBody();
    refused(await sendBody(fixture, '', body.stream), 400, 'invalid_request');
    assert.equal(body.pulls(), 0);
  });

  it('is refused unread when it declares more than its ticket, which stays usable', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    const body = manualBody();
    const answer = await sendBody(fixture, ticket, body.stream, {}, { 'content-length': '6' });
    refused(answer, 413, 'too_large');
    assert.equal(body.pulls(), 0);
    assert.equal((await sendBody(fixture, ticket, 'hello')).status, 201);
  });

  it('is refused unread when its type is not the ticketed one, which stays usable', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    for (const type of ['image/gif', 'image/png; charset=utf-8', '']) {
      const body = manualBody();
      const answer = await sendBody(fixture, ticket, body.stream, {}, { 'content-type': type });
      refused(answer, 415, 'unsupported_content_type');
      assert.equal(body.pulls(), 0);
    }
    assert.equal(
      (await sendBody(fixture, ticket, 'hello', {}, { 'content-type': 'Image/PNG' })).status,
      201,
    );
  });

  it('is authorized again: a component that refuses now reads nothing', async () => {
    let allowed = true;
    const fixture = makeFixture({ component: uploader({}, () => allowed) });
    const ticket = await ticketOf(fixture);
    allowed = false;
    const body = manualBody();
    refused(await sendBody(fixture, ticket, body.stream), 403, 'forbidden');
    assert.equal(body.pulls(), 0);
  });

  it('is cut past its ticket without waiting for more, and gives its reservation back', async () => {
    const fixture = makeFixture({
      uploads: { subjectQuota: { maxBytes: 5, maxFiles: 1 } },
      // A body that is waited for would never be answered within the test.
      limits: { idleMs: 2 ** 30, totalMs: 2 ** 30 },
    });
    const ticket = await ticketOf(fixture);
    const body = manualBody();
    const pending = sendBody(fixture, ticket, body.stream);
    body.send(3);
    body.send(3);
    refused(await pending, 413, 'too_large');
    assert.equal(body.cancelled(), true);
    assert.deepEqual(filesIn(fixture), []);
    assert.equal((await upload(fixture, 'hello')).status, 201);
  });

  it('gives its reservation back when the client goes away', async () => {
    const fixture = makeFixture();
    const ticket = await ticketOf(fixture);
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    refused(await sendBody(fixture, ticket, broken), 400, 'invalid_request');
    assert.deepEqual(filesIn(fixture), []);
  });

  it('takes the slots of its lane, per principal', async () => {
    const fixture = makeFixture({ limits: { maxConcurrentPerPrincipal: 1 } });
    const [held, refusedTicket] = [await ticketOf(fixture), await ticketOf(fixture)];
    const body = manualBody();
    const first = sendBody(fixture, held, body.stream);
    await until(() => body.pulls() > 0);
    refused(await sendBody(fixture, refusedTicket, 'hello'), 503, 'unavailable');
    const other = { actor: OTHER_SESSION };
    assert.equal((await upload(fixture, 'hello', other)).status, 201);
    body.send(5);
    body.end();
    assert.equal((await first).status, 201);
    assert.equal((await sendBody(fixture, refusedTicket, 'hello')).status, 201);
  });

  it('reports a store that fails and answers unavailable, value-free', async () => {
    const fixture = makeFixture({
      store: (store) => ({
        reserve: (reservation) => store.reserve(reservation),
        put: (write) => store.put(write),
        commit: () => Promise.reject(new UploadError('io_failed', 'disk is gone')),
        release: (id, owner) => store.release(id, owner),
        open: (id, owner) => store.open(id, owner),
        delete: (id, owner) => store.delete(id, owner),
      }),
    });
    const answer = await upload(fixture, 'hello');
    refused(answer, 503, 'unavailable');
    assert.equal(answer.reported.length, 1);
    assert.deepEqual(filesIn(fixture), [], 'what was written is released');
  });

  it('releases the file when its reference cannot be signed', async () => {
    const references = createUploadReferenceSigner({ key: KEY });
    const fixture = makeFixture({
      uploads: {
        signer: {
          sign() {
            throw new Error('no key');
          },
          verify: (token) => references.verify(token),
        },
        subjectQuota: { maxBytes: 5, maxFiles: 1 },
      },
    });
    const answer = await upload(fixture, 'hello');
    refused(answer, 500, 'internal_error');
    assert.equal(answer.reported.length, 1);
    assert.deepEqual(filesIn(fixture), []);
  });
});

describe('component upload body: how fast it arrives', () => {
  /** A fixture on a fake clock whose quota and lane hold one upload at a time. */
  function slowFixture(
    t: TestContext,
    limits: Partial<LaneLimits>,
    minBytesPerSecond = 1,
    store: (store: DiskUploadStore) => UploadStore = (inner) => inner,
  ): { readonly fixture: Fixture; tick(ms: number): void } {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    return {
      fixture: makeFixture({
        limits: { maxConcurrent: 1, maxConcurrentPerPrincipal: 1, ...limits },
        uploads: { subjectQuota: { maxBytes: 1000, maxFiles: 1 }, minBytesPerSecond },
        store,
      }),
      tick: (ms) => t.mock.timers.tick(ms),
    };
  }

  /** The slot and the reservation are back: the next upload gets both. */
  async function assertFree(fixture: Fixture): Promise<void> {
    assert.deepEqual(filesIn(fixture), []);
    assert.equal((await upload(fixture, 'x'.repeat(1000))).status, 201);
  }

  it('is cut when it stalls for idleMs', async (t) => {
    const { fixture, tick } = slowFixture(t, { idleMs: 1000, totalMs: 60_000 });
    const body = manualBody();
    const pending = sendBody(fixture, await ticketOf(fixture, { size: 1000 }), body.stream);
    await until(() => body.pulls() === 1);
    body.send(500);
    await until(() => body.pulls() === 2);
    tick(999);
    assert.equal(body.cancelled(), false);
    tick(1);
    refused(await pending, 503, 'timeout');
    assert.equal(body.cancelled(), true);
    await assertFree(fixture);
  });

  it('is cut when it trickles below the minimum rate', async (t) => {
    const { fixture, tick } = slowFixture(t, { idleMs: 1000, totalMs: 600_000 }, 100);
    const body = manualBody();
    const pending = sendBody(fixture, await ticketOf(fixture, { size: 1000 }), body.stream);
    let sent = 0;
    while (!body.cancelled()) {
      await until(() => body.pulls() === sent + 1);
      tick(200);
      body.send(10);
      sent += 1;
      assert.ok(sent <= 5, 'cut within the first window');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    refused(await pending, 503, 'timeout');
    await assertFree(fixture);
  });

  it('is cut at the deadline of its lane, however steadily it arrives', async (t) => {
    const writes: Promise<unknown>[] = [];
    const { fixture, tick } = slowFixture(t, { idleMs: 1000, totalMs: 5000 }, 1, (store) => ({
      reserve: (reservation) => store.reserve(reservation),
      put: (write) => {
        const written = store.put(write);
        writes.push(written);
        return written;
      },
      commit: (id, owner, size) => store.commit(id, owner, size),
      release: (id, owner) => store.release(id, owner),
      open: (id, owner) => store.open(id, owner),
      delete: (id, owner) => store.delete(id, owner),
    }));
    const body = manualBody();
    const pending = sendBody(fixture, await ticketOf(fixture, { size: 1000 }), body.stream);
    for (let chunk = 0; chunk < 10; chunk += 1) {
      await until(() => body.pulls() === chunk + 1);
      tick(500);
      body.send(10);
    }
    refused(await pending, 503, 'timeout');
    // The answer goes out at the deadline; the slot follows the write.
    await Promise.allSettled(writes);
    assert.equal(writes.length, 1);
    assert.equal(body.cancelled(), true);
    assert.deepEqual(filesIn(fixture), []);
    const ticket = await ticketOf(fixture, { size: 5 });
    let next = await sendBody(fixture, ticket, 'hello');
    while (next.body.error?.code === 'unavailable') next = await sendBody(fixture, ticket, 'hello');
    assert.equal(next.status, 201);
  });
});

// ---------------------------------------------------------------------------
// resolveUpload and options
// ---------------------------------------------------------------------------

describe('resolveUpload', () => {
  const claims = {
    uploadId: 'upload-1',
    component: 'Avatar',
    subject: 'subject-a',
    owner: 'subject:subject-a',
    field: 'ref',
    size: 1,
    contentType: PNG,
  } as const;
  const isInvalid = (error: unknown): boolean =>
    error instanceof UploadError && error.code === 'invalid_reference';

  it('rejects a reference of another component or subject, or none', () => {
    const { runtime } = makeFixture();
    const sign = createUploadReferenceSigner({ key: KEY }).sign;
    assert.throws(
      () =>
        runtime.resolveUpload(sign({ ...claims, component: 'Other' }), {
          expectedComponent: 'Avatar',
        }),
      isInvalid,
    );
    for (const expected of [
      { expectedSubject: null },
      { expectedSubjectId: subjectIdOf(MEMBER) },
    ]) {
      assert.throws(
        () => runtime.resolveUpload(sign(claims), { expectedComponent: 'Avatar', ...expected }),
        isInvalid,
      );
    }
    assert.throws(() => runtime.resolveUpload(123, { expectedComponent: 'Avatar' }), isInvalid);
  });

  it('resolves an upload from before a key rotation, for its own session only', async () => {
    const { store } = makeFixture();
    const subject = new HmacComponentSigner({ key: PREVIOUS_KEY }).subjectFor(subjectIdOf(MEMBER));
    const owner = `subject:${subject}` as const;
    await store.reserve({
      id: 'upload-1',
      owner,
      bytes: 6,
      quota: { maxBytes: 6, maxFiles: 1 },
      lifetimeMs: 1000,
    });
    const stream = Readable.from([Buffer.from('before')]);
    await store.put({ id: 'upload-1', owner, maxBytes: 6, leaseMs: 1000, stream });
    await store.commit('upload-1', owner, 6);
    const reference = createUploadReferenceSigner({ key: PREVIOUS_KEY }).sign({
      ...claims,
      subject,
      owner,
    });
    const rotated = { key: KEY, previousKeys: [PREVIOUS_KEY] };
    const runtime = createServerComponentsRuntime({
      components: componentRegistryFromMap({ Avatar: uploader({}) }),
      signer: new HmacComponentSigner(rotated),
      store,
      uploads: {
        signer: createUploadReferenceSigner(rotated),
        tickets: createUploadTicketSigner(rotated),
      },
    });
    const opened = await runtime
      .resolveUpload(reference, {
        expectedComponent: 'Avatar',
        expectedSubjectId: subjectIdOf(MEMBER),
      })
      .open();
    assert.ok(opened);
    assert.equal(await collect(opened), 'before');
    assert.throws(
      () =>
        runtime.resolveUpload(reference, {
          expectedComponent: 'Avatar',
          expectedSubjectId: subjectIdOf(OTHER_SESSION),
        }),
      isInvalid,
    );
  });
});

describe('upload options', () => {
  it('are refused when the plugin is built', () => {
    const anonymous = { maxBytesPerClient: 1, maxFilesPerClient: 1, maxBytesTotal: 1 };
    for (const uploads of [
      { retentionMs: 1000 },
      { minBytesPerSecond: 0 },
      { maxBytesPerSubject: -1 },
      { maxFilesPerSubject: 1.5 },
      { anonymous: true as unknown as typeof anonymous },
      { anonymous: { ...anonymous, maxBytesTotal: 0 } },
      { anonymous: { maxBytesPerClient: 1, maxFilesPerClient: 1 } as typeof anonymous },
    ]) {
      assert.throws(() => serverComponentsPlugin({ components: {}, uploads }), TypeError);
    }
    assert.doesNotThrow(() => serverComponentsPlugin({ components: {}, uploads: { anonymous } }));
  });

  it('are refused when the runtime is built', () => {
    const signer = createUploadReferenceSigner({ key: KEY });
    for (const uploads of [
      { tickets: signer as never, signer: undefined as never },
      { tickets: undefined as never },
      { maxBytes: 0 },
      { maxBytes: 100 * 1024 * 1024 + 1 },
      { subjectQuota: { maxBytes: 0, maxFiles: 1 } },
      { anonymousQuota: { maxBytes: 1, maxFiles: 1, maxBytesTotal: 0 } },
    ]) {
      assert.throws(() => makeFixture({ uploads }), TypeError);
    }
  });
});

// ---------------------------------------------------------------------------
// HTTP mount
// ---------------------------------------------------------------------------

describe('component uploads over HTTP', () => {
  const anonymous = {
    maxBytesPerClient: 4 * 1024 * 1024,
    maxFilesPerClient: 10,
    maxBytesTotal: 8 * 1024 * 1024,
  };

  async function withApp(
    server: AppServerConfig,
    use: (app: TestApplication, ticket: (size: number) => Promise<string>) => Promise<void>,
  ): Promise<void> {
    const app = await createTestApp({
      config: {
        rootDir: tempDir(),
        port: 0,
        storage: 'storage',
        server,
        extensions: [
          serverComponentsPlugin({
            components: { Avatar: uploader({ anonymous: true }) },
            signingKey: KEY,
            uploads: { anonymous },
          }),
        ],
      },
    });
    try {
      await use(app, async (size) => {
        const response = await app.request(COMPONENT_UPLOAD_TICKET_ENDPOINT, {
          method: 'POST',
          headers: { origin: app.origin, 'content-type': 'application/json' },
          body: JSON.stringify({
            snapshot: makeSnapshot(null, app.origin),
            field: 'ref',
            size,
            contentType: PNG,
          }),
        });
        const raw = await response.text();
        assert.equal(response.status, 201, raw);
        return (JSON.parse(raw) as { ticket: string }).ticket;
      });
    } finally {
      await app.close();
    }
  }

  function put(
    app: TestApplication,
    ticket: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
  ): Promise<Response> {
    return app.request(COMPONENT_UPLOAD_ENDPOINT, {
      method: 'PUT',
      headers: {
        origin: app.origin,
        'content-type': PNG,
        [COMPONENT_UPLOAD_TICKET_HEADER]: ticket,
      },
      body,
      duplex: 'half',
    } as RequestInit);
  }

  it('accepts an upload larger than the JSON body cap', async () => {
    await withApp({}, async (app, ticket) => {
      const bytes = new Uint8Array(1.5 * 1024 * 1024).fill(0x41);
      const response = await put(app, await ticket(bytes.length), bytes);
      const raw = await response.text();
      assert.equal(response.status, 201, raw);
      const { reference } = JSON.parse(raw) as { reference: string };
      const claims = createUploadReferenceSigner({ key: KEY }).verify(reference);
      assert.equal(claims.size, bytes.length);
      assert.equal(claims.contentType, PNG);
    });
  });

  it('lets an upload run for its lane budget, past the app handler deadline', async () => {
    const handlerTimeoutMs = 100;
    await withApp({ handlerTimeoutMs }, async (app, ticket) => {
      let sent = 0;
      // Each chunk arrives as long after the last as a handler may run.
      const slow = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, handlerTimeoutMs));
            sent += 1;
            if (sent > 5) controller.close();
            else controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      );
      const response = await put(app, await ticket(5 * 1024), slow);
      assert.equal(response.status, 201, await response.text());
    });
  });

  it("charges a visitor's ticket and body to the app's anonymous write limit", async () => {
    const rateLimit = { anonymousWrites: { limit: 1, windowMs: 60_000 } };
    await withApp({ rateLimit }, async (app, ticket) => {
      const held = await ticket(5);
      const body = manualBody();
      const refusedBody = await put(app, held, body.stream);
      assert.equal(refusedBody.status, 429);
      assert.equal(body.pulls(), 0);
      assert.match(await refusedBody.text(), /rate_limited/);
      const refusedTicket = await app.request(COMPONENT_UPLOAD_TICKET_ENDPOINT, {
        method: 'POST',
        headers: { origin: app.origin, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(refusedTicket.status, 429);
    });
  });

  it('refuses a cross-origin ticket and body', async () => {
    await withApp({}, async (app, ticket) => {
      const held = await ticket(1);
      const headers = { origin: 'https://evil.example', 'content-type': PNG };
      for (const [path, init] of [
        [COMPONENT_UPLOAD_TICKET_ENDPOINT, { method: 'POST', headers, body: '{}' }],
        [
          COMPONENT_UPLOAD_ENDPOINT,
          {
            method: 'PUT',
            headers: { ...headers, [COMPONENT_UPLOAD_TICKET_HEADER]: held },
            body: 'x',
          },
        ],
      ] as const) {
        const response = await app.request(path, init);
        assert.equal(response.status, 403);
        const body = (await response.json()) as { code: string };
        assert.equal(body.code, 'access.cross_site');
      }
    });
  });
});
