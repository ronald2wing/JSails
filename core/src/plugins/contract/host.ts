/**
 * Running one plugin instance: the steps the application runner and the
 * testing harness share, so the harness checks exactly what the runner does.
 *
 * 1. `readPluginEnv` validates the instance's environment variables
 *    (`config.invalid_env`); the runner reads the process environment, the
 *    harness only what a test passes.
 * 2. `declareSubstrate` asks the plugin for its substrate resources, and
 *    `openSubstrate` registers each as a lazy handle the host closes later.
 * 3. `runPluginSetup` checks the required services, hands setup a context whose
 *    service view admits only declared tokens, loads a lazy setup module, and
 *    afterwards checks that every declared service was provided. Lifecycle
 *    registrations are validated here and handed to the host, whose policy
 *    decides what to do with them. The instance's HTTP registrar comes from
 *    the host, which decides what the instance may register; this module
 *    closes it when setup returns, as it closes the lifecycle.
 *
 * An instance the kernel bound a gate to (`capability/plugin-gate.ts`) gets the
 * context of `capability/gated-context.ts`, built from the one described above
 * and the instance's grants; its substrate declaration is never asked for. The
 * gate's modules are imported only when such an instance runs, so this module
 * stays in the browser tier with the runner that imports it.
 */

import { contributedModels, openPluginData } from '../capability/open-context.js';
import { gateOf, gatedMountPath, type PluginGate } from '../capability/plugin-gate.js';
import type { GatedServices } from '../capability/gated-services.js';
import type { PluginModelSource } from '../capability/plugin-data.js';
import { EMPTY_SETTINGS } from '../capability/plugin-settings.js';
import { createLazyResource, type LazyResource } from '../../extensions/lazy-resource.js';
import {
  isServiceToken,
  type ServiceRegistrar,
  type ServiceToken,
} from '../../extensions/services.js';
import type { HttpRoutes } from '../../server/http-routes.js';
import type { GuardedFetch } from '../../support/guarded-fetch.server.js';
import { parsePluginEnv } from './env-variables.js';
import type { ProjectLoader } from '../../kernel/project-loader.js';
import { createContributionReader } from './contribution-sources.js';
import { PluginErrors } from './errors.js';
import {
  isLazyModule,
  runtimeDefinitionOf,
  type PluginCleanup,
  type PluginInstance,
  type PluginMode,
  type PluginModel,
  type PluginServices,
  type PluginSetup,
  type PluginSetupContext,
  type SubstrateContext,
  type SubstrateHandle,
  type SubstrateResource,
} from './instance.js';
import {
  checkLifecycleRegistration,
  type LifecycleRegistration,
  type PluginLifecycle,
  type PluginRole,
} from './lifecycle.js';

/** What a host gives the plugins it runs. */
export interface PluginHost {
  /** Every instance the host runs, in graph order. */
  readonly instances: readonly PluginInstance[];
  /** The registry every plugin of the host reads and provides into. */
  readonly registry: ServiceRegistrar;
  /** The roles the process runs. */
  readonly roles: ReadonlySet<PluginRole>;
  /** The mode the process runs in. */
  readonly mode: PluginMode;
  /** The name of the environment the process runs in. */
  readonly environment: string;
  /** The absolute application root. */
  readonly rootDir: string;
  /** The source of the application's build manifest. */
  readonly project: ProjectLoader;
  /** Accept or refuse a validated lifecycle registration. */
  readonly registerUnit: (registration: LifecycleRegistration) => void;
  /** The HTTP registrar of `instance`, with the grants this host gives it. */
  readonly routes: (instance: PluginInstance) => HttpRoutes;
  /** Outbound HTTP, as a plugin the app config declares makes it. */
  readonly fetch: GuardedFetch;
  /** Run a setup call (the runner enters the ambient application scope here). */
  readonly run: <T>(call: () => T) => T;
}

/**
 * The instance's validated environment variables, read from `source` (the
 * process environment unless given).
 */
export function readPluginEnv(
  instance: PluginInstance,
  source?: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, unknown>> {
  return parsePluginEnv(instance.name, runtimeDefinitionOf(instance).env, source);
}

function isSubstrateResource(value: unknown): value is SubstrateResource<unknown> {
  if (value === null || typeof value !== 'object') return false;
  const resource = value as Record<string, unknown>;
  return (
    isServiceToken(resource['token']) &&
    typeof resource['create'] === 'function' &&
    typeof resource['close'] === 'function'
  );
}

/**
 * The substrate resources the instance declares for its options, environment
 * and application. A gated instance declares none: the kernel refuses its
 * definition one, and this refuses it again.
 */
export function declareSubstrate(
  instance: PluginInstance,
  env: Readonly<Record<string, unknown>>,
  application: Omit<SubstrateContext, 'options' | 'env'>,
): readonly SubstrateResource<unknown>[] {
  const declare = runtimeDefinitionOf(instance).substrate;
  if (declare === undefined || gateOf(instance) !== undefined) return [];
  const declared: unknown = declare({ options: instance.options, env, ...application });
  if (!Array.isArray(declared) || !declared.every(isSubstrateResource)) {
    throw new PluginErrors.Error('invalid_substrate', { plugin: instance.name });
  }
  return Object.freeze([...declared]);
}

/**
 * The models the gated instances among `instances` contribute, for the data
 * layer's substrate to bind. Each is loaded once, on first use.
 */
export function gatedModelSources(
  instances: readonly PluginInstance[],
): readonly PluginModelSource[] {
  return Object.freeze(
    instances.flatMap((instance) => {
      const gate = gateOf(instance);
      if (
        gate?.tablePrefix === undefined ||
        !gate.grants.has('data.own') ||
        !runtimeDefinitionOf(instance).contributes.includes('schema')
      ) {
        return [];
      }
      let loading: Promise<readonly PluginModel[]> | undefined;
      return [
        Object.freeze({
          plugin: instance.name,
          tablePrefix: gate.tablePrefix,
          load: () => (loading ??= gatedModels(instance)),
        }),
      ];
    }),
  );
}

/**
 * The models of a gated instance, loaded in no application scope: what loads
 * them is the first statement of any request, and its scope is the site's.
 */
async function gatedModels(instance: PluginInstance): Promise<readonly PluginModel[]> {
  const { runInGatedScope } = await import('../capability/gated-scope.js');
  return runInGatedScope(undefined, () => contributedModels(instance));
}

/**
 * Register each resource under its token as a handle that opens it on first
 * use. Returns the resources, for the host to close once after every cleanup.
 */
export function openSubstrate(
  registry: ServiceRegistrar,
  resources: readonly SubstrateResource<unknown>[],
): readonly LazyResource<unknown>[] {
  return resources.map((resource) => {
    const lazy = createLazyResource({
      create: () => resource.create(),
      close: (value) => resource.close(value),
    });
    const handle: SubstrateHandle<unknown> = Object.freeze({
      get closed() {
        return lazy.closed;
      },
      get: () => lazy.get(),
    });
    registry.provide(resource.token, handle);
    return lazy;
  });
}

/** The service views of each registry's gated plugins, one per plugin. */
const gatedViews = new WeakMap<ServiceRegistrar, WeakMap<PluginGate, GatedServices>>();

/**
 * The service view of `gate` over `registry`: one for the plugin's setup, its
 * routes and its contributed code, so a service it offered itself is in reach
 * of all of them.
 */
async function gatedView(gate: PluginGate, registry: ServiceRegistrar): Promise<GatedServices> {
  const { createGatedServices } = await import('../capability/gated-services.js');
  let views = gatedViews.get(registry);
  if (views === undefined) {
    views = new WeakMap();
    gatedViews.set(registry, views);
  }
  let view = views.get(gate);
  if (view === undefined) {
    view = createGatedServices(gate, registry);
    views.set(gate, view);
  }
  return view;
}

/** The setup-time service view: declared tokens only. */
function declaredServices(
  instance: PluginInstance,
  substrate: readonly SubstrateResource<unknown>[],
  registry: ServiceRegistrar,
  provided: Set<ServiceToken<unknown>>,
): PluginServices {
  const readable = new Set<ServiceToken<unknown>>([
    ...instance.requires,
    ...instance.optional,
    ...instance.provides,
    ...substrate.map((resource) => resource.token),
  ]);
  const providable = new Set(instance.provides);
  const checkRead = (token: ServiceToken<unknown>): void => {
    if (!readable.has(token)) {
      throw new PluginErrors.Error('undeclared_service', {
        plugin: instance.name,
        token: isServiceToken(token) ? token.name : '_',
        access: 'read',
      });
    }
  };
  return Object.freeze({
    has<T>(token: ServiceToken<T>): boolean {
      checkRead(token);
      return registry.has(token);
    },
    tryGet<T>(token: ServiceToken<T>): T | undefined {
      checkRead(token);
      return registry.tryGet(token);
    },
    get<T>(token: ServiceToken<T>): T {
      checkRead(token);
      return registry.get(token);
    },
    provide<T>(token: ServiceToken<T>, value: T): void {
      if (!providable.has(token)) {
        throw new PluginErrors.Error('undeclared_service', {
          plugin: instance.name,
          token: isServiceToken(token) ? token.name : '_',
          access: 'provide',
        });
      }
      registry.provide(token, value);
      provided.add(token);
    },
  });
}

async function loadSetup(instance: PluginInstance): Promise<PluginSetup> {
  const setup = runtimeDefinitionOf(instance).setup;
  if (!isLazyModule(setup)) return setup;
  const module: unknown = await setup.load();
  const loaded: unknown =
    module !== null && typeof module === 'object'
      ? (module as { readonly default?: unknown }).default
      : undefined;
  if (typeof loaded !== 'function') {
    throw new PluginErrors.Error('invalid_setup_module', { plugin: instance.name });
  }
  return loaded as PluginSetup;
}

/** `routes` refusing every call once `open` says setup is over. */
function closingRoutes(plugin: string, routes: HttpRoutes, open: () => boolean): HttpRoutes {
  const check = (): void => {
    if (!open()) throw new PluginErrors.Error('routes_closed', { plugin });
  };
  return Object.freeze({
    add(spec) {
      check();
      routes.add(spec);
    },
    mount(prefix, handler, options) {
      check();
      routes.mount(prefix, handler, options);
    },
    guard(guard) {
      check();
      routes.guard(guard);
    },
    transform(kinds, transform) {
      check();
      routes.transform(kinds, transform);
    },
  } satisfies HttpRoutes);
}

/**
 * Run the instance's setup on `host`. Returns the cleanup it returned. A
 * declared service the setup did not provide fails after that cleanup ran.
 */
export async function runPluginSetup(
  instance: PluginInstance,
  env: Readonly<Record<string, unknown>>,
  substrate: readonly SubstrateResource<unknown>[],
  host: PluginHost,
): Promise<PluginCleanup | undefined> {
  for (const token of instance.requires) {
    if (!host.registry.has(token)) {
      throw new PluginErrors.Error('missing_service', {
        plugin: instance.name,
        token: token.name,
      });
    }
  }
  const provided = new Set<ServiceToken<unknown>>();
  let settingUp = true;
  const lifecycle: PluginLifecycle = Object.freeze({
    register(roles: readonly PluginRole[], unit: unknown, options?: unknown): void {
      if (!settingUp) {
        throw new PluginErrors.Error('invalid_lifecycle_unit', {
          plugin: instance.name,
          problem: 'after_setup',
        });
      }
      host.registerUnit(checkLifecycleRegistration(instance.name, roles, unit, options));
    },
  });
  const gate = gateOf(instance);
  const open: PluginSetupContext<unknown, Readonly<Record<string, unknown>>> = Object.freeze({
    name: instance.name,
    key: instance.key,
    options: instance.options,
    env,
    services: declaredServices(instance, substrate, host.registry, provided),
    roles: host.roles,
    mode: host.mode,
    environment: host.environment,
    rootDir: host.rootDir,
    project: host.project,
    lifecycle,
    routes: closingRoutes(instance.name, host.routes(instance), () => settingUp),
    mountPath: gate === undefined ? '/' : gatedMountPath(gate.id),
    settings: gate?.settings ?? EMPTY_SETTINGS,
    fetch: host.fetch,
    data: openPluginData(instance, host.registry),
    contributions: createContributionReader(host, gatedView),
  });
  let context = open;
  let run = host.run;
  if (gate !== undefined) {
    const [{ createGatedContext }, { runInGatedScope }, services] = await Promise.all([
      import('../capability/gated-context.js'),
      import('../capability/gated-scope.js'),
      gatedView(gate, host.registry),
    ]);
    context = createGatedContext({ gate, instance, open, registry: host.registry, services });
    run = (call) => runInGatedScope(services.registry, call);
  }
  let result: unknown;
  try {
    result = await run(async () => (await loadSetup(instance))(context));
  } finally {
    settingUp = false;
  }
  const returned = typeof result === 'function' ? (result as PluginCleanup) : undefined;
  // A gated plugin's cleanup runs in its scope as its setup did.
  const cleanup =
    gate === undefined || returned === undefined ? returned : () => run(async () => returned());
  const missing = instance.provides.find((token) => !provided.has(token));
  if (missing === undefined) return cleanup;
  const error = new PluginErrors.Error('missing_provision', {
    plugin: instance.name,
    token: missing.name,
  });
  if (cleanup !== undefined) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'plugin setup failed', { cause: error });
    }
  }
  throw error;
}
