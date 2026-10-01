/**
 * Which services a gated plugin reaches and which it may offer.
 *
 * Reaching one takes a permission the token itself names: the provider labels
 * its token (`createServiceToken('mail', { permission: 'mail.send' })`) when
 * the whole service is what that permission describes, and a plugin whose
 * grants cover the label reaches it. A token without a label is reachable by
 * no gated plugin, so a new service is closed until someone decides. A label
 * of a scoped permission takes its scope from the token's key: the family
 * `files.disk` labelled `files.disk` is reachable as `named('media')` under
 * `files.disk:media`, and the family itself under nothing.
 *
 * Offering one takes `services.provide`, and, for a name outside the plugin's
 * own (its id, or `<id>.` / `<id>:` and more), `services.replace`: a token the
 * site left unprovided is still one its code looks up, so answering for it is
 * taking over a service, not adding one. The names the framework's packages
 * use belong to the framework's reserved ids (`jsails-`) alone, whatever an
 * id says.
 */

import { getPermission } from '../permissions/index.js';
import type { ServiceToken } from '../../extensions/services.js';
import type { PluginGrants } from './grants.js';

/** The id prefix reserved to the framework's own publisher, whose plugins provide its services. */
const RESERVED_PREFIX = 'jsails-';

/**
 * The permission a gated plugin must hold to reach `token`, or `undefined`
 * when no permission reaches it.
 */
export function tokenPermission(token: ServiceToken<unknown>): string | undefined {
  const label = token.permission;
  if (label === undefined) return undefined;
  const definition = getPermission(label);
  if (definition === undefined) return undefined;
  if (definition.scoped === undefined) return label;
  return token.key === undefined ? undefined : `${label}:${token.key}`;
}

/** Whether a plugin holding `grants` reaches the service under `token`. */
export function reachesToken(grants: PluginGrants, token: ServiceToken<unknown>): boolean {
  const permission = tokenPermission(token);
  return permission !== undefined && grants.has(permission);
}

/**
 * The first name segment of every service token the framework and its
 * first-party packages create; a repository test holds the list to the
 * sources.
 */
export const FRAMEWORK_SERVICE_ROOTS: ReadonlySet<string> = new Set([
  'auth',
  'blogRepository',
  'blogSearch',
  'broadcast',
  'cache',
  'config',
  'database',
  'diagnostics',
  'encryption',
  'failed-job-store',
  'filesystem',
  'flags',
  'i18n',
  'introspect-providers',
  'job-metrics',
  'jobs',
  'jsails',
  'lease',
  'logging',
  'mail',
  'notifications',
  'page-renderer',
  'plugin',
  'publicationRegistry',
  'route-manifest',
  'seo',
  'server-components',
  'signals',
  'static-site-generator',
  'tenancy',
  'theme',
  'valkey',
]);

/** The first segment of a service token name. */
export function serviceRoot(name: string): string {
  return /^[^.:]*/.exec(name)?.[0] ?? name;
}

function isUnder(name: string, root: string): boolean {
  return name === root || name.startsWith(`${root}.`) || name.startsWith(`${root}:`);
}

/** Whether the service name `name` belongs to the plugin `id`. */
export function ownsServiceName(id: string, name: string): boolean {
  if (id.startsWith(RESERVED_PREFIX)) {
    return isUnder(name, id) || FRAMEWORK_SERVICE_ROOTS.has(serviceRoot(name));
  }
  return !FRAMEWORK_SERVICE_ROOTS.has(serviceRoot(name)) && isUnder(name, id);
}

/** The permissions offering `token` takes. */
export function providePermissions(
  id: string,
  token: ServiceToken<unknown>,
): readonly ('services.provide' | 'services.replace')[] {
  return ownsServiceName(id, token.name)
    ? ['services.provide']
    : ['services.provide', 'services.replace'];
}
