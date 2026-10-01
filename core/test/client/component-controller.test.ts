/**
 * Browser-safe component-state controller tests.
 *
 * These exercise the pure client model and wire protocol against injected
 * fetch doubles; no DOM, Preact, or live server is involved. Snapshot tokens
 * are hand-built base64url bodies (signatures are never verified client-side).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { JsonObject } from '../../src/contracts/http.js';
import {
  COMPONENT_UPDATE_ENDPOINT,
  COMPONENT_UPLOAD_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_HEADER,
  REFRESH_ACTION,
  UPLOAD_REFERENCE_KEY,
} from '../../src/server-components/protocol.js';
import {
  ComponentController,
  ComponentControllerError,
  type ComponentFetch,
  type ComponentFetchInit,
  type ComponentRender,
  parseRetryAfter,
} from '../../src/client/component-controller.js';
import type {
  ComponentUploadFile,
  ComponentUploadProgress,
} from '../../src/client/component-upload.js';
import { ComponentSnapshotError, decodePublicSnapshot } from '../../src/client/decoding/props.js';
import { fakeUploadXhrFactory, testFile, ticketResponse } from './upload-xhr.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORIGIN = 'http://localhost';

function makeToken(payload: Record<string, unknown>): string {
  return `${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.${'A'.repeat(43)}`;
}

function snapshotPayload(
  state: JsonObject = { title: 'hello', count: 0 },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    component: 'Counter',
    id: 'id-1',
    state,
    page: { path: '/Counter', params: {} },
    origin: ORIGIN,
    subject: null,
    expiresAt: Date.now() + 3_600_000,
    ...overrides,
  };
}

function tokenFor(state: JsonObject): string {
  return makeToken(snapshotPayload(state));
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function successResponse(sequence: number, state: JsonObject, html = '<p>ok</p>'): Response {
  return jsonResponse(200, {
    kind: 'render',
    sequence,
    snapshot: tokenFor(state),
    html,
    render: `render-${sequence}`,
  });
}

interface FetchCall {
  readonly url: string;
  readonly init: ComponentFetchInit;
  readonly body: Record<string, unknown>;
}

/** A fetch double whose `handler` answers everything but a request for an upload ticket. */
function makeFetch(
  handler: (
    body: Record<string, unknown>,
    init: ComponentFetchInit,
  ) => Promise<Response> | Response,
): { fetch: ComponentFetch; calls: FetchCall[]; tickets: FetchCall[] } {
  const calls: FetchCall[] = [];
  const tickets: FetchCall[] = [];
  const fetch: ComponentFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (url === COMPONENT_UPLOAD_TICKET_ENDPOINT) {
      tickets.push({ url, init, body });
      return ticketResponse(`ticket-${tickets.length}`);
    }
    calls.push({ url, init, body });
    return handler(body, init);
  };
  return { fetch, calls, tickets };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function baseOptions(
  overrides: Partial<ConstructorParameters<typeof ComponentController>[0]> = {},
) {
  return {
    snapshot: tokenFor({ title: 'hello', count: 0 }),
    origin: ORIGIN,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// decodePublicSnapshot
// ---------------------------------------------------------------------------

describe('decodePublicSnapshot', () => {
  it('decodes state and provenance without verifying the signature', () => {
    const payload = snapshotPayload();
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const first = decodePublicSnapshot(`${encoded}.${'A'.repeat(43)}`);
    const second = decodePublicSnapshot(`${encoded}.${'B'.repeat(43)}`);
    assert.deepEqual(first.state, { title: 'hello', count: 0 });
    assert.equal(first.component, 'Counter');
    assert.equal(first.origin, ORIGIN);
    assert.deepEqual(second.state, first.state);
  });

  it('rejects a token with no separator', () => {
    assert.throws(() => decodePublicSnapshot('not-a-token'), ComponentSnapshotError);
  });

  it('rejects non-base64url payload bytes', () => {
    assert.throws(() => decodePublicSnapshot('not base64!.AAAA'), ComponentSnapshotError);
  });

  it('rejects a payload that is not JSON', () => {
    const token = `${Buffer.from('plain text', 'utf8').toString('base64url')}.${'A'.repeat(43)}`;
    assert.throws(() => decodePublicSnapshot(token), ComponentSnapshotError);
  });

  it('rejects a snapshot with an unexpected version', () => {
    assert.throws(
      () => decodePublicSnapshot(makeToken(snapshotPayload({}, { v: 2 }))),
      ComponentSnapshotError,
    );
  });

  it('rejects prototype-polluting keys in the snapshot body', () => {
    const state = JSON.parse('{"__proto__":{"polluted":true}}') as JsonObject;
    assert.throws(
      () => decodePublicSnapshot(makeToken(snapshotPayload(state))),
      ComponentSnapshotError,
    );
  });

  it('rejects a snapshot body nested past the depth bound', () => {
    let nested: unknown = {};
    for (let i = 0; i < 70; i += 1) {
      nested = { a: nested };
    }
    assert.throws(
      () => decodePublicSnapshot(makeToken(snapshotPayload(nested as JsonObject))),
      ComponentSnapshotError,
    );
  });

  it('rejects an oversized token before decoding it', () => {
    const huge = `${'A'.repeat(600 * 1024)}.${'A'.repeat(43)}`;
    assert.throws(() => decodePublicSnapshot(huge), ComponentSnapshotError);
  });
});

// ---------------------------------------------------------------------------
// ComponentController
// ---------------------------------------------------------------------------

describe('ComponentController', () => {
  it('rejects a cross-origin endpoint at construction', () => {
    const { fetch } = makeFetch(() => successResponse(1, {}));
    assert.throws(
      () =>
        new ComponentController(baseOptions({ endpoint: 'https://evil.example/update', fetch })),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'invalid_options',
    );
  });

  it('rejects an invalid origin', () => {
    assert.throws(
      () => new ComponentController(baseOptions({ origin: 'not-an-origin' })),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'invalid_options',
    );
  });

  it('calls the browser default fetch through a bound wrapper (no Illegal invocation)', async () => {
    // The browser default is `globalThis.fetch`, a `Window` method that throws
    // "Illegal invocation" when called detached. The controller must wrap it in
    // an arrow so a dispatch with no injected `fetch` still reaches the network.
    const originalFetch = globalThis.fetch;
    const fakeWindow = {
      async fetch(_url: string): Promise<Response> {
        // A real `Window`-bound `fetch` throws when `this` is not the window.
        if (this !== fakeWindow) {
          throw new TypeError('Illegal invocation');
        }
        return successResponse(1, { title: 'hello', count: 0 });
      },
    };
    globalThis.fetch = fakeWindow.fetch.bind(fakeWindow) as unknown as typeof fetch;
    try {
      const controller = new ComponentController(baseOptions({}));
      const result = await controller.commit('save', {});
      assert.equal(result.status, 'applied');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('exposes the decoded initial state and updates it via setField', () => {
    const { fetch } = makeFetch(() => successResponse(1, {}));
    const controller = new ComponentController(baseOptions({ fetch }));
    assert.deepEqual(controller.state, { title: 'hello', count: 0 });
    controller.setField('title', 'world');
    assert.deepEqual(controller.state, { title: 'world', count: 0 });
  });

  it('rejects a field key that shadows an inherited property', () => {
    const { fetch } = makeFetch(() => successResponse(1, {}));
    const controller = new ComponentController(baseOptions({ fetch }));
    for (const key of ['__proto__', 'constructor', 'toString']) {
      assert.throws(
        () => controller.setField(key, 1),
        (error: unknown) =>
          error instanceof ComponentControllerError && error.code === 'invalid_args',
      );
    }
  });

  it('diffs state, sends one same-origin request, and applies the server state', async () => {
    const { fetch, calls } = makeFetch((body) =>
      successResponse(body.sequence as number, { title: 'bye', count: 0 }),
    );
    const renders: ComponentRender[] = [];
    const controller = new ComponentController(
      baseOptions({ fetch, onRender: (render) => void renders.push(render) }),
    );
    const initialToken = controller.snapshot;

    controller.setField('title', 'bye');
    const result = await controller.commit('save', { by: 2 });

    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, COMPONENT_UPDATE_ENDPOINT);
    assert.equal(calls[0]!.init.credentials, 'same-origin');
    // Args are separate from the updates diff.
    assert.deepEqual(calls[0]!.body.updates, { title: 'bye' });
    assert.deepEqual(calls[0]!.body.action, { name: 'save', args: { by: 2 } });
    assert.equal(calls[0]!.body.snapshot, initialToken);
    assert.equal(calls[0]!.body.sequence, 1);
    // The applied server state replaces canonical, and onRender sees it.
    assert.deepEqual(controller.state, { title: 'bye', count: 0 });
    assert.equal(renders.length, 1);
    assert.equal(renders[0]!.html, '<p>ok</p>');
    assert.deepEqual(renders[0]!.state, { title: 'bye', count: 0 });
  });

  it('serializes actions, dispatching the next only after the prior settles', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const pending = [first, second];
    let index = 0;
    const { fetch, calls } = makeFetch(() => pending[index++]!.promise);
    const controller = new ComponentController(baseOptions({ fetch }));

    const p1 = controller.commit('first');
    const p2 = controller.commit('second');
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.body.sequence, 1);
    assert.deepEqual(calls[0]!.body.action, { name: 'first', args: {} });

    first.resolve(successResponse(1, { title: 'hello', count: 0 }, '<p>1</p>'));
    await p1;
    await flush();

    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.body.sequence, 2);
    assert.deepEqual(calls[1]!.body.action, { name: 'second', args: {} });

    second.resolve(successResponse(2, { title: 'hello', count: 0 }, '<p>2</p>'));
    await p2;
    assert.equal(p1 instanceof Promise, true);
  });

  it('preserves newer edits across success, including fields the server changed', async () => {
    const pending = deferred<Response>();
    const { fetch } = makeFetch(() => pending.promise);
    const controller = new ComponentController(baseOptions({ fetch }));

    controller.setField('title', 'submitted');
    const commit = controller.commit('save');
    await flush();
    controller.setField('title', 'newer');
    controller.setField('count', 99);

    pending.resolve(successResponse(1, { title: 'submitted', count: 5 }));
    const result = await commit;

    assert.equal(result.status, 'applied');
    // Both newer edits survive: the server is authoritative only for the state
    // it actually received, and these edits were made after the request was
    // sent, so the next action will carry them.
    assert.deepEqual(controller.state, { title: 'newer', count: 99 });
  });

  it('keeps a newer edit when the server clears a field that was unchanged at send', async () => {
    const pending = deferred<Response>();
    const { fetch, calls } = makeFetch(() => pending.promise);
    const controller = new ComponentController(baseOptions({ fetch }));

    // `title` is unchanged at send, so it is NOT part of the updates diff.
    const commit = controller.commit('save');
    await flush();
    assert.deepEqual(calls[0]!.body.updates, {});

    // The user edits `title` while the request is in flight; the server then
    // clears it. The newer local edit must survive rather than be discarded as
    // a "server-owned" field.
    controller.setField('title', 'typed-while-pending');
    pending.resolve(successResponse(1, { title: '', count: 0 }));
    const result = await commit;

    assert.equal(result.status, 'applied');
    assert.deepEqual(controller.state, { title: 'typed-while-pending', count: 0 });
  });

  it('keeps submitted and newer edits on 422 and exposes field errors', async () => {
    const pending = deferred<Response>();
    const { fetch } = makeFetch(() => pending.promise);
    const controller = new ComponentController(baseOptions({ fetch }));

    controller.setField('title', 'submitted');
    const commit = controller.commit('save');
    await flush();
    controller.setField('title', 'newer');

    pending.resolve(
      jsonResponse(422, {
        kind: 'invalid',
        sequence: 1,
        errors: { title: 'Too long' },
        html: '<p>err</p>',
        render: 'invalid-1',
      }),
    );
    const result = await commit;

    assert.equal(result.status, 'invalid');
    assert.deepEqual(result.errors, { title: 'Too long' });
    assert.deepEqual(controller.errors, { title: 'Too long' });
    assert.deepEqual(controller.state, { title: 'newer', count: 0 });
  });

  it('blocks on an unexpected status and never retries or accepts new actions', async () => {
    const errors: ComponentControllerError[] = [];
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(403, {
        kind: 'error',
        sequence: 1,
        error: { code: 'forbidden', message: 'nope' },
      }),
    );
    const controller = new ComponentController(
      baseOptions({ fetch, onError: (error) => void errors.push(error) }),
    );

    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'unexpected_status',
    );
    assert.equal(controller.blocked, true);
    await assert.rejects(
      controller.commit('b'),
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'blocked',
    );
    assert.equal(calls.length, 1);
    assert.equal(errors.length, 1);
  });

  it('reports a network failure as retryable without blocking or replaying it', async () => {
    const errors: ComponentControllerError[] = [];
    let fail = true;
    const { fetch, calls } = makeFetch((body) => {
      if (fail) {
        throw new Error('connection refused at https://internal.example/secret');
      }
      return successResponse(body.sequence as number, { title: 'hello', count: 1 });
    });
    const controller = new ComponentController(
      baseOptions({ fetch, onError: (error) => void errors.push(error) }),
    );
    controller.setField('title', 'edited');

    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'network' &&
        error.retryable &&
        !error.message.includes('internal.example') &&
        !error.message.includes('secret'),
    );
    assert.equal(controller.blocked, false);
    assert.equal(calls.length, 1, 'an action of unknown outcome is never re-sent');
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.message.includes('internal.example'), false);
    assert.equal(controller.isDirty('title'), true, 'the dirty diff survives');

    fail = false;
    await controller.commit('b');
    assert.equal(calls[1]!.body.updates && (calls[1]!.body.updates as JsonObject).title, 'edited');
  });

  it('rejects the work queued behind a transient failure', async () => {
    const { fetch } = makeFetch(() => {
      throw new Error('offline');
    });
    const controller = new ComponentController(baseOptions({ fetch }));
    const first = controller.commit('a');
    const second = controller.commit('b');
    await assert.rejects(first, (error: unknown) => (error as ComponentControllerError).retryable);
    await assert.rejects(second, (error: unknown) => (error as ComponentControllerError).retryable);
    assert.equal(controller.blocked, false);
  });

  it('treats a gateway 503 as transient even with a non-JSON body', async () => {
    const { fetch } = makeFetch(() => new Response('<html>Bad gateway</html>', { status: 503 }));
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'unavailable' &&
        error.retryable,
    );
    assert.equal(controller.blocked, false);
  });

  it('treats a 429 as a retryable rate_limited refusal carrying Retry-After, never a block', async () => {
    const { fetch } = makeFetch(
      () =>
        new Response(
          JSON.stringify({ sequence: 0, error: { code: 'rate_limited', message: 'x' } }),
          { status: 429, headers: { 'retry-after': '7' } },
        ),
    );
    const controller = new ComponentController(baseOptions({ fetch }));
    controller.setField('title', 'kept');
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'rate_limited' &&
        error.retryable &&
        error.retryAfterMs === 7000,
    );
    assert.equal(controller.blocked, false);
    assert.equal(controller.isDirty('title'), true, 'the unsent edit is kept');
  });

  it('retries a refresh after the 503 Retry-After the component boundary sends', async () => {
    let busy = true;
    const { fetch, calls } = makeFetch((body) => {
      if (busy) {
        busy = false;
        return new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
      }
      return successResponse(body.sequence as number, { title: 'hello', count: 1 });
    });
    const controller = new ComponentController(baseOptions({ fetch }));
    const started = Date.now();
    const result = await controller.refresh();
    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 2);
    // Waited the named second, not the 500 ms first backoff step (timers may
    // fire a millisecond early against the wall clock).
    assert.ok(Date.now() - started >= 990);
  });

  it('retries a rate-limited refresh: the refusal was not applied', async () => {
    let limited = true;
    const { fetch, calls } = makeFetch((body) => {
      if (limited) {
        limited = false;
        return new Response('{}', { status: 429 });
      }
      return successResponse(body.sequence as number, { title: 'hello', count: 1 });
    });
    const controller = new ComponentController(baseOptions({ fetch }));
    assert.equal((await controller.refresh()).status, 'applied');
    assert.equal(calls.length, 2);
    assert.equal(controller.blocked, false);
  });

  it('leaves a Retry-After too long to hold the queue for to the caller', async () => {
    const { fetch, calls } = makeFetch(
      () => new Response('busy', { status: 503, headers: { 'retry-after': '60' } }),
    );
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.refresh(),
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'unavailable' &&
        error.retryAfterMs === 60_000,
    );
    assert.equal(calls.length, 1, 'the caller owns a long Retry-After wait');
    assert.equal(controller.blocked, false);
  });

  it('hands every transient failure of refresh({ retry: false }) to the caller at once', async () => {
    const { fetch, calls } = makeFetch(() => {
      throw new Error('blip');
    });
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.refresh({ retry: false }),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'network' && error.retryable,
    );
    assert.equal(calls.length, 1, 'a caller that owns its backoff gets the failure unretried');
  });

  it('aborts a hung request after requestTimeoutMs and keeps the queue moving', async () => {
    let hang = true;
    const { fetch, calls } = makeFetch((body, init) => {
      if (!hang) {
        return successResponse(body.sequence as number, { title: 'hello', count: 2 });
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const controller = new ComponentController(baseOptions({ fetch, requestTimeoutMs: 20 }));
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'timeout' && error.retryable,
    );
    hang = false;
    const result = await controller.commit('b');
    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 2);
  });

  it('retries an idempotent refresh after a transient failure', async () => {
    let failures = 1;
    const { fetch, calls } = makeFetch((body) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('blip');
      }
      return successResponse(body.sequence as number, { title: 'hello', count: 3 });
    });
    const controller = new ComponentController(baseOptions({ fetch }));
    const result = await controller.refresh();
    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 2);
  });

  it('blocks with snapshot_expired when the server rejects an expired snapshot', async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, {
        kind: 'error',
        sequence: 1,
        error: { code: 'invalid_snapshot', message: 'x' },
      }),
    );
    const controller = new ComponentController(
      baseOptions({
        fetch,
        snapshot: makeToken(snapshotPayload(undefined, { expiresAt: Date.now() - 1000 })),
      }),
    );
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'snapshot_expired',
    );
    assert.equal(controller.blocked, true);
  });

  it('keeps a hard block when a fresh snapshot is rejected (no reload loop)', async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, {
        kind: 'error',
        sequence: 1,
        error: { code: 'invalid_snapshot', message: 'x' },
      }),
    );
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'unexpected_status',
    );
  });

  it('blocks on a malformed response body', async () => {
    const { fetch } = makeFetch(() => new Response('not json', { status: 200 }));
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'malformed_response',
    );
    assert.equal(controller.blocked, true);
  });

  it('blocks when the echoed sequence does not match the request', async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(200, {
        kind: 'render',
        sequence: 99,
        snapshot: tokenFor({}),
        html: '<p>x</p>',
        render: 'r',
      }),
    );
    const controller = new ComponentController(baseOptions({ fetch }));
    await assert.rejects(
      controller.commit('a'),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'sequence_mismatch',
    );
    assert.equal(controller.blocked, true);
  });

  it('never embeds the endpoint or snapshot in errors', async () => {
    const token = tokenFor({ title: 'secret-state' });
    const errors: ComponentControllerError[] = [];
    const { fetch } = makeFetch(() =>
      jsonResponse(500, {
        kind: 'error',
        sequence: 1,
        error: { code: 'internal_error', message: 'x' },
      }),
    );
    const controller = new ComponentController({
      snapshot: token,
      origin: ORIGIN,
      endpoint: '/custom/secret-endpoint',
      fetch,
      onError: (error) => void errors.push(error),
    });

    await assert.rejects(controller.commit('a'));
    assert.equal(errors.length, 1);
    const message = errors[0]!.message;
    assert.equal(message.includes('/custom/secret-endpoint'), false);
    assert.equal(message.includes(token), false);
    assert.equal(message.includes('secret-state'), false);
  });

  it('bounds the queue and rejects excess actions', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const pending = [first, second];
    let index = 0;
    const { fetch, calls } = makeFetch(() => pending[index++]!.promise);
    const controller = new ComponentController(baseOptions({ fetch, maxQueue: 1 }));

    const p1 = controller.commit('a');
    const p2 = controller.commit('b');
    await assert.rejects(
      controller.commit('c'),
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'queue_full',
    );
    await flush();
    assert.equal(calls.length, 1);

    first.resolve(successResponse(1, { title: 'hello', count: 0 }));
    await p1;
    await flush();
    assert.equal(calls.length, 2);

    second.resolve(successResponse(2, { title: 'hello', count: 0 }));
    await p2;
  });

  it('dispose aborts in-flight and queued work without stale UI callbacks', async () => {
    const calls: FetchCall[] = [];
    const signals: AbortSignal[] = [];
    const fetch: ComponentFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        calls.push({ url: _url, init, body: JSON.parse(init.body) as Record<string, unknown> });
        signals.push(init.signal);
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const renders: ComponentRender[] = [];
    const errors: ComponentControllerError[] = [];
    const controller = new ComponentController(
      baseOptions({
        fetch,
        onRender: (render) => void renders.push(render),
        onError: (error) => void errors.push(error),
      }),
    );

    const p1 = controller.commit('a');
    const p2 = controller.commit('b');
    await flush();
    assert.equal(calls.length, 1);

    controller.dispose();
    await assert.rejects(
      p1,
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'disposed',
    );
    await assert.rejects(
      p2,
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'disposed',
    );
    assert.equal(signals[0]!.aborted, true);

    await flush();
    assert.equal(renders.length, 0);
    assert.equal(errors.length, 0);
    assert.equal(calls.length, 1);

    await assert.rejects(
      controller.commit('c'),
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'disposed',
    );
    controller.dispose(); // idempotent
  });
});

describe('uploadField', () => {
  it('uploads a file and applies the returned reference to working state', async () => {
    const snapshot = tokenFor({ title: 'hello', count: 0 });
    const { factory, created } = fakeUploadXhrFactory();
    const { fetch, tickets } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(
      baseOptions({ snapshot, fetch, uploadRequest: factory }),
    );

    const file = testFile('avatar.png');
    const result = controller.uploadField('avatar', file);
    assert.equal(controller.isUploading('avatar'), true);
    await flush();
    assert.deepEqual(
      tickets.map((call) => call.body),
      [{ snapshot, field: 'avatar', size: file.size, contentType: 'image/png' }],
    );
    assert.equal(created.length, 1);
    const xhr = created[0]!;
    assert.equal(xhr.method, 'PUT');
    assert.equal(xhr.url, COMPONENT_UPLOAD_ENDPOINT);
    assert.equal(xhr.headers[COMPONENT_UPLOAD_TICKET_HEADER], 'ticket-1');
    assert.equal(xhr.headers['content-type'], 'image/png');
    assert.equal(xhr.body, file);

    xhr.respond(201, { reference: 'ref-token-1' });

    assert.deepEqual(await result, { status: 'uploaded', reference: 'ref-token-1' });
    assert.deepEqual(controller.state, {
      title: 'hello',
      count: 0,
      avatar: { [UPLOAD_REFERENCE_KEY]: 'ref-token-1' },
    });
    assert.equal(controller.isDirty('avatar'), true);
  });

  it('forwards upload progress keyed by field', async () => {
    const progress: Array<{ field: string; event: ComponentUploadProgress }> = [];
    const { factory, created } = fakeUploadXhrFactory();
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(
      baseOptions({
        fetch,
        uploadRequest: factory,
        onUploadProgress: (field, event) => void progress.push({ field, event }),
      }),
    );

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    const event = { lengthComputable: true, loaded: 50, total: 100 };
    created[0]!.upload.onprogress!(event);
    assert.equal(progress.length, 1);
    assert.equal(progress[0]!.field, 'avatar');
    assert.equal(progress[0]!.event.loaded, 50);
    assert.equal(progress[0]!.event.total, 100);
    created[0]!.respond(201, { reference: 'ref-1' });
    await upload;
  });

  it('a failed upload is non-fatal and leaves the controller usable', async () => {
    const errors: ComponentControllerError[] = [];
    const { factory, created } = fakeUploadXhrFactory();
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(
      baseOptions({ fetch, uploadRequest: factory, onError: (error) => void errors.push(error) }),
    );

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    created[0]!.respond(413, { error: { code: 'quota_exceeded' } });

    await assert.rejects(
      upload,
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'quota_exceeded' &&
        error.retryable === false,
    );
    assert.equal(controller.blocked, false);
    assert.equal(errors.length, 0); // upload failure is not reported through onError
    assert.deepEqual(controller.state, { title: 'hello', count: 0 });

    await controller.commit('save'); // the controller still accepts a normal action
    assert.equal(controller.blocked, false);
  });

  it('rejects a malformed upload response', async () => {
    const { factory, created } = fakeUploadXhrFactory();
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    created[0]!.respond(201, 'not-json');

    await assert.rejects(
      upload,
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'upload_failed',
    );
  });

  it('dispose aborts an in-flight upload', async () => {
    const { factory, created } = fakeUploadXhrFactory();
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    assert.equal(created.length, 1);
    controller.dispose();

    await assert.rejects(
      upload,
      (error: unknown) => error instanceof ComponentControllerError && error.code === 'disposed',
    );
  });

  it('runs an upload beside an in-flight action', async () => {
    const pending = deferred<Response>();
    const { fetch } = makeFetch(() => pending.promise);
    const { factory, created } = fakeUploadXhrFactory();
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const action = controller.commit('save');
    const upload = controller.uploadField('avatar', testFile());
    await flush();
    assert.equal(created.length, 1);
    created[0]!.respond(201, { reference: 'ref-1' });
    await upload;

    pending.resolve(successResponse(1, { title: 'hello', count: 0 }));
    await action;
    // The reference arrived after the request was sent, so its answer keeps it.
    assert.deepEqual(controller.state.avatar, { [UPLOAD_REFERENCE_KEY]: 'ref-1' });
    assert.equal(controller.isDirty('avatar'), true);
  });

  it('does not delay an action while an upload is in flight', async () => {
    const { fetch, calls } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const { factory, created } = fakeUploadXhrFactory();
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    await controller.commit('save');
    assert.equal(calls.length, 1);
    assert.equal(controller.isUploading('avatar'), true);

    created[0]!.respond(201, { reference: 'ref-1' });
    await upload;
    assert.equal(controller.isUploading('avatar'), false);
  });

  it('settles a stalled upload as a retryable timeout', async () => {
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const { factory, created } = fakeUploadXhrFactory();
    const controller = new ComponentController(
      baseOptions({ fetch, uploadRequest: factory, uploadTimeouts: { idleMs: 1 } }),
    );

    await assert.rejects(
      controller.uploadField('avatar', testFile()),
      (error: unknown) =>
        error instanceof ComponentControllerError &&
        error.code === 'timeout' &&
        error.retryable === true,
    );
    assert.equal(created[0]!.aborted, true);
    assert.equal(controller.blocked, false);
  });

  it('supersedes an upload with a newer file for its field', async () => {
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const { factory, created } = fakeUploadXhrFactory();
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const first = assert.rejects(
      controller.uploadField('avatar', testFile('a.png')),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'upload_superseded',
    );
    await flush();
    const second = controller.uploadField('avatar', testFile('b.png'));
    await first;
    const settled = controller.uploadsSettled(['avatar', 'other']);
    await flush();
    created[1]!.respond(201, { reference: 'ref-b' });
    assert.equal((await second).reference, 'ref-b');
    assert.equal(await settled, true);
    assert.deepEqual(controller.state.avatar, { [UPLOAD_REFERENCE_KEY]: 'ref-b' });
  });

  it('refuses timeouts that bound nothing', () => {
    for (const uploadTimeouts of [{ idleMs: 0 }, { totalMs: Number.NaN }, [] as never]) {
      assert.throws(
        () => new ComponentController(baseOptions({ uploadTimeouts })),
        (error: unknown) =>
          error instanceof ComponentControllerError && error.code === 'invalid_options',
      );
    }
  });

  it('serializes the uploaded reference into the next action', async () => {
    const { fetch, calls } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const { factory, created } = fakeUploadXhrFactory();
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    const upload = controller.uploadField('avatar', testFile());
    await flush();
    created[0]!.respond(201, { reference: 'ref-1' });
    await upload;

    await controller.commit('save');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.body.updates, { avatar: { [UPLOAD_REFERENCE_KEY]: 'ref-1' } });
  });

  it('rejects an invalid field key or file', async () => {
    const { factory } = fakeUploadXhrFactory();
    const { fetch } = makeFetch(() => successResponse(1, { title: 'hello', count: 0 }));
    const controller = new ComponentController(baseOptions({ fetch, uploadRequest: factory }));

    await assert.rejects(
      controller.uploadField('__proto__', testFile()),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'invalid_args',
    );
    await assert.rejects(
      controller.uploadField('avatar', { name: '' } as unknown as ComponentUploadFile),
      (error: unknown) =>
        error instanceof ComponentControllerError && error.code === 'invalid_args',
    );
  });
});

describe('refresh and sync', () => {
  it('refresh sends a $refresh action with no dirty diff, even when the state is dirty', async () => {
    const { fetch, calls } = makeFetch((body) =>
      successResponse(body.sequence as number, { title: 'hello', count: 0 }),
    );
    const controller = new ComponentController(baseOptions({ fetch }));

    controller.setField('title', 'unsent');
    const result = await controller.refresh();

    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.body.action, { name: REFRESH_ACTION, args: {} });
    assert.deepEqual(calls[0]!.body.updates, {});
    // The unsent local edit was never sent, so it survives the refresh.
    assert.deepEqual(controller.state, { title: 'unsent', count: 0 });
  });

  it('sync sends a $refresh action with the current dirty diff', async () => {
    const { fetch, calls } = makeFetch((body) =>
      successResponse(body.sequence as number, { title: 'changed', count: 0 }),
    );
    const controller = new ComponentController(baseOptions({ fetch }));

    controller.setField('title', 'changed');
    const result = await controller.sync();

    assert.equal(result.status, 'applied');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.body.action, { name: REFRESH_ACTION, args: {} });
    assert.deepEqual(calls[0]!.body.updates, { title: 'changed' });
    // The server incorporated the edit; the state is no longer dirty.
    assert.deepEqual(controller.state, { title: 'changed', count: 0 });
    assert.equal(controller.isDirty(), false);
  });

  it('fires onInflightChange 0 → 1 → 0 around a commit', async () => {
    const pending = deferred<Response>();
    const { fetch } = makeFetch(() => pending.promise);
    const inflightChanges: number[] = [];
    const controller = new ComponentController(
      baseOptions({ fetch, onInflightChange: (n) => void inflightChanges.push(n) }),
    );

    const commit = controller.commit('save');
    await flush();
    assert.deepEqual(inflightChanges, [1]);

    pending.resolve(successResponse(1, { title: 'hello', count: 0 }));
    await commit;
    assert.deepEqual(inflightChanges, [1, 0]);
    assert.equal(controller.inflight, 0);
  });

  it('clears field errors after a later successful commit', async () => {
    const responses = [
      jsonResponse(422, {
        kind: 'invalid',
        sequence: 1,
        errors: { title: 'Too long' },
        html: '<p>err</p>',
        render: 'invalid-1',
      }),
      successResponse(2, { title: 'fixed', count: 0 }),
    ];
    let index = 0;
    const { fetch } = makeFetch(() => responses[index++]!);
    const controller = new ComponentController(baseOptions({ fetch }));

    controller.setField('title', 'x');
    const first = await controller.commit('save');
    assert.equal(first.status, 'invalid');
    assert.deepEqual(controller.errors, { title: 'Too long' });

    controller.setField('title', 'fixed');
    const second = await controller.commit('save');
    assert.equal(second.status, 'applied');
    assert.deepEqual(controller.errors, {});
  });
});

describe('parseRetryAfter', () => {
  it('reads delta-seconds and HTTP dates', () => {
    assert.equal(parseRetryAfter('0'), 0);
    assert.equal(parseRetryAfter(' 120 '), 120_000);
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now), 30_000);
    assert.equal(parseRetryAfter('Wed, 31 Dec 2025 23:00:00 GMT', now), 0, 'a past date is 0');
  });

  it('is undefined when absent or unreadable', () => {
    for (const value of [null, '', 'soon', '-1', '1.5', '99999999999999999999']) {
      assert.equal(parseRetryAfter(value), undefined, String(value));
    }
  });
});
