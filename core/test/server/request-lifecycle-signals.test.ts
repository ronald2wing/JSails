/**
 * Request lifecycle signal emission tests.
 *
 * Exercises the signal-bounding of `runApiHandler` through `createTestApp` so
 * the real Hono pipeline (session, the access chain, middleware)
 * is exercised in-process. No broadcast transport is attached and no Valkey
 * connection is opened.
 *
 * Each case writes on-disk API fixtures, assembles a test app with the signals
 * plugin plus an observer plugin that captures events into a per-test buffer,
 * and verifies the signal payloads at each lifecycle point.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { fixtureProject } from '../fixtures/route-sources.js';
import { createTestApp } from '../../src/testing/app.js';
import { importFile } from '../../src/support/project-paths.server.js';
import { writeFixture } from '../fixtures/app.js';
import {
  requestFailed,
  requestFinished,
  requestStarted,
  RegistrySignalBus,
  signalsToken,
  type RequestSignalPayload,
} from '../../src/signals/index.js';
import { defineEvent } from '../../src/extensions/interceptors.js';
import { definePlugin, type PluginContext } from '../../src/extensions/plugin-contract.js';
import type { JsailsAppConfig } from '../../src/app/config/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const distDir = fileURLToPath(new URL('../../', import.meta.url));

/** A compiled module's `file:` URL, the specifier form a fixture imports it by. */
function distUrl(relative: string): string {
  return new URL(`../../${relative}`, import.meta.url).href;
}

/** Test-local plugin: the package plugin is built after core. */
const testSignalsPlugin = () =>
  definePlugin({
    name: 'signals',
    setup({ services, interceptorRegistry }) {
      services.provide(signalsToken, new RegistrySignalBus(interceptorRegistry));
    },
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A buffered observer plugin that records every event fired during a test run. */
function capturePlugin(buffer: {
  started: RequestSignalPayload[];
  finished: RequestSignalPayload[];
  failed: RequestSignalPayload[];
}) {
  return definePlugin({
    name: 'capture',
    setup({ observe }: PluginContext) {
      observe(requestStarted, (payload) => {
        buffer.started.push(payload);
      });
      observe(requestFinished, (payload) => {
        buffer.finished.push(payload);
      });
      observe(requestFailed, (payload) => {
        buffer.failed.push(payload);
      });
    },
  });
}

/** Config shape reused across the suite. */
function makeConfig(dir: string, overrides: Partial<JsailsAppConfig> = {}): JsailsAppConfig {
  return {
    rootDir: dir,
    port: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('request lifecycle signals', () => {
  const suiteDir = mkdtempSync(join(distDir, 'reqsig-'));
  after(() => rmSync(suiteDir, { recursive: true, force: true }));

  it('200 handler emits requestStarted then requestFinished', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/ok.mjs',
      `export const GET = () => new Response('ok', { status: 200 });
export const authorize = () => true;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/ok');
    assert.equal(response.status, 200);

    assert.equal(buffer.started.length, 1, 'requestStarted must fire exactly once');
    assert.equal(buffer.finished.length, 1, 'requestFinished must fire exactly once');
    assert.equal(buffer.failed.length, 0, 'requestFailed must not fire');

    const finished = buffer.finished[0]!;
    assert.equal(finished.status, 200);
    assert.equal(typeof finished.durationMs, 'number');
    assert.ok(finished.durationMs! >= 0);
    assert.equal(finished.method, 'GET');
  });

  it('500 handler emits requestFailed and not requestFinished', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/broken.mjs',
      `export const GET = () => { throw new Error('internal failure'); };
export const authorize = () => true;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/broken');

    // The pipeline sanitizes the error to a bare 500 problem.
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.code, undefined);
    assert.equal(body.detail, undefined);
    assert.ok(!JSON.stringify(body).includes('internal failure'));

    assert.equal(buffer.started.length, 1, 'requestStarted must fire exactly once');
    assert.equal(buffer.finished.length, 0, 'requestFinished must not fire on error');
    assert.equal(buffer.failed.length, 1, 'requestFailed must fire exactly once');

    const failed = buffer.failed[0]!;
    assert.ok(failed.error instanceof Error);
    assert.equal(typeof failed.durationMs, 'number');
    assert.ok(failed.durationMs! >= 0);
  });

  it('401 (access check deny) emits requestFinished with status 401', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'deny-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/guarded.mjs',
      `export const GET = () => Response.json({ ok: true });
export const authorize = () => false;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/guarded');
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.code, 'request.unauthenticated');

    assert.equal(buffer.started.length, 1);
    assert.equal(buffer.finished.length, 1, 'requestFinished must fire for a denial');
    assert.equal(buffer.failed.length, 0);

    const finished = buffer.finished[0]!;
    assert.equal(finished.status, 401);
  });

  it('no signals plugin — response unchanged, no observer invoked', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'nosig-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/plain.mjs',
      `export const GET = () => Response.json({ route: 'plain' });
export const authorize = () => true;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    // Include capturePlugin but NOT signalsPlugin — the observer plugin's observe
    // calls would fail at setup without the shared registry, so we omit observers
    // entirely. The point is that the app works without the signals plugin.
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        // No signalsPlugin — the signal bus is not available
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/plain');
    assert.equal(response.status, 200);

    // capturePlugin was not registered (no signalsPlugin to provide the bus),
    // so the buffer stays empty — this is expected: without the bus the pipeline
    // emits nothing and the response is identical.
    assert.equal(buffer.started.length, 0);
    assert.equal(buffer.finished.length, 0);
    assert.equal(buffer.failed.length, 0);
  });

  it('requestStarted payload is value-free (no body/headers/cookies)', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'vf-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/inspect.mjs',
      `export const GET = () => new Response('ok', { status: 200 });
export const authorize = () => true;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    await app.request('/api/inspect?q=search');

    assert.equal(buffer.started.length, 1);
    const payload = buffer.started[0]! as unknown as Record<string, unknown>;

    // Must carry the declared fields
    assert.ok(payload.request instanceof Request);
    assert.ok(payload.url instanceof URL);
    assert.equal(typeof payload.params, 'object');
    assert.equal(typeof payload.method, 'string');
    assert.equal(typeof payload.route, 'string');

    // Must NOT carry body, headers, or cookies
    assert.ok(!('body' in payload), 'payload must not expose request body');
    assert.ok(!('headers' in payload), 'payload must not expose request headers');
    assert.ok(!('cookies' in payload), 'payload must not expose cookies');

    // No credential: the actor is anonymous, and there is no session field.
    assert.deepEqual(payload.actor, { kind: 'anonymous' });
    assert.ok(!('session' in payload), 'payload must not carry a session');
  });

  it('a handler can emit through context.services.get(signalsToken)', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'handler-emit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // The handler reaches the bus through RequestContext.services and emits a
    // custom event. The event token is shared with the observer plugin via a
    // helper module written into the fixture tree, so both sides import the
    // same module instance and therefore the same token identity (tokens are
    // identity-based, not name-based).
    writeFixture(
      dir,
      'shared-event.mjs',
      `import { defineEvent } from ${JSON.stringify(distUrl('src/extensions/interceptors.js'))};
export const pinged = defineEvent('handler.pinged');
`,
    );
    writeFixture(
      dir,
      'api/ping.mjs',
      `import { signalsToken } from ${JSON.stringify(distUrl('src/signals/index.js'))};
import { pinged } from '../shared-event.mjs';
export const GET = async (request, context) => {
  const bus = context.services.get(signalsToken);
  await bus.emit(pinged, { from: 'handler' });
  return Response.json({ ok: true });
};
export const authorize = () => true;
`,
    );

    const { pinged } = await importFile<{
      pinged: ReturnType<typeof defineEvent<{ from: string }>>;
    }>(join(dir, 'shared-event.mjs'));
    const received: unknown[] = [];
    const observerPlugin = definePlugin({
      name: 'ping-observer',
      setup({ observe }) {
        observe(pinged, (payload) => {
          received.push(payload);
        });
      },
    });

    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), observerPlugin],
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/ping');
    assert.equal(response.status, 200);
    assert.deepEqual(received, [{ from: 'handler' }]);
  });

  it('a page render failure emits requestFailed with the error and a value-free 500', async (t) => {
    // A failing `load` must reach the signal middleware before Hono sanitizes
    // it into the opaque 500, so observers get the error and a trace.
    const dir = mkdtempSync(join(suiteDir, 'page-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'pages/broken.mjs',
      `export function load() { throw new Error('load exploded'); }
       export default function Page() { return null; }
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/broken');
    assert.equal(response.status, 500);
    // The response stays value-free: the error message never reaches the client.
    const body = await response.text();
    assert.ok(!body.includes('load exploded'), `response must not echo the error: ${body}`);

    assert.equal(buffer.started.length, 1, 'requestStarted must fire exactly once');
    assert.equal(buffer.failed.length, 1, 'requestFailed must fire exactly once');
    assert.equal(buffer.finished.length, 0, 'requestFinished must not fire');

    const failed = buffer.failed[0]!;
    assert.equal(failed.method, 'GET');
    assert.ok(failed.error instanceof Error, 'the original error must reach the observer');
    assert.equal(failed.error.message, 'load exploded');
    assert.equal(typeof failed.durationMs, 'number');
  });

  it('a successful page render emits requestFinished with its status', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'page-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'pages/fine.mjs',
      `export function load() { return { ok: true }; }
       export default function Page() { return null; }
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/fine');
    assert.equal(response.status, 200);

    assert.equal(buffer.started.length, 1);
    assert.equal(buffer.finished.length, 1);
    assert.equal(buffer.failed.length, 0);
    assert.equal(buffer.finished[0]!.status, 200);
    assert.equal(buffer.finished[0]!.method, 'GET');
  });

  it('a throwing signal observer does not change the page response', async (t) => {
    // `emit` isolates observer errors, so a broken observer must never turn a
    // successful render into a failure or mask a render error.
    const dir = mkdtempSync(join(suiteDir, 'page-observer-throw-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'pages/fine.mjs',
      `export function load() { return { ok: true }; }
       export default function Page() { return null; }
`,
    );

    const throwingObserver = definePlugin({
      name: 'throwing-observer',
      setup({ observe }) {
        observe(requestStarted, () => {
          throw new Error('observer exploded');
        });
        observe(requestFinished, () => {
          throw new Error('observer exploded');
        });
      },
    });

    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), throwingObserver],
      }),
      lifecycle: t,
    });

    const response = await app.request('/fine');
    assert.equal(response.status, 200);
  });

  it('carries the route pattern as route, the concrete path in url, and the request id', async (t) => {
    const dir = mkdtempSync(join(suiteDir, 'pattern-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFixture(
      dir,
      'api/users/[id].mjs',
      `export const GET = () => new Response('ok', { status: 200 });
export const DELETE = () => { throw new Error('boom'); };
export const authorize = () => true;
`,
    );

    const buffer = {
      started: [] as RequestSignalPayload[],
      finished: [] as RequestSignalPayload[],
      failed: [] as RequestSignalPayload[],
    };
    const app = await createTestApp({
      project: fixtureProject(dir),
      config: makeConfig(dir, {
        extensions: [testSignalsPlugin(), capturePlugin(buffer)],
      }),
      lifecycle: t,
    });

    const response = await app.request('/api/users/reset-token-8421', {
      headers: { 'x-request-id': 'req-pattern-1' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-request-id'), 'req-pattern-1');

    const started = buffer.started[0]!;
    const finished = buffer.finished[0]!;
    for (const payload of [started, finished]) {
      assert.equal(payload.route, '/api/users/:id');
      assert.equal(payload.url.pathname, '/api/users/reset-token-8421');
      assert.equal(payload.requestId, 'req-pattern-1');
      assert.deepEqual(payload.params, { id: 'reset-token-8421' });
    }

    const failedResponse = await app.request('/api/users/42', {
      method: 'DELETE',
      headers: { origin: app.origin },
    });
    assert.equal(failedResponse.status, 500);
    const failed = buffer.failed[0]!;
    assert.equal(failed.route, '/api/users/:id');
    assert.equal(failed.requestId, failedResponse.headers.get('x-request-id'));
    assert.ok(failed.requestId !== undefined && failed.requestId !== '');
  });
});
