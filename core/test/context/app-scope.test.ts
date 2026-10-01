/**
 * Tests for the ambient application scope: which application's services code
 * without a context in hand reads, and that it reads none outside one.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { publicAccess } from '../../src/api/access-ref.js';
import { currentAppScope, currentServices } from '../../src/context/index.js';
import { runInAppScope, withAppScope } from '../../src/context/app-scope.js';
import { ContextErrors } from '../../src/context/context-errors.js';
import { createServiceRegistry, createServiceToken } from '../../src/extensions/index.js';
import { createTestApp, type JsailsAppConfig } from '../../src/testing/index.js';

const token = createServiceToken<{ count: number }>('test.app-scope');

const root = mkdtempSync(join(tmpdir(), 'jsails-app-scope-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

function registryOf(value: { count: number }) {
  const { services, registrar } = createServiceRegistry();
  registrar.provide(token, value);
  return services;
}

function config(counter: { count: number }, late: (() => unknown)[] = []): JsailsAppConfig {
  return {
    rootDir: mkdtempSync(join(root, 'app-')),
    port: 0,
    extensions: [
      {
        name: 'counter',
        setup(context) {
          context.services.provide(token, counter);
          late.push(() => currentServices().get(token));
          context.routes.add({
            methods: ['GET'],
            path: '/api/value',
            access: publicAccess('app scope probe'),
            handler: async () => {
              await Promise.resolve();
              const service = currentServices().get(token);
              service.count += 1;
              return Response.json({ count: service.count });
            },
          });
        },
      },
    ],
  };
}

describe('the application scope', () => {
  it('is the innermost one, on the async path that opened it', async () => {
    const outer = registryOf({ count: 1 });
    const inner = registryOf({ count: 2 });
    await withAppScope(outer, async () => {
      assert.equal(currentServices(), outer);
      await withAppScope(inner, async () => {
        await Promise.resolve();
        assert.equal(currentServices().get(token).count, 2);
      });
      assert.equal(currentServices(), outer);
      runInAppScope(undefined, () => {
        assert.equal(currentAppScope(), undefined);
      });
    });
  });

  it('is the live registry, so a service provided later is found', () => {
    const { services, registrar } = createServiceRegistry();
    withAppScope(services, () => {
      registrar.provide(token, { count: 3 });
      assert.equal(currentServices().get(token).count, 3);
    });
  });

  it('does not exist outside an application', () => {
    assert.equal(currentAppScope(), undefined);
    assert.throws(
      () => currentServices(),
      (error: unknown) => ContextErrors.is(error, 'no_app_scope'),
    );
  });
});

describe('the application scope of a request', () => {
  it('is its own application, with two of them live', async (t) => {
    const counters = [{ count: 0 }, { count: 10 }] as const;
    const [a, b] = await Promise.all(
      counters.map((counter) => createTestApp({ config: config(counter), lifecycle: t })),
    );
    assert.ok(a !== undefined && b !== undefined);
    const responses = await Promise.all([a.request('/api/value'), b.request('/api/value')]);
    assert.deepEqual(await Promise.all(responses.map((response) => response.json())), [
      { count: 1 },
      { count: 11 },
    ]);
  });

  it('leaves nothing ambient behind when the application closes', async () => {
    const late: (() => unknown)[] = [];
    const app = await createTestApp({ config: config({ count: 0 }, late) });
    assert.equal((await app.request('/api/value')).status, 200);
    await app.close();
    assert.equal(late.length > 0, true);
    for (const read of late) {
      assert.throws(read, (error: unknown) => ContextErrors.is(error, 'no_app_scope'));
    }
  });
});
