/**
 * The gate table. Every member of the setup context has a rule, checked
 * against the context a code plugin really receives, so a member added to the
 * contract fails here (and in the type of the table) until someone decides
 * what a gated plugin gets. Every registered permission is enforced by a rule,
 * a declaration or a token label, or named below as having no seam yet. Then
 * each member is tried with its grant and without.
 */

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import { publicAccess } from '../../../src/api/access-ref.js';
import { createServiceRegistry, createServiceToken } from '../../../src/extensions/services.js';
import { runExtensions } from '../../../src/extensions/extension.js';
import { withContext } from '../../../src/context/execution-context.js';
import { currentAppScope, withAppScope } from '../../../src/facades/app-scope.js';
import { captureScope, runInGatedScope } from '../../../src/plugins/capability/gated-scope.js';
import { currentRequestFrame, frameKey } from '../../../src/server/current-frame.js';
import type { RequestFrame } from '../../../src/server/request-frame.js';
import {
  createGatedContext,
  CONTEXT_RULES,
} from '../../../src/plugins/capability/gated-context.js';
import { createGatedServices } from '../../../src/plugins/capability/gated-services.js';
import { createGrants } from '../../../src/plugins/capability/grants.js';
import {
  pluginDataToken,
  type PluginDataScope,
} from '../../../src/plugins/capability/plugin-data.js';
import {
  bindGate,
  type GatedPluginOrigin,
  type PluginGate,
} from '../../../src/plugins/capability/plugin-gate.js';
import { EMPTY_SETTINGS } from '../../../src/plugins/capability/plugin-settings.js';
import { definePlugin } from '../../../src/plugins/contract/define-plugin.js';
import { gatedModelSources } from '../../../src/plugins/contract/host.js';
import {
  lazy,
  type PluginInstance,
  type PluginSetupContext,
} from '../../../src/plugins/contract/instance.js';
import { envVar } from '../../../src/plugins/contract/option-schemas.js';
import { PERMISSIONS } from '../../../src/plugins/permissions/index.js';
import type { HttpContributions } from '../../../src/server/http-routes.js';
import type {
  GuardedFetch,
  GuardedFetchOptions,
} from '../../../src/support/guarded-fetch.server.js';
import { testPlugin } from '../../../src/testing/plugin-harness.js';

/** An absolute path on every platform; nothing reads it. */
const ROOT_DIR = resolve('/nowhere');

class OwnModel {}

const mailToken = createServiceToken<string>('mail', { permission: 'mail.send' });
const plainToken = createServiceToken<string>('plain');
const ownToken = createServiceToken<string>('probe.own');

const ROUTE = {
  methods: ['GET'],
  path: '/plugins/probe/page',
  access: publicAccess('gate fixture'),
  handler: () => new Response('ok'),
} as const;

const UNIT = { name: 'probe.unit', start() {}, drain() {}, abort() {} };

interface ProbeOptions {
  readonly origin?: GatedPluginOrigin;
  readonly env?: Readonly<Record<string, string>>;
}

interface ProbeRun {
  readonly http: HttpContributions;
  readonly opened: readonly PluginDataScope[];
  readonly requests: readonly GuardedFetchOptions[];
}

/** Run `body` as the setup of a gated plugin named `probe` holding `permissions`. */
async function probe(
  permissions: readonly string[],
  body: (context: PluginSetupContext) => unknown,
  options: ProbeOptions = {},
): Promise<ProbeRun> {
  const opened: PluginDataScope[] = [];
  const requests: GuardedFetchOptions[] = [];
  const site = definePlugin({
    name: 'site',
    provides: [mailToken, plainToken, pluginDataToken],
    setup({ services }) {
      services.provide(mailToken, 'mailer');
      services.provide(plainToken, 'plain');
      services.provide(pluginDataToken, {
        open: async (scope) => {
          opened.push(scope);
          return {};
        },
      });
    },
  });
  const gated = definePlugin({
    name: 'probe',
    env: { PROBE_KEY: envVar.string().optional() },
    optional: [mailToken, plainToken],
    schema: lazy(async () => ({ default: { models: [OwnModel] } })),
    setup: async (context) => {
      await body(context);
    },
  })();
  bindGate(gated, gateFor(permissions, options.origin));
  const runtime = await runExtensions([site(), gated], {
    rootDir: ROOT_DIR,
    units: 'collect',
    roles: ['web'],
    fetch: async (_url, given) => {
      requests.push(given);
      return {} as Awaited<ReturnType<GuardedFetch>>;
    },
    env: { NODE_ENV: 'test', ...options.env },
  });
  const { routes, transforms, guards } = runtime;
  const run = { http: { routes, transforms, guards }, opened, requests };
  await runtime.close();
  return run;
}

function gateFor(permissions: readonly string[], origin: GatedPluginOrigin = 'lock'): PluginGate {
  return {
    id: 'probe',
    origin,
    // The fixture declares one variable; holding it is not what a case is about.
    grants: createGrants(['env.read:PROBE_KEY', ...permissions]),
    settings: EMPTY_SETTINGS,
    tablePrefix: 'probe_',
  };
}

const notPermitted = (permission: string) => ({
  code: 'plugin.not_permitted',
  context: { plugin: 'probe', permission },
});

describe('the gate table', () => {
  it('has a rule for every member of the setup context, and no other', async () => {
    let members: readonly string[] = [];
    const run = await testPlugin(
      definePlugin({
        name: 'open',
        setup(context) {
          members = Object.keys(context);
        },
      })(),
    );
    await run.close();
    assert.ok(members.length >= 14);
    assert.deepEqual(Object.keys(CONTEXT_RULES).sort(), [...members].sort());
  });

  it('builds the gated context from the rules alone', async () => {
    await probe([], (context) => {
      assert.deepEqual(Object.keys(context).sort(), Object.keys(CONTEXT_RULES).sort());
      assert.equal(Object.isFrozen(context), true);
    });
  });

  it('knows every member of the registrar and of the service view', async () => {
    await probe([], (context) => {
      assert.deepEqual(Object.keys(context.routes).sort(), ['add', 'guard', 'mount', 'transform']);
      assert.deepEqual(Object.keys(context.services).sort(), ['get', 'has', 'provide', 'tryGet']);
      assert.deepEqual(Object.keys(context.lifecycle), ['register']);
    });
  });

  it('enforces every registered permission, or names it as having no seam yet', () => {
    const rules = Object.values(CONTEXT_RULES).flatMap((rule) => rule.permissions);
    const declarations = ['data.own', 'jobs.define', 'jobs.schedule', 'env.read'];
    const labels = ['mail.send', 'notifications.send'];
    // A grant of one of these opens nothing: the kernel contract has no member,
    // declaration or labelled service for it. Each leaves this list with the
    // change that adds one.
    const withoutSeam = [
      'http.scope',
      'http.serve',
      'events.observe',
      'interceptors.register',
      'files.disk',
      'users.read',
      'health.readiness',
      'client.assets',
    ];
    const enforced = new Set([...rules, ...declarations, ...labels]);
    assert.deepEqual(
      withoutSeam.filter((id) => enforced.has(id)),
      [],
    );
    assert.deepEqual([...enforced, ...withoutSeam].sort(), PERMISSIONS.map(({ id }) => id).sort());
  });
});

describe('the models of a gated plugin', () => {
  it('load in no application scope, whoever asks for them first', async () => {
    const scopes: unknown[] = [];
    const frames: unknown[] = [];
    const gated = definePlugin({
      name: 'probe',
      schema: lazy(async () => {
        scopes.push(currentAppScope());
        frames.push(currentRequestFrame());
        return { default: { models: [OwnModel] } };
      }),
      setup() {},
    })();
    bindGate(gated, gateFor(['data.own']));
    const [source] = gatedModelSources([gated]);
    assert.ok(source !== undefined);
    const controller = createServiceRegistry();
    const models = await withContext(frameKey, {} as RequestFrame, () =>
      withAppScope(controller.services, () => source.load()),
    );
    assert.deepEqual(models, [OwnModel]);
    assert.deepEqual(scopes, [undefined]);
    assert.deepEqual(frames, [undefined]);
  });
});

describe('the ambient scope of a gated plugin', () => {
  it('has the gated services and no request frame, which the caller gets back', () => {
    const controller = createServiceRegistry();
    const own = createServiceRegistry().services;
    const frame = {} as RequestFrame;
    withAppScope(controller.services, () => {
      withContext(frameKey, frame, () => {
        const site = captureScope();
        runInGatedScope(own, () => {
          assert.equal(currentAppScope()?.services, own);
          assert.equal(currentRequestFrame(), undefined);
          site(() => {
            assert.equal(currentAppScope()?.services, controller.services);
            assert.equal(currentRequestFrame(), frame);
          });
        });
        runInGatedScope(undefined, () => {
          assert.equal(currentAppScope(), undefined);
          assert.equal(currentRequestFrame(), undefined);
        });
        assert.equal(currentRequestFrame(), frame);
      });
    });
  });
});

describe('a plugin without permissions', () => {
  it('gets the members that carry no authority', async () => {
    await probe([], (context) => {
      assert.equal(context.name, 'probe');
      assert.equal(context.key, undefined);
      assert.equal(context.mode, 'test');
      assert.equal(context.rootDir, ROOT_DIR);
      assert.equal(context.mountPath, '/plugins/probe');
      assert.deepEqual(context.settings.current(), {});
      assert.deepEqual([...context.roles], ['web']);
    });
  });

  it('registers nothing and reaches no service, outbound host or row', async () => {
    const run = await probe([], async (context) => {
      const { routes, services, lifecycle, data, project } = context;
      assert.throws(() => routes.add(ROUTE), notPermitted('http.routes'));
      assert.throws(() => routes.guard(() => undefined), notPermitted('http.guard'));
      assert.throws(
        () => routes.transform(['page'], (response) => response),
        notPermitted('http.transform'),
      );
      assert.throws(
        () => routes.mount('/plugins/probe', () => new Response(''), { access: ROUTE.access }),
        { code: 'plugin.mount_refused' },
      );
      assert.throws(() => lifecycle.register(['web'], UNIT), {
        code: 'plugin.lifecycle_refused',
        context: { plugin: 'probe', unit: 'probe.unit' },
      });
      const refused = { code: 'plugin.project_refused', context: { plugin: 'probe' } };
      await assert.rejects(project.manifest(), refused);
      await assert.rejects(project.close(), refused);
      for (const token of [mailToken, plainToken]) {
        assert.equal(services.has(token), false);
        assert.equal(services.tryGet(token), undefined);
      }
      assert.throws(() => services.get(mailToken), notPermitted('mail.send'));
      assert.throws(() => services.get(plainToken), { code: 'plugin.service_unreachable' });
      const scope = currentAppScope();
      assert.equal(scope?.services.has(mailToken), false);
      assert.equal(scope?.services.tryGet(plainToken), undefined);
      await assert.rejects(
        async () => context.fetch('https://example.com/', { maxBytes: 1, timeoutMs: 1 }),
        notPermitted('net.fetch'),
      );
      await assert.rejects(data.open(), notPermitted('data.own'));
    });
    assert.deepEqual(run.http, { routes: [], transforms: [], guards: [] });
    assert.deepEqual(run.opened, []);
    assert.deepEqual(run.requests, []);
  });
});

describe('a plugin with a permission', () => {
  it('http.routes: adds routes under its mount path and nowhere else', async () => {
    const run = await probe(['http.routes'], ({ routes }) => {
      routes.add(ROUTE);
      assert.throws(() => routes.add({ ...ROUTE, path: '/elsewhere' }), {
        code: 'route.outside_confinement',
      });
      assert.throws(() => routes.add({ ...ROUTE, path: '/plugins/probe2' }), {
        code: 'route.outside_confinement',
      });
      assert.throws(() => routes.add({ ...ROUTE, surface: 'admin' }), notPermitted('admin.pages'));
    });
    assert.deepEqual(
      run.http.routes.map(({ owner, origin }) => [owner, origin]),
      [['probe', 'lock-plugin']],
    );
  });

  it('http.routes: reads a spec once, so what is checked is what is registered', async () => {
    const run = await probe(['http.routes'], ({ routes }) => {
      let reads = 0;
      routes.add({
        ...ROUTE,
        get surface() {
          reads += 1;
          return reads === 1 ? ('route' as const) : ('admin' as const);
        },
      });
    });
    assert.deepEqual(
      run.http.routes.map((route) => route.type === 'route' && route.surface),
      ['route'],
    );
  });

  it('http.routes: names its rate-limit rules after itself, read once', async () => {
    const rule = { limit: 5, windowMs: 60_000, by: ['address'] } as const;
    const run = await probe(['http.routes'], ({ routes }) => {
      for (const name of ['sign-in', 'probe', 'probe2.sign-in', 'anonymous-write']) {
        assert.throws(() => routes.add({ ...ROUTE, rateLimit: [{ ...rule, name }] }), {
          code: 'plugin.rate_limit_refused',
          context: { plugin: 'probe', rule: name },
        });
      }
      let reads = 0;
      const shifting = {
        ...rule,
        get name() {
          reads += 1;
          return reads === 1 ? 'probe.page' : 'sign-in';
        },
      };
      routes.add({ ...ROUTE, rateLimit: [shifting] });
      assert.throws(() => routes.add({ ...ROUTE, rateLimit: 'sign-in' as never }), {
        code: 'route.invalid_route',
      });
    });
    assert.deepEqual(
      run.http.routes.map((route) => route.type === 'route' && route.rateLimit),
      [[{ ...rule, name: 'probe.page' }]],
    );
  });

  it('admin.pages: adds an admin surface', async () => {
    const run = await probe(['http.routes', 'admin.pages'], ({ routes }) => {
      routes.add({ ...ROUTE, surface: 'admin' });
    });
    assert.equal(run.http.routes.length, 1);
  });

  it('http.routes.any: adds routes at any path', async () => {
    const run = await probe(
      ['http.routes', 'http.routes.any'],
      ({ routes }) => {
        routes.add({ ...ROUTE, path: '/elsewhere' });
      },
      { origin: 'managed' },
    );
    assert.deepEqual(
      run.http.routes.map(({ origin }) => origin),
      ['managed-plugin'],
    );
  });

  it('http.guard and http.transform: each opens its own', async () => {
    const guarded = await probe(['http.guard'], ({ routes }) => {
      routes.guard(() => undefined);
      assert.throws(() => routes.transform(['page'], (response) => response));
    });
    assert.equal(guarded.http.guards.length, 1);
    const transformed = await probe(['http.transform'], ({ routes }) => {
      routes.transform(['page'], (response) => response);
      assert.throws(() => routes.guard(() => undefined));
    });
    assert.equal(transformed.http.transforms.length, 1);
  });

  it('a labelled service: reached in setup and by the ambient scope, the rest not', async () => {
    await probe(['mail.send'], ({ services }) => {
      assert.equal(services.has(mailToken), true);
      assert.equal(services.get(mailToken), 'mailer');
      assert.equal(currentAppScope()?.services.get(mailToken), 'mailer');
      assert.equal(services.has(plainToken), false);
      assert.throws(() => services.get(plainToken), { code: 'plugin.service_unreachable' });
    });
  });

  it('a service it does not declare stays undeclared, whatever it holds', async () => {
    const other = createServiceToken<string>('other', { permission: 'mail.send' });
    await probe(['mail.send'], ({ services }) => {
      assert.throws(() => services.get(other), { code: 'plugin.undeclared_service' });
    });
  });

  it('net.fetch: reaches the granted hosts only, whatever the options say', async () => {
    const run = await probe(['net.fetch:api.example.com'], async ({ fetch }) => {
      const limits = { maxBytes: 1, timeoutMs: 1000 };
      await fetch('https://api.example.com/', limits);
      await fetch('https://api.example.com/', { ...limits, allowPrivate: true });
      await fetch('https://api.example.com/', {
        ...limits,
        allowHosts: ['api.example.com', 'other.example.com'],
      });
      await fetch('https://other.example.com/', { ...limits, allowHosts: ['other.example.com'] });
    });
    assert.deepEqual(run.requests, [
      { maxBytes: 1, timeoutMs: 1000, allowPrivate: false, allowHosts: ['api.example.com'] },
      { maxBytes: 1, timeoutMs: 1000, allowPrivate: false, allowHosts: ['api.example.com'] },
      { maxBytes: 1, timeoutMs: 1000, allowPrivate: false, allowHosts: ['api.example.com'] },
      { maxBytes: 1, timeoutMs: 1000, allowPrivate: false, allowHosts: [] },
    ]);
  });

  it('data.own, data.read and data.write: scope the handle by what each names', async () => {
    const own = await probe(['data.own'], ({ data }) => data.open());
    assert.deepEqual(own.opened, [{ plugin: 'probe', owned: [OwnModel], read: [], write: [] }]);
    const granted = await probe(['data.read:Post', 'data.write:Tag'], ({ data }) => data.open());
    assert.deepEqual(granted.opened, [
      { plugin: 'probe', owned: [], read: ['Post'], write: ['Tag'] },
    ]);
  });

  it('no permission opens a fetch-handler mount or a lifecycle unit', async () => {
    await probe(
      PERMISSIONS.filter(({ scoped }) => scoped === undefined).map(({ id }) => id),
      ({ routes, lifecycle }) => {
        assert.throws(
          () => routes.mount('/plugins/probe', () => new Response(''), { access: ROUTE.access }),
          { code: 'plugin.mount_refused' },
        );
        assert.throws(() => lifecycle.register(['web'], UNIT), {
          code: 'plugin.lifecycle_refused',
        });
      },
    );
  });
});

describe('what the gate refuses again behind the kernel', () => {
  /** The context of an instance whose declarations the kernel never judged. */
  function unjudged(
    instance: PluginInstance,
    permissions: readonly string[],
    open: Partial<PluginSetupContext>,
  ): PluginSetupContext {
    const gate: PluginGate = { ...gateFor([]), grants: createGrants(permissions) };
    const registry = {
      has: () => false,
      tryGet: () => undefined,
      get: () => assert.fail('nothing is registered'),
    };
    return createGatedContext({
      gate,
      instance,
      open: open as PluginSetupContext,
      registry,
      services: createGatedServices(gate, registry),
    });
  }

  it('a variable without its env.read grant', () => {
    const instance = definePlugin({ name: 'probe', setup() {} })();
    assert.throws(
      () => unjudged(instance, [], { env: { PROBE_KEY: 'value' } }),
      notPermitted('env.read:PROBE_KEY'),
    );
    const context = unjudged(instance, ['env.read:PROBE_KEY'], { env: { PROBE_KEY: 'value' } });
    assert.deepEqual(context.env, { PROBE_KEY: 'value' });
  });

  it('a provided service without services.provide, or outside its own names', () => {
    const instance = definePlugin({ name: 'probe', setup() {} })();
    const provided: string[] = [];
    const open = {
      env: {},
      services: {
        has: () => false,
        tryGet: () => undefined,
        get: () => assert.fail('nothing is registered'),
        provide: (token: { readonly name: string }) => {
          provided.push(token.name);
        },
      },
    };
    assert.throws(
      () => unjudged(instance, [], open).services.provide(ownToken, 'value'),
      notPermitted('services.provide'),
    );
    const providing = unjudged(instance, ['services.provide'], open).services;
    assert.throws(() => providing.provide(plainToken, 'value'), notPermitted('services.replace'));
    providing.provide(ownToken, 'value');
    unjudged(instance, ['services.provide', 'services.replace'], open).services.provide(
      plainToken,
      'value',
    );
    assert.deepEqual(provided, ['probe.own', 'plain']);
  });
});
