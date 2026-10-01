/**
 * Plugin sources in the kernel: when a source is called and with what, which
 * of its plugins join the graph, and what one of them can do in a running
 * application. The exit gate of the seam is here: a plugin that holds no
 * permission registers nothing and reaches no service, and a process in safe
 * mode boots without calling a source that throws.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';

import { publicAccess } from '../../src/api/access-ref.js';
import { Respond } from '../../src/api/responses.js';
import {
  createApplication,
  type Application,
  type CreateApplicationOptions,
} from '../../src/app/application.js';
import type { JsailsAppConfig } from '../../src/app/config/index.js';
import { createContractToken } from '../../src/extensions/contracts.js';
import { createServiceToken, type ServiceToken } from '../../src/extensions/services.js';
import { currentAppScope, withAppScope } from '../../src/context/app-scope.js';
import { isSchemaAuthority } from '../../src/kernel/activation/schema-authority.js';
import { KernelStageErrors } from '../../src/kernel/errors.js';
import { createLoadedApp } from '../../src/kernel/load-app.js';
import { EMPTY_APP_MANIFEST, staticProjectLoader } from '../../src/kernel/project-loader.js';
import { resolvePlugins, type ResolvePluginsOptions } from '../../src/kernel/resolve-plugins.js';
import { gateOf } from '../../src/plugins/capability/plugin-gate.js';
import { definePlugin } from '../../src/plugins/contract/define-plugin.js';
import {
  isPluginInstance,
  lazy,
  type PluginInstance,
  type SubstrateHandle,
} from '../../src/plugins/contract/instance.js';
import { envVar } from '../../src/plugins/contract/option-schemas.js';
import type { PluginSource, ResolvedPlugin } from '../../src/plugins/plugin-source.js';
import { SAFE_MODE_ENV } from '../../src/plugins/safe-mode.js';
import { authenticatorPlugin } from '../../src/security/authenticator-plugin.js';
import { definePolicy, unscoped } from '../../src/security/policy.js';
import { policyAccess } from '../../src/security/policy-access.js';
import type { Actor } from '../../src/security/principal.js';
import { currentRequestFrame } from '../../src/server/current-frame.js';
import {
  createTestAuthenticator,
  createTestUser,
  TEST_SESSION_COOKIE,
} from '../../src/testing/fixtures.js';
import { fixtureSource, resolvedPlugin, sourceManifest } from './source-fixture.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-plugin-source-'));
after(() => rmSync(root, { recursive: true, force: true }));

const ENV = Object.freeze({ NODE_ENV: 'test' });
const MANAGED = { activation: { mode: 'managed' } } as const;

const mailToken = createServiceToken<string>('mail', { permission: 'mail.send' });
const secretToken = createServiceToken<string>('secrets');

/** The site's own plugin: one labelled service and one no permission reaches. */
const site = definePlugin({
  name: 'site',
  provides: [mailToken, secretToken],
  setup({ services }) {
    services.provide(mailToken, 'mailer');
    services.provide(secretToken, 'secret');
  },
});

/** What code reaches of the site through the ambient scope: a service, or the request frame. */
function ambient(): string {
  return String(currentAppScope()?.services.tryGet(secretToken) ?? currentRequestFrame()?.trace);
}

function load(config: JsailsAppConfig) {
  const dir = mkdtempSync(join(root, 'case-'));
  return createLoadedApp({ rootDir: dir, port: 0, ...config }, { cwd: dir });
}

function graphWith(
  sources: readonly PluginSource[],
  plugins: JsailsAppConfig['plugins'] = {},
  options: ResolvePluginsOptions = {},
) {
  return resolvePlugins(load({ plugins: { ...plugins, sources } }), { env: ENV, ...options });
}

function empty(id: string): PluginInstance {
  return definePlugin({ name: id, setup() {} })();
}

async function open(
  t: TestContext,
  config: JsailsAppConfig,
  options: CreateApplicationOptions = {},
): Promise<Application> {
  const app = await createApplication(load(config), { env: ENV, ...options });
  t.after(() => app.close());
  return app;
}

describe('calling a source', () => {
  it('hands it the mode, the environment, the roots and the declared plugins', async () => {
    const source = fixtureSource([]);
    const app = load({ plugins: { use: [site()], sources: [source] } });
    const graph = await resolvePlugins(app, { env: ENV, roles: ['worker'] });
    assert.equal(source.calls.length, 1);
    const [input] = source.calls;
    assert.ok(input !== undefined);
    assert.equal(input.mode, 'locked');
    assert.deepEqual(input.environment, ENV);
    assert.deepEqual(input.roles, ['worker']);
    assert.equal(input.rootDir, app.config.rootDir);
    assert.equal(input.storageDir, app.config.storageDir);
    assert.deepEqual(input.declared, ['routing', 'pages', 'site']);
    assert.equal(input.schemaAuthority, undefined);
    assert.equal(Object.isFrozen(input), true);
    assert.deepEqual(Object.keys(input).sort(), [
      'declared',
      'environment',
      'mode',
      'roles',
      'rootDir',
      'schemaAuthority',
      'storageDir',
      'substrate',
    ]);
    assert.deepEqual(graph.issues, []);
  });

  it('hands it the schema authority in managed mode', async () => {
    const source = fixtureSource([]);
    const graph = await graphWith([source], MANAGED);
    const authority = source.calls[0]?.schemaAuthority;
    assert.equal(isSchemaAuthority(authority), true);
    assert.equal(authority, graph.schemaAuthority);
  });

  it('opens the declared substrate for the call and closes it before the graph is returned', async () => {
    const events: string[] = [];
    const handleToken = createServiceToken<SubstrateHandle<string>>('pool');
    const pool = definePlugin({
      name: 'pool',
      substrate: () => [
        {
          token: handleToken,
          create: () => {
            events.push('open');
            return 'resource';
          },
          close: () => {
            events.push('close');
          },
        },
      ],
      setup() {},
    });
    let handle: SubstrateHandle<string> | undefined;
    const source: PluginSource = {
      name: 'reader',
      async resolve({ substrate }) {
        handle = substrate.get(handleToken);
        assert.equal(substrate.has(mailToken), false, 'no setup has run');
        events.push(await handle.get());
        return {
          plugins: [
            resolvedPlugin(sourceManifest('acme'), () => {
              events.push('load');
              return empty('acme');
            }),
          ],
        };
      },
    };
    await graphWith([source], { use: [pool()] });
    assert.deepEqual(events, ['open', 'resource', 'load', 'close']);
    assert.equal(handle?.closed, true);

    events.length = 0;
    await graphWith([fixtureSource([])], { use: [pool()] });
    assert.deepEqual(events, [], 'a resource nothing asks for is not opened');
  });

  it("declares that substrate with the application's manifest and no plugin models", async () => {
    const handleToken = createServiceToken<SubstrateHandle<string>>('pool');
    const declared: unknown[] = [];
    const pool = definePlugin({
      name: 'pool',
      substrate: ({ project, pluginModels, rootDir }) => {
        declared.push({ project, pluginModels, rootDir });
        return [{ token: handleToken, create: () => 'resource', close: () => undefined }];
      },
      setup() {},
    });
    const project = staticProjectLoader(EMPTY_APP_MANIFEST);
    const app = load({ plugins: { use: [pool()], sources: [fixtureSource([])] } });
    await resolvePlugins(app, { env: ENV, project });
    assert.equal(declared.length, 1);
    const [given] = declared as { readonly project: unknown }[];
    assert.equal(given?.project, project);
    assert.deepEqual(given, { project, pluginModels: [], rootDir: app.config.rootDir });
  });

  it('closes the substrate when a source throws, and fails the boot with the source named', async () => {
    const closed: string[] = [];
    const handleToken = createServiceToken<SubstrateHandle<string>>('pool');
    const pool = definePlugin({
      name: 'pool',
      substrate: () => [
        {
          token: handleToken,
          create: () => 'resource',
          close: (value: string) => {
            closed.push(value);
          },
        },
      ],
      setup() {},
    });
    const cause = new Error('store is down');
    const source: PluginSource = {
      name: 'broken',
      async resolve({ substrate }) {
        await substrate.get(handleToken).get();
        throw cause;
      },
    };
    await assert.rejects(graphWith([source], { use: [pool()] }), (error: unknown) => {
      assert.ok(KernelStageErrors.is(error, 'plugin_source_failed'));
      assert.equal(error.context.source, 'broken');
      assert.equal(error.cause, cause);
      return true;
    });
    assert.deepEqual(closed, ['resource']);
  });

  it('refuses a ceiling, an answer, a plugin or an issue of the wrong shape', async () => {
    const answering = (answer: unknown, ceiling?: readonly string[]): PluginSource => ({
      name: 'odd',
      ...(ceiling === undefined ? {} : { ceiling }),
      resolve: async () => answer as never,
    });
    const good = resolvedPlugin(sourceManifest('acme'), empty('acme'));
    for (const [source, problem] of [
      [answering({ plugins: [] }, ['no.such']), 'invalid_ceiling'],
      [answering(undefined), 'invalid_result'],
      [answering({ plugins: 'all' }), 'invalid_result'],
      [answering({ plugins: [{}] }), 'invalid_plugin'],
      [answering({ plugins: [{ ...good, origin: 'code' }] }), 'invalid_plugin'],
      [answering({ plugins: [{ ...good, grants: undefined }] }), 'invalid_plugin'],
      [answering({ plugins: [{ ...good, settings: {} }] }), 'invalid_plugin'],
      [answering({ plugins: [], issues: [{ plugin: 'acme' }] }), 'invalid_issue'],
    ] as const) {
      await assert.rejects(graphWith([source]), {
        code: 'kernel.invalid_plugin_source',
        context: { source: 'odd', problem },
      });
    }
  });

  it('reports what a source left out itself', async () => {
    const issues = [{ plugin: 'acme', code: 'integrity_failed' }];
    const graph = await graphWith([fixtureSource([], { issues })]);
    assert.deepEqual(graph.issues, issues);
  });
});

describe('safe mode', () => {
  let called = 0;
  const throwing: PluginSource = {
    name: 'throwing',
    resolve: () => {
      called += 1;
      throw new Error('never called');
    },
  };

  it('boots without calling a source that throws', async (t) => {
    const config: JsailsAppConfig = { plugins: { ...MANAGED, sources: [throwing] } };
    for (const options of [
      { safeMode: true },
      { env: { ...ENV, [SAFE_MODE_ENV]: '1' } },
      // The option cannot turn off what the environment turned on.
      { safeMode: false, env: { ...ENV, [SAFE_MODE_ENV]: '1' } },
    ]) {
      const app = await open(t, config, options);
      const response = await app.fetch(new Request('http://localhost/up'));
      assert.equal(response.status, 200);
      const graph = await resolvePlugins(load(config), { env: ENV, ...options });
      assert.equal(graph.schemaAuthority, undefined);
      assert.deepEqual(graph.issues, []);
    }
    assert.equal(called, 0);
    await assert.rejects(open(t, config), { code: 'kernel.plugin_source_failed' });
    assert.equal(called, 1);
  });

  it('calls no source in a static export', async () => {
    const source = fixtureSource([]);
    const app = load({ shape: 'static', plugins: { sources: [source] } });
    await resolvePlugins(app, { env: ENV });
    assert.deepEqual(source.calls, []);
  });
});

describe('joining the graph', () => {
  it('puts a source plugin after the code plugins, under its id and origin', async () => {
    const graph = await graphWith(
      [
        fixtureSource([
          resolvedPlugin(sourceManifest('acme-notes'), empty('notes')),
          resolvedPlugin(sourceManifest('acme-shop'), empty('shop'), { origin: 'managed' }),
        ]),
      ],
      { ...MANAGED, use: [site()] },
    );
    assert.deepEqual(
      graph.nodes.slice(-3).map(({ name, origin }) => [name, origin]),
      [
        ['site', 'config'],
        ['acme-notes', 'lock'],
        ['acme-shop', 'managed'],
      ],
    );
  });

  it('runs the instance it judged: a fresh one, frozen, with its own gate', async () => {
    const loaded = empty('acme');
    const manifest = sourceManifest('acme', ['http.routes']);
    const source = fixtureSource([resolvedPlugin(manifest, loaded)]);
    const [first, second] = [await graphWith([source]), await graphWith([source])].map((graph) =>
      graph.entries.find((entry) => entry.name === 'acme'),
    );
    assert.ok(isPluginInstance(first) && isPluginInstance(second));
    assert.notEqual(first, loaded);
    assert.notEqual(first, second);
    assert.equal(Object.isFrozen(first), true);
    assert.equal(gateOf(loaded), undefined);
    assert.deepEqual(gateOf(first)?.grants.permissions, ['http.routes']);
  });

  it('grants the intersection of the manifest, the record and the ceiling', async () => {
    const manifest = sourceManifest('acme', ['http.routes', 'mail.send', 'data.read:Post']);
    const grantsOf = async (grants: readonly string[], ceiling?: readonly string[]) => {
      const plugin = resolvedPlugin(manifest, empty('acme'), { grants });
      const graph = await graphWith([
        fixtureSource([plugin], ceiling === undefined ? {} : { ceiling }),
      ]);
      const entry = graph.entries.find(({ name }) => name === 'acme');
      assert.ok(isPluginInstance(entry));
      return gateOf(entry)?.grants.permissions;
    };
    assert.deepEqual(await grantsOf(['mail.send', 'http.guard']), ['mail.send']);
    assert.deepEqual(await grantsOf(manifest.permissions, ['data.read:*']), ['data.read:Post']);
    assert.deepEqual(await grantsOf(manifest.permissions, []), []);
  });

  it('refuses a managed plugin in a locked app, whatever the source says', async () => {
    let loads = 0;
    const plugin = resolvedPlugin(
      sourceManifest('acme'),
      () => {
        loads += 1;
        return empty('acme');
      },
      { origin: 'managed' },
    );
    await assert.rejects(graphWith([fixtureSource([plugin])]), {
      code: 'kernel.managed_plugin_refused',
      context: { source: 'fixtures', plugin: 'acme' },
    });
    assert.equal(loads, 0);
  });
});

/** The refusals the kernel can decide: what is supplied, and the code it is refused with. */
const badToken = createServiceToken<string>('acme.value');
const REFUSALS: readonly (readonly [
  code: string,
  label: string,
  plugin: (origin: ResolvedPlugin['origin']) => ResolvedPlugin,
  permission?: string,
])[] = [
  [
    'invalid_manifest',
    'an id that is not one',
    (origin) => resolvedPlugin(sourceManifest('Acme/Shop'), empty('acme'), { origin }),
  ],
  ...['site_', 'acme', 'acmeshop_', 'jsails_', ''].map(
    (tablePrefix) =>
      [
        'invalid_manifest',
        `the table prefix '${tablePrefix}' outside its id`,
        (origin: ResolvedPlugin['origin']) =>
          resolvedPlugin({ ...sourceManifest('acme'), schema: { tablePrefix } }, empty('acme'), {
            origin,
          }),
      ] as const,
  ),
  [
    'reserved_id',
    'the app as its id',
    (origin) => resolvedPlugin(sourceManifest('app'), empty('acme'), { origin }),
  ],
  [
    'shadowed_by_code',
    'the id of a code plugin',
    (origin) => resolvedPlugin(sourceManifest('site'), () => assert.fail('loaded'), { origin }),
  ],
  [
    'shadowed_by_code',
    'the first-party id of a code plugin',
    (origin) =>
      resolvedPlugin(sourceManifest('jsails-site'), () => assert.fail('loaded'), { origin }),
  ],
  [
    'shadowed_by_code',
    'a code plugin under another id',
    (origin) => resolvedPlugin(sourceManifest('acme'), empty('site'), { origin }),
  ],
  [
    'nested_namespace',
    'an id under the name of a code plugin',
    (origin) =>
      resolvedPlugin(sourceManifest('site.extra'), () => assert.fail('loaded'), { origin }),
  ],
  [
    'load_failed',
    'a module that throws',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme'),
        () => {
          throw new Error('syntax');
        },
        { origin },
      ),
  ],
  [
    'invalid_instance',
    'a module without a plugin',
    (origin) =>
      resolvedPlugin(sourceManifest('acme'), { name: 'acme' } as unknown as PluginInstance, {
        origin,
      }),
  ],
  [
    'not_granted',
    'a service without services.provide',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme'),
        definePlugin({ name: 'acme', provides: [badToken], setup() {} })(),
        { origin },
      ),
    'services.provide',
  ],
  [
    'not_granted',
    'a required service it was not granted',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['mail.send']),
        definePlugin({ name: 'acme', requires: [mailToken], setup() {} })(),
        { origin, grants: [] },
      ),
    'mail.send',
  ],
  [
    'not_granted',
    'a variable without env.read',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme'),
        definePlugin({ name: 'acme', env: { ACME_KEY: envVar.secret() }, setup() {} })(),
        { origin },
      ),
    'env.read:ACME_KEY',
  ],
  [
    'not_granted',
    "a service outside its own names, a site's hook it could answer",
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['services.provide']),
        definePlugin({
          name: 'acme',
          provides: [createServiceToken('cache')],
          setup() {},
        })(),
        { origin },
      ),
    'services.replace',
  ],
  [
    'refused_declaration',
    'a substrate resource',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme'),
        definePlugin({ name: 'acme', substrate: () => [], setup() {} })(),
        { origin },
      ),
  ],
  [
    'refused_declaration',
    'a required service no permission reaches',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme'),
        definePlugin({ name: 'acme', requires: [secretToken], setup() {} })(),
        { origin },
      ),
  ],
  [
    'undeclared_schema',
    'models without a manifest schema',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['data.own']),
        definePlugin({
          name: 'acme',
          schema: lazy(async () => ({ default: { models: [] } })),
          setup() {},
        })(),
        { origin },
      ),
  ],
  [
    'invalid_env',
    'a missing variable it was granted',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['env.read:ACME_KEY']),
        definePlugin({ name: 'acme', env: { ACME_KEY: envVar.secret() }, setup() {} })(),
        { origin },
      ),
  ],
  [
    'duplicate_provider',
    'a service the site provides',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['services.provide', 'services.replace']),
        definePlugin({ name: 'acme', provides: [mailToken], setup() {} })(),
        { origin },
      ),
  ],
  [
    'unsatisfied_service',
    'a required service nothing provides',
    (origin) =>
      resolvedPlugin(
        sourceManifest('acme', ['notifications.send']),
        definePlugin({
          name: 'acme',
          requires: [createServiceToken('n', { permission: 'notifications.send' })],
          setup() {},
        })(),
        { origin },
      ),
  ],
];

describe('refusing a plugin', () => {
  for (const [code, label, plugin, permission] of REFUSALS) {
    it(`${code}: ${label}`, async () => {
      const expected = permission === undefined ? {} : { permission };
      const graph = await graphWith([fixtureSource([plugin('managed')])], {
        ...MANAGED,
        use: [site()],
      });
      assert.deepEqual(
        graph.nodes.map(({ origin }) => origin).filter((origin) => origin === 'managed'),
        [],
      );
      assert.equal(graph.issues.length, 1);
      assert.deepEqual(
        { code: graph.issues[0]?.code, permission: graph.issues[0]?.permission },
        { code, permission: undefined, ...expected },
      );

      for (const fatal of [plugin('lock'), { ...plugin('managed'), required: true }]) {
        await assert.rejects(
          graphWith([fixtureSource([fatal])], { ...MANAGED, use: [site()] }),
          (error: unknown) => {
            assert.ok(KernelStageErrors.is(error, 'plugin_refused'));
            assert.equal(error.context.problem, code);
            assert.equal(error.payload.permission, permission);
            return true;
          },
        );
      }
    });
  }

  it('duplicate_plugin: the first source to supply an id keeps it', async () => {
    const supply = (name: string) =>
      fixtureSource([resolvedPlugin(sourceManifest('acme'), empty(name), { origin: 'managed' })], {
        name,
      });
    const graph = await graphWith([supply('one'), supply('two')], MANAGED);
    assert.deepEqual(graph.issues, [{ plugin: 'acme', code: 'duplicate_plugin' }]);
    assert.equal(graph.nodes.filter(({ name }) => name === 'acme').length, 1);
  });

  it('nested_namespace: of two ids, one the other and a dot, the first keeps its namespace', async () => {
    const supply = (...ids: readonly string[]) =>
      fixtureSource(
        ids.map((id) => resolvedPlugin(sourceManifest(id), empty(id), { origin: 'managed' })),
      );
    for (const [first, second] of [
      ['acme', 'acme.forms'],
      ['acme.forms', 'acme'],
    ] as const) {
      const graph = await graphWith([supply(first, second)], MANAGED);
      assert.deepEqual(graph.issues, [{ plugin: second, code: 'nested_namespace' }]);
      assert.equal(graph.nodes.filter(({ name }) => name === second).length, 0);
    }
    const apart = await graphWith(
      [supply('acme', 'acme-forms', 'acmeforms', 'forms.acme')],
      MANAGED,
    );
    assert.deepEqual(apart.issues, []);
  });

  it('dependency_cycle: leaves out the plugin that closes it, not the site', async () => {
    const own = createServiceToken<string>('acme.value');
    const reader = definePlugin({
      name: 'reader',
      optional: [own],
      provides: [mailToken],
      setup({ services }) {
        services.provide(mailToken, 'mailer');
      },
    });
    const graph = await graphWith(
      [
        fixtureSource([
          resolvedPlugin(
            sourceManifest('acme', ['mail.send', 'services.provide']),
            definePlugin({ name: 'acme', requires: [mailToken], provides: [own], setup() {} })(),
            { origin: 'managed' },
          ),
        ]),
      ],
      { ...MANAGED, use: [reader()] },
    );
    assert.deepEqual(graph.issues, [{ plugin: 'acme', code: 'dependency_cycle' }]);
  });

  it('counts a substrate resource of a code plugin as a provided service', async (t) => {
    const poolToken = createServiceToken<SubstrateHandle<string>>('pool', {
      permission: 'mail.send',
    });
    const pool = definePlugin({
      name: 'pool',
      substrate: () => [{ token: poolToken, create: () => 'resource', close: () => undefined }],
      setup() {},
    });
    const provides = (origin: 'lock' | 'managed') =>
      resolvedPlugin(
        sourceManifest('acme', ['services.provide', 'services.replace']),
        definePlugin({ name: 'acme', provides: [poolToken], setup() {} })(),
        { origin },
      );
    const config = { ...MANAGED, use: [pool()], sources: [fixtureSource([provides('managed')])] };
    const graph = await graphWith(config.sources, config);
    assert.deepEqual(graph.issues, [{ plugin: 'acme', code: 'duplicate_provider' }]);
    // The site starts without it.
    const app = await open(t, { plugins: config });
    assert.equal(app.services.has(poolToken), true);
    await assert.rejects(graphWith([fixtureSource([provides('lock')])], config), {
      code: 'kernel.plugin_refused',
      context: { plugin: 'acme', source: 'fixtures', problem: 'duplicate_provider' },
    });

    const requires = resolvedPlugin(
      sourceManifest('acme', ['mail.send']),
      definePlugin({ name: 'acme', requires: [poolToken], setup() {} })(),
      { origin: 'managed' },
    );
    const satisfied = await graphWith([fixtureSource([requires])], config);
    assert.deepEqual(satisfied.issues, []);
    assert.deepEqual(
      satisfied.nodes.map(({ name }) => name),
      ['routing', 'pages', 'pool', 'acme'],
    );
  });

  it('counts what a legacy extension may provide for a plugin that must run', async (t) => {
    const supply = (overrides: Partial<ResolvedPlugin>) =>
      fixtureSource([
        resolvedPlugin(
          sourceManifest('acme', ['mail.send']),
          definePlugin({
            name: 'acme',
            requires: [mailToken],
            setup({ services }) {
              read.push(services.get(mailToken));
            },
          })(),
          overrides,
        ),
      ]);
    const read: string[] = [];
    const mailer = {
      name: 'mailer',
      setup({
        services,
      }: {
        readonly services: { provide(token: unknown, value: unknown): void };
      }) {
        services.provide(mailToken, 'legacy mailer');
      },
    };
    const boot = (source: PluginSource, extensions: JsailsAppConfig['extensions']) =>
      open(t, { plugins: { ...MANAGED, sources: [source] }, extensions });
    await boot(supply({ origin: 'lock' }), [mailer]);
    await boot(supply({ origin: 'managed', required: true }), [mailer]);
    assert.deepEqual(read, ['legacy mailer', 'legacy mailer']);

    // Nothing says it will: a plugin that need not run is left out, and one
    // that must fails the boot as any consumer of a missing service does.
    await boot(supply({ origin: 'managed' }), [mailer]);
    assert.equal(read.length, 2);
    await assert.rejects(boot(supply({ origin: 'lock' }), [{ name: 'other', setup() {} }]), {
      code: 'plugin.missing_service',
    });
    // A disabled extension provides nothing.
    await assert.rejects(boot(supply({ origin: 'lock' }), [{ ...mailer, disabled: true }]), {
      code: 'kernel.plugin_refused',
    });
  });

  it("holds a legacy extension's contract as taken", async () => {
    const contract = createContractToken<string>('mail.contract');
    const extensions: JsailsAppConfig['extensions'] = [
      { name: 'mailer', provides: [{ contract }], setup() {} },
    ];
    const graphOf = (plugin: ResolvedPlugin) =>
      resolvePlugins(
        load({ plugins: { ...MANAGED, sources: [fixtureSource([plugin])] }, extensions }),
        {
          env: ENV,
        },
      );
    const graph = await graphOf(
      resolvedPlugin(
        sourceManifest('acme', ['services.provide', 'services.replace']),
        definePlugin({ name: 'acme', provides: [contract.token], setup() {} })(),
        { origin: 'managed' },
      ),
    );
    assert.deepEqual(graph.issues, [{ plugin: 'acme', code: 'duplicate_provider' }]);
  });

  it('judges what a plugin declared once, so its definition cannot change after', async () => {
    const instance = definePlugin({ name: 'acme', setup() {} })();
    const brand = Object.getOwnPropertySymbols(instance)[0];
    assert.ok(brand !== undefined);
    const definition = (instance as unknown as Record<symbol, object>)[brand];
    let reads = 0;
    const shifting = {
      ...instance,
      [brand]: {
        ...definition,
        get substrate() {
          reads += 1;
          return reads === 1 ? undefined : () => [];
        },
      },
    };
    const graph = await graphWith([
      fixtureSource([resolvedPlugin(sourceManifest('acme'), shifting)]),
    ]);
    assert.equal(reads, 1);
    assert.equal(graph.nodes.at(-1)?.name, 'acme');

    const throwing = {
      ...instance,
      get requires(): never {
        throw new Error('trap');
      },
    } as unknown as PluginInstance;
    const refused = await graphWith(
      [fixtureSource([resolvedPlugin(sourceManifest('acme'), throwing, { origin: 'managed' })])],
      MANAGED,
    );
    assert.deepEqual(refused.issues, [{ plugin: 'acme', code: 'invalid_instance' }]);
  });
});

describe('a source plugin in a running app', () => {
  it('with no permission registers nothing and reaches no service', async (t) => {
    const reached: string[] = [];
    const refused: string[] = [];
    const attempt = (call: () => unknown): void => {
      try {
        call();
        reached.push(call.toString());
      } catch (error) {
        refused.push((error as { readonly code: string }).code);
      }
    };
    const plugin = definePlugin({
      name: 'acme',
      optional: [mailToken, secretToken],
      setup({ routes, services, lifecycle }) {
        attempt(() => {
          routes.add({
            methods: ['GET'],
            path: '/plugins/acme',
            access: publicAccess('fixture'),
            handler: () => new Response('reached'),
          });
        });
        attempt(() => routes.guard(() => new Response('reached')));
        attempt(() => routes.transform(['page'], () => new Response('reached')));
        attempt(() =>
          routes.mount('/plugins/acme', () => new Response('reached'), {
            access: publicAccess('fixture'),
          }),
        );
        attempt(() =>
          lifecycle.register(['web'], { name: 'acme.unit', start() {}, drain() {}, abort() {} }),
        );
        for (const token of [mailToken, secretToken] as ServiceToken<string>[]) {
          attempt(() => services.get(token));
          if (services.has(token) || services.tryGet(token) !== undefined) reached.push(token.name);
          if (currentAppScope()?.services.has(token) === true) reached.push(token.name);
        }
      },
    })();
    const app = await open(t, {
      plugins: {
        use: [site()],
        sources: [fixtureSource([resolvedPlugin(sourceManifest('acme'), plugin)])],
      },
    });
    assert.deepEqual(reached, []);
    assert.deepEqual(refused, [
      'plugin.not_permitted',
      'plugin.not_permitted',
      'plugin.not_permitted',
      'plugin.mount_refused',
      'plugin.lifecycle_refused',
      'plugin.not_permitted',
      'plugin.service_unreachable',
    ]);
    const response = await app.fetch(new Request('http://localhost/plugins/acme'));
    assert.equal(response.status, 404);
    assert.deepEqual(app.units, []);
  });

  it('serves its routes with the gated services and without the actor', async (t) => {
    const seen: Record<string, unknown>[] = [];
    const plugin = definePlugin({
      name: 'acme',
      optional: [mailToken],
      setup({ routes, mountPath }) {
        const look = (
          where: string,
          context: { readonly services?: unknown; readonly actor: Actor },
        ): void => {
          const services = context.services as NonNullable<
            ReturnType<typeof currentAppScope>
          >['services'];
          seen.push({
            where,
            mail: services.tryGet(mailToken),
            secret: services.tryGet(secretToken),
            ambient: ambient(),
            actor: context.actor.kind === 'user' ? context.actor.id : context.actor.kind,
          });
        };
        routes.add({
          methods: ['GET'],
          path: `${mountPath}/:page`,
          access: (context) => {
            look('access', context);
            return true;
          },
          middleware: [
            (context, next) => {
              look('middleware', context);
              return next();
            },
          ],
          handler(context) {
            look('handler', context);
            // The rest of the context is the request's own.
            return new Response(`${context.params['page']} ${context.url.pathname}`);
          },
        });
      },
    })();
    const config = (permissions: readonly string[]): JsailsAppConfig => ({
      plugins: {
        use: [
          site(),
          authenticatorPlugin(createTestAuthenticator({ user: createTestUser({ id: 'u1' }) })),
        ],
        sources: [fixtureSource([resolvedPlugin(sourceManifest('acme', permissions), plugin)])],
      },
    });
    const signedIn = (): Request =>
      new Request('http://localhost/plugins/acme/about', {
        headers: { cookie: `${TEST_SESSION_COOKIE}=1` },
      });
    const gated = await open(t, config(['http.routes', 'mail.send']));
    const response = await gated.fetch(signedIn());
    assert.equal(await response.text(), 'about /plugins/acme/about');
    assert.deepEqual(
      seen,
      ['access', 'middleware', 'handler'].map((where) => ({
        where,
        mail: 'mailer',
        secret: undefined,
        ambient: 'undefined',
        actor: 'anonymous',
      })),
    );

    seen.length = 0;
    const reading = await open(t, config(['http.routes', 'auth.session.read']));
    await reading.fetch(signedIn());
    assert.deepEqual(
      seen.map(({ mail, actor }) => [mail, actor]),
      [
        [undefined, 'u1'],
        [undefined, 'u1'],
        [undefined, 'u1'],
      ],
    );
  });

  it('is held to its own policy, whose rules hear the actor only with the grant', async (t) => {
    const asked: (string | undefined)[] = [];
    const rule = (actor: Actor): boolean => {
      asked.push(actor.kind === 'user' ? actor.id : undefined);
      return true;
    };
    const things = () =>
      definePolicy<{ readonly id: string }>({
        name: 'things',
        gate: { list: rule, view: rule, create: rule, update: rule, delete: rule },
        scope: () => unscoped('a test policy'),
      });
    const policy = things();
    const plugin = definePlugin({
      name: 'acme',
      setup({ routes, mountPath }) {
        routes.add({
          methods: ['GET'],
          path: mountPath,
          access: policyAccess(policy, 'view'),
          handler: () => new Response('reached'),
        });
      },
    })();
    const status = async (permissions: readonly string[]): Promise<number> => {
      const app = await open(t, {
        plugins: {
          use: [authenticatorPlugin(createTestAuthenticator())],
          sources: [fixtureSource([resolvedPlugin(sourceManifest('acme', permissions), plugin)])],
        },
      });
      const response = await app.fetch(
        new Request('http://localhost/plugins/acme', {
          headers: { cookie: `${TEST_SESSION_COOKIE}=1` },
        }),
      );
      return response.status;
    };
    assert.equal(await status(['http.routes']), 403);
    assert.deepEqual(asked, [], 'no rule is asked about a withheld actor');
    assert.equal(await status(['http.routes', 'auth.session.read']), 200);
    assert.deepEqual(asked, ['u1']);

    // A policy's name is what a token's scopes name: the plugin's stays one
    // the surface registry sees, so it cannot pass for the site's.
    const impostor = await open(t, {
      plugins: {
        use: [
          definePlugin({
            name: 'site',
            setup({ routes }) {
              routes.add({
                methods: ['GET'],
                path: '/things',
                access: policyAccess(things(), 'view'),
                handler: () => new Response('site'),
              });
            },
          })(),
        ],
        sources: [fixtureSource([resolvedPlugin(sourceManifest('acme', ['http.routes']), plugin)])],
      },
    });
    await assert.rejects(async () => impostor.fetch(new Request('http://localhost/things')), {
      code: 'surface.duplicate_policy',
    });
  });

  it('cannot answer in the place of a route of the site', async (t) => {
    const route = (path: string) =>
      definePlugin({
        name: path.includes('acme') ? 'acme' : 'pricing',
        setup({ routes }) {
          routes.add({
            methods: ['GET'],
            path: '/pricing',
            access: publicAccess('fixture'),
            handler: () => new Response('pricing'),
          });
        },
      });
    const app = await open(t, {
      plugins: {
        use: [route('site')()],
        sources: [
          fixtureSource([
            resolvedPlugin(
              sourceManifest('acme', ['http.routes', 'http.routes.any']),
              route('acme')(),
            ),
          ]),
        ],
      },
    });
    await assert.rejects(async () => app.fetch(new Request('http://localhost/pricing')), {
      code: 'route.route_shadowed',
      context: { pattern: 'pricing', owner: 'acme' },
    });
  });

  it('cannot reach past its own path through the syntax of a pattern', async (t) => {
    const site = definePlugin({
      name: 'site',
      setup({ routes }) {
        routes.add({
          methods: ['GET'],
          path: '/account/settings/billing',
          access: publicAccess('fixture'),
          handler: () => new Response('site'),
        });
        routes.add({
          methods: ['GET'],
          path: '/pricing/:plan',
          access: publicAccess('fixture'),
          handler: () => new Response('site'),
        });
      },
    });
    const acme = (path: string, permissions: readonly string[]): JsailsAppConfig => ({
      plugins: {
        use: [site()],
        sources: [
          fixtureSource([
            resolvedPlugin(
              sourceManifest('acme', permissions),
              definePlugin({
                name: 'acme',
                setup({ routes }) {
                  routes.add({
                    methods: ['GET'],
                    path,
                    access: publicAccess('fixture'),
                    handler: () => new Response('acme'),
                  });
                },
              })(),
            ),
          ]),
        ],
      },
    });
    for (const path of ['/account/:x{settings/billing}', '/account/:x{settings/.+}']) {
      const app = await open(t, acme(path, ['http.routes', 'http.routes.any']));
      await assert.rejects(
        async () => app.fetch(new Request('http://localhost/account/settings/billing')),
        { code: 'route.route_shadowed' },
        path,
      );
    }
    // The router would read the first as a second alternative of its regular
    // expression, /pricing/:plan, and the second as a group of its own.
    for (const path of ['/plugins/acme/|ricing/:plan', '/plugins/acme/@0/:plan']) {
      await assert.rejects(open(t, acme(path, ['http.routes'])), { code: 'route.invalid_path' });
    }
  });

  it('keeps its code in the gated scope after its call returned', async (t) => {
    const bytes = new TextEncoder();
    const look = ambient;
    const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const thenable = <T>(make: () => T): Promise<T> =>
      ({
        then(resolve: (value: T) => void) {
          resolve(make());
        },
      }) as Promise<T>;
    const cancelled: string[] = [];
    let sawCancel: (() => void) | undefined;
    const cancel = new Promise<void>((resolve) => {
      sawCancel = resolve;
    });
    const aborted: string[] = [];
    let sawAbort: (() => void) | undefined;
    const abort = new Promise<void>((resolve) => {
      sawAbort = resolve;
    });
    const waits = new AbortController();
    const handlers: Readonly<
      Record<string, (signal: AbortSignal) => Response | Promise<Response>>
    > = {
      pull: () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(bytes.encode(look()));
              controller.close();
            },
          }),
        ),
      lazy: () =>
        new Response(
          new ReadableStream(
            {
              async pull(controller) {
                await turn();
                controller.enqueue(bytes.encode(look()));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      generator: () =>
        new Response(
          (async function* () {
            yield bytes.encode(`${look()} `);
            await turn();
            yield bytes.encode(look());
          })() as unknown as ReadableStream,
        ),
      stream: () =>
        Respond.stream(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                await turn();
                controller.enqueue(bytes.encode(look()));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      thenable: () => thenable(() => new Response(look())),
      bytes: () => new Response(look(), { status: 201, headers: { 'x-kept': 'yes' } }),
      cancel: () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await turn();
              controller.enqueue(bytes.encode('chunk'));
            },
            cancel() {
              cancelled.push(look());
              sawCancel?.();
            },
          }),
        ),
      signal: (signal) => {
        signal.addEventListener('abort', () => {
          aborted.push(look());
          sawAbort?.();
        });
        return new Response('waiting');
      },
    };
    const plugin = definePlugin({
      name: 'acme',
      setup({ routes, mountPath }) {
        for (const [name, handler] of Object.entries(handlers)) {
          routes.add({
            methods: ['GET'],
            path: `${mountPath}/${name}`,
            access: publicAccess('fixture'),
            handler: ({ signal }) => handler(signal),
          });
        }
        routes.add({
          methods: ['GET'],
          path: `${mountPath}/access`,
          access: () => thenable(() => look() === 'undefined'),
          middleware: [() => thenable(() => new Response(look()))],
          handler: () => new Response('unreached'),
        });
        routes.guard((request) =>
          request.url.endsWith('/guarded')
            ? thenable(
                () =>
                  new Response(
                    new ReadableStream(
                      {
                        async pull(controller) {
                          await turn();
                          controller.enqueue(bytes.encode(look()));
                          controller.close();
                        },
                      },
                      { highWaterMark: 0 },
                    ),
                  ),
              )
            : undefined,
        );
      },
    })();
    const app = await open(t, {
      plugins: {
        use: [site()],
        sources: [
          fixtureSource([
            resolvedPlugin(sourceManifest('acme', ['http.routes', 'http.guard']), plugin),
          ]),
        ],
      },
    });
    const get = async (path: string, init?: RequestInit): Promise<Response> =>
      app.fetch(new Request(`http://localhost/${path}`, init));
    const seen: Record<string, string> = {};
    for (const name of ['pull', 'lazy', 'generator', 'stream', 'thenable', 'access']) {
      seen[name] = await (await get(`plugins/acme/${name}`)).text();
    }
    seen['guarded'] = await (await get('guarded')).text();
    assert.deepEqual(seen, {
      pull: 'undefined',
      lazy: 'undefined',
      generator: 'undefined undefined',
      stream: 'undefined',
      thenable: 'undefined',
      access: 'undefined',
      guarded: 'undefined',
    });

    // What a response says is untouched, and bytes are still sent as bytes.
    const whole = await get('plugins/acme/bytes');
    assert.equal(whole.status, 201);
    assert.equal(whole.headers.get('x-kept'), 'yes');
    assert.equal(whole.headers.get('content-length'), String('undefined'.length));

    const reader = (await get('plugins/acme/cancel')).body?.getReader();
    assert.ok(reader !== undefined);
    await reader.read();
    await reader.cancel();
    await cancel;
    assert.deepEqual(cancelled, ['undefined']);

    await get('plugins/acme/signal', { signal: waits.signal });
    withAppScope(app.services, () => waits.abort());
    await abort;
    assert.deepEqual(aborted, ['undefined']);
  });

  it('hears a deadline in the gated scope', async (t) => {
    const aborted: string[] = [];
    const plugin = definePlugin({
      name: 'acme',
      setup({ routes, mountPath }) {
        routes.add({
          methods: ['GET'],
          path: mountPath,
          access: publicAccess('fixture'),
          timeoutMs: 1,
          handler: ({ signal }) =>
            new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                aborted.push(ambient());
                resolve(new Response('late'));
              });
            }),
        });
      },
    })();
    const app = await open(t, {
      plugins: {
        use: [site()],
        sources: [fixtureSource([resolvedPlugin(sourceManifest('acme', ['http.routes']), plugin)])],
      },
    });
    const response = await app.fetch(new Request('http://localhost/plugins/acme'));
    assert.equal(response.status, 504);
    assert.deepEqual(aborted, ['undefined']);
  });

  it('transforms a response of the site, whose body keeps the scope of the site', async (t) => {
    const bytes = new TextEncoder();
    const look = ambient;
    const body = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            controller.enqueue(bytes.encode(look()));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
    const page = definePlugin({
      name: 'page',
      setup({ routes }) {
        for (const path of ['/read', '/kept', '/wrapped']) {
          routes.add({
            methods: ['GET'],
            path,
            access: publicAccess('fixture'),
            handler: () => new Response(body()),
          });
        }
      },
    });
    const plugin = definePlugin({
      name: 'acme',
      setup({ routes }) {
        routes.transform(['api'], async (response, { url }) => {
          if (url.pathname === '/kept') return response;
          if (url.pathname === '/read') return new Response(`${await response.text()} ${look()}`);
          const { body: source } = response;
          assert.ok(source !== null);
          return new Response(
            source.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                flush(controller) {
                  controller.enqueue(bytes.encode(` ${look()}`));
                },
              }),
            ),
          );
        });
      },
    })();
    const app = await open(t, {
      plugins: {
        use: [site(), page()],
        sources: [
          fixtureSource([resolvedPlugin(sourceManifest('acme', ['http.transform']), plugin)]),
        ],
      },
    });
    const seen: string[] = [];
    for (const path of ['/kept', '/read', '/wrapped']) {
      seen.push(await (await app.fetch(new Request(`http://localhost${path}`))).text());
    }
    assert.deepEqual(seen, ['secret', 'secret undefined', 'secret undefined']);
  });

  it('runs its settings listener and its cleanup in the gated scope', async () => {
    const seen: string[] = [];
    const look = ambient;
    let notify: ((values: Readonly<Record<string, unknown>>) => void) | undefined;
    const plugin = definePlugin({
      name: 'acme',
      setup({ settings }) {
        const stop = settings.subscribe(() => seen.push(`changed ${look()}`));
        return () => {
          seen.push(`closed ${look()}`);
          stop();
        };
      },
    })();
    const app = await createApplication(
      load({
        plugins: {
          use: [site()],
          sources: [
            fixtureSource([
              resolvedPlugin(sourceManifest('acme'), plugin, {
                settings: {
                  current: () => ({}),
                  subscribe(listener) {
                    notify = listener;
                    return () => {
                      notify = undefined;
                    };
                  },
                },
              }),
            ]),
          ],
        },
      }),
      { env: ENV },
    );
    // The site's own work announces the change and closes the app.
    withAppScope(app.services, () => {
      assert.equal(look(), 'secret');
      notify?.({});
    });
    await withAppScope(app.services, () => app.close());
    assert.deepEqual(seen, ['changed undefined', 'closed undefined']);
    assert.equal(notify, undefined);
  });

  it('offers a service under its own name and reads its settings', async (t) => {
    const own = createServiceToken<string>('acme.greeting');
    let notify: ((values: Readonly<Record<string, unknown>>) => void) | undefined;
    const changes: unknown[] = [];
    const plugin = definePlugin({
      name: 'acme',
      provides: [own],
      setup({ services, settings }) {
        services.provide(own, String(settings.current()['greeting']));
        assert.equal(services.get(own), 'hello');
        return settings.subscribe((values) => changes.push(values['greeting']));
      },
    })();
    const app = await open(t, {
      plugins: {
        sources: [
          fixtureSource([
            resolvedPlugin(sourceManifest('acme', ['services.provide']), plugin, {
              settings: {
                current: () => ({ greeting: 'hello' }),
                subscribe(listener) {
                  notify = listener;
                  return () => {
                    notify = undefined;
                  };
                },
              },
            }),
          ]),
        ],
      },
    });
    assert.equal(app.services.get(own), 'hello');
    notify?.({ greeting: 'hi' });
    assert.deepEqual(changes, ['hi']);
    await app.close();
    assert.equal(notify, undefined);
  });

  it('warns once per plugin left out, naming it and the code only', async (t) => {
    const warnings: Error[] = [];
    const listener = (warning: Error): void => {
      if ((warning as { readonly code?: string }).code === 'JSAILS_PLUGIN_SKIPPED') {
        warnings.push(warning);
      }
    };
    process.on('warning', listener);
    t.after(() => process.off('warning', listener));
    await open(t, {
      plugins: {
        ...MANAGED,
        sources: [
          fixtureSource([
            resolvedPlugin(
              sourceManifest('acme', ['mail.send']),
              () => {
                throw new Error('secret path');
              },
              { origin: 'managed' },
            ),
          ]),
        ],
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      warnings.map(({ message }) => message),
      ['plugin acme was left out: load_failed'],
    );
  });
});
