/**
 * The setup context of a gated plugin.
 *
 * {@link CONTEXT_RULES} has one rule per member of the setup context and the
 * gated context is built from that table alone, so a member added to the
 * contract does not compile until it has a rule, and a member without one is
 * absent from what a gated plugin receives. A rule either grants a member to
 * every plugin because it carries no authority (the plugin's own name), or
 * names the permissions that open it, or refuses it.
 *
 * | Member | A gated plugin gets |
 * | --- | --- |
 * | `name`, `key`, `options`, `roles`, `mode`, `environment`, `rootDir`, `mountPath` | the value: no authority |
 * | `settings` | the values: no authority; a listener runs in the gated scope |
 * | `env` | the variables its definition declares, each refused at resolution without `env.read:<NAME>` |
 * | `services` | what it offers, and the tokens whose permission label its grants cover |
 * | `lifecycle` | nothing: no permission grants work outside the framework's own calls |
 * | `project` | nothing: the application's modules are its own |
 * | `contributions` | nothing: they are the other plugins' code |
 * | `routes` | `http.routes`, `http.routes.any`, `admin.pages`, `http.guard`, `http.transform`; the actor with `auth.session.read` |
 * | `fetch` | the hosts its `net.fetch:<host>` grants name |
 * | `data` | its own models with `data.own`, others by `data.read:<Model>` and `data.write:<Model>` |
 *
 * This is a capability gate, not a sandbox: plugin code runs in the process
 * with the application's privileges and can reach `node:fs` or `process.env`
 * without asking. What it guarantees is that nothing is wired into the
 * application, and no service is handed out, beyond what the grants say.
 */

import { isIdentifier } from '../../errors/context-schema.js';
import { isRecord } from '../../json/shape.js';
import type { ProjectLoader } from '../../kernel/project-loader.js';
import type { HttpRoutes } from '../../server/http-routes.js';
import type { GuardedFetchOptions } from '../../support/guarded-fetch.server.js';
import { PluginErrors } from '../contract/errors.js';
import type { PluginContributionReader } from '../contract/contribution-sources.js';
import type { PluginInstance, PluginServices, PluginSetupContext } from '../contract/instance.js';
import type { PluginLifecycle } from '../contract/lifecycle.js';
import type { ServiceRegistry } from '../../extensions/services.js';
import { createGatedRoutes } from './gated-routes.js';
import { runInGatedScope } from './gated-scope.js';
import { notPermitted, type GatedServices } from './gated-services.js';
import { contributedModels, openDataScope } from './open-context.js';
import type { PluginGate } from './plugin-gate.js';
import type { PluginSettings } from './plugin-settings.js';

/** What a rule builds a member from. */
export interface RuleInput {
  readonly gate: PluginGate;
  readonly instance: PluginInstance;
  /** The context a plugin the app config declares would receive. */
  readonly open: PluginSetupContext;
  /** The application's whole registry. */
  readonly registry: ServiceRegistry;
  readonly services: GatedServices;
}

/** How a gated plugin gets one context member. */
export interface ContextRule<K extends keyof PluginSetupContext> {
  /**
   * `granted`: part of every gated context, because it carries no authority.
   * `gated`: opened by the permissions listed. `refused`: every use throws.
   */
  readonly access: 'granted' | 'gated' | 'refused';
  /** The ids of the permissions that open the member, or parts of it. */
  readonly permissions: readonly string[];
  build(input: RuleInput): PluginSetupContext[K];
}

/** A member without authority: every gated plugin gets it as it is. */
function granted<K extends keyof PluginSetupContext>(member: K): ContextRule<K> {
  return Object.freeze({
    access: 'granted',
    permissions: Object.freeze([]),
    build: ({ open }: RuleInput) => open[member],
  });
}

function gated<K extends keyof PluginSetupContext>(
  permissions: readonly string[],
  build: (input: RuleInput) => PluginSetupContext[K],
): ContextRule<K> {
  return Object.freeze({ access: 'gated', permissions: Object.freeze([...permissions]), build });
}

/** One rule per setup-context member. */
export const CONTEXT_RULES: {
  readonly [K in keyof Required<PluginSetupContext>]: ContextRule<K>;
} = Object.freeze({
  name: granted('name'),
  key: granted('key'),
  options: granted('options'),
  roles: granted('roles'),
  mode: granted('mode'),
  environment: granted('environment'),
  rootDir: granted('rootDir'),
  mountPath: granted('mountPath'),
  settings: Object.freeze({
    access: 'granted' as const,
    permissions: Object.freeze([]),
    // A change is announced from the work that saved it, the site's own.
    build: ({ open, services }: RuleInput): PluginSettings =>
      Object.freeze({
        current: () => open.settings.current(),
        subscribe: (listener: Parameters<PluginSettings['subscribe']>[0]) =>
          open.settings.subscribe((values) => {
            runInGatedScope(services.registry, () => listener(values));
          }),
      }),
  }),
  env: gated<'env'>(['env.read'], ({ gate, open }) => {
    for (const variable of Object.keys(open.env)) {
      if (!gate.grants.has(`env.read:${variable}`)) {
        throw notPermitted(gate, `env.read:${variable}`);
      }
    }
    return open.env;
  }),
  services: gated<'services'>(
    ['services.provide', 'services.replace'],
    ({ open, services }): PluginServices => services.setup(open.services),
  ),
  lifecycle: Object.freeze({
    access: 'refused' as const,
    permissions: Object.freeze([]),
    build: ({ gate }: RuleInput): PluginLifecycle =>
      Object.freeze({
        register(_roles: unknown, unit: unknown): void {
          throw new PluginErrors.Error('lifecycle_refused', {
            plugin: gate.id,
            unit: isRecord(unit) && isIdentifier(unit['name']) ? unit['name'] : '_',
          });
        },
      }),
  }),
  project: Object.freeze({
    access: 'refused' as const,
    permissions: Object.freeze([]),
    build: ({ gate }: RuleInput): ProjectLoader => {
      const refuse = (): Promise<never> =>
        Promise.reject(new PluginErrors.Error('project_refused', { plugin: gate.id }));
      return Object.freeze({ manifest: refuse, close: refuse });
    },
  }),
  contributions: Object.freeze({
    access: 'refused' as const,
    permissions: Object.freeze([]),
    build: ({ gate }: RuleInput): PluginContributionReader => {
      const refuse = (): never => {
        throw new PluginErrors.Error('contributions_refused', { plugin: gate.id });
      };
      return Object.freeze({ of: refuse, run: refuse });
    },
  }),
  routes: gated<'routes'>(
    [
      'http.routes',
      'http.routes.any',
      'http.guard',
      'http.transform',
      'admin.pages',
      'auth.session.read',
    ],
    ({ gate, open, services }): HttpRoutes =>
      createGatedRoutes(gate, open.routes, services.registry),
  ),
  fetch: gated<'fetch'>(['net.fetch'], ({ gate, open }) => {
    const hosts = gate.grants.scopes('net.fetch');
    return async (url, options) => {
      if (hosts.length === 0) throw notPermitted(gate, 'net.fetch');
      return open.fetch(url, grantedFetchOptions(hosts, options));
    };
  }),
  data: gated<'data'>(['data.own', 'data.read', 'data.write'], ({ gate, instance, registry }) =>
    Object.freeze({
      open: async () => {
        const { grants } = gate;
        const read = grants.scopes('data.read');
        const write = grants.scopes('data.write');
        const owns = grants.has('data.own');
        if (!owns && read.length === 0 && write.length === 0) throw notPermitted(gate, 'data.own');
        return openDataScope(registry, {
          plugin: gate.id,
          owned: owns ? await contributedModels(instance) : [],
          read,
          write,
        });
      },
    }),
  ),
});

/**
 * The options of a gated request: the hosts a caller names are kept only where
 * granted, and reaching a private address is never granted.
 */
function grantedFetchOptions(
  hosts: readonly string[],
  options: GuardedFetchOptions,
): GuardedFetchOptions {
  const named: unknown = options?.allowHosts;
  return {
    ...options,
    allowPrivate: false,
    allowHosts: Array.isArray(named)
      ? hosts.filter((host) => (named as readonly unknown[]).includes(host))
      : hosts,
  };
}

/** The context of the gated plugin `instance`, built from {@link CONTEXT_RULES}. */
export function createGatedContext(input: RuleInput): PluginSetupContext {
  const context: Partial<Record<keyof PluginSetupContext, unknown>> = {};
  for (const member of Object.keys(CONTEXT_RULES) as (keyof PluginSetupContext)[]) {
    context[member] = CONTEXT_RULES[member].build(input);
  }
  return Object.freeze(context) as unknown as PluginSetupContext;
}
