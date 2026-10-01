/**
 * The service view of a gated plugin: what it offered itself, and the
 * services whose tokens carry a permission label its grants cover. Everything
 * else is absent (`has` is false, `tryGet` is undefined) or refused (`get`),
 * whether or not it is registered, so the view says nothing about which
 * services the site runs.
 *
 * The plugin's setup reads it through the declared-only view of the host; its
 * route handlers, checks, middleware, guards and transforms get it as their
 * context's `services` and as the ambient application scope, so ambient resolution
 * resolves no more than the context does. A service it offers is an object its
 * callers use: their calls run in their own scope.
 */

import { isIdentifier } from '../../errors/context-schema.js';
import {
  isServiceToken,
  type ServiceRegistry,
  type ServiceToken,
} from '../../extensions/services.js';
import { PluginErrors } from '../contract/errors.js';
import type { PluginServices } from '../contract/instance.js';
import type { PluginGate } from './plugin-gate.js';
import { providePermissions, reachesToken, tokenPermission } from './service-access.js';

/** The services a gated plugin reaches, and the record of those it offered. */
export interface GatedServices {
  /** The view handed to the plugin's code at run time. */
  readonly registry: ServiceRegistry;
  /** The setup view: `declared` (the host's declared-only view) held to the grants. */
  setup(declared: PluginServices): PluginServices;
}

/** The refusal of `permission` to the plugin of `gate`. */
export function notPermitted(gate: PluginGate, permission: string): Error {
  return new PluginErrors.Error('not_permitted', {
    plugin: gate.id,
    permission: isIdentifier(permission) ? permission : '_',
  });
}

/** The refusal of a service no permission reaches. */
function unreachable(gate: PluginGate, token: ServiceToken<unknown>): Error {
  const permission = tokenPermission(token);
  if (permission !== undefined) return notPermitted(gate, permission);
  return new PluginErrors.Error('service_unreachable', {
    plugin: gate.id,
    token: isServiceToken(token) ? token.name : '_',
  });
}

/** The gated service views of `gate` over the application's `registry`. */
export function createGatedServices(gate: PluginGate, registry: ServiceRegistry): GatedServices {
  const offered = new Set<ServiceToken<unknown>>();
  const reaches = (token: ServiceToken<unknown>): boolean =>
    offered.has(token) || (isServiceToken(token) && reachesToken(gate.grants, token));
  return Object.freeze({
    registry: Object.freeze({
      has: <T>(token: ServiceToken<T>): boolean => reaches(token) && registry.has(token),
      tryGet: <T>(token: ServiceToken<T>): T | undefined =>
        reaches(token) ? registry.tryGet(token) : undefined,
      get: <T>(token: ServiceToken<T>): T => {
        if (!reaches(token)) throw unreachable(gate, token);
        return registry.get(token);
      },
    }),
    setup: (declared: PluginServices): PluginServices =>
      Object.freeze({
        // The declared view is asked first, so a token the plugin does not
        // declare fails as undeclared whatever its grants are.
        has: <T>(token: ServiceToken<T>): boolean => declared.has(token) && reaches(token),
        tryGet: <T>(token: ServiceToken<T>): T | undefined => {
          const value = declared.tryGet(token);
          return reaches(token) ? value : undefined;
        },
        get: <T>(token: ServiceToken<T>): T => {
          declared.has(token);
          if (!reaches(token)) throw unreachable(gate, token);
          return declared.get(token);
        },
        provide: <T>(token: ServiceToken<T>, value: T): void => {
          if (isServiceToken(token)) {
            for (const permission of providePermissions(gate.id, token)) {
              if (!gate.grants.has(permission)) throw notPermitted(gate, permission);
            }
          }
          declared.provide(token, value);
          offered.add(token);
        },
      }),
  });
}
