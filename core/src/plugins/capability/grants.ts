/**
 * The permissions a gated plugin runs with.
 *
 * A plugin's effective grants are the permissions its manifest declares, kept
 * only where the grant record of its installation lists the same permission
 * and the ceiling its source states covers it. They are computed again at
 * every boot from those three inputs and stored nowhere, so narrowing any one
 * of them narrows the next boot: a manifest that stopped asking, a grant an
 * operator withdrew, a ceiling a deploy lowered. A recorded grant is an exact
 * permission; only a ceiling may use `id:*`.
 */

import { ceilingCovers, parsePermission, type CompiledCeiling } from '../permissions/index.js';

/** The permissions a gated plugin holds, checked against the registry. */
export interface PluginGrants {
  /** The granted permissions as declared, in manifest order. */
  readonly permissions: readonly string[];
  /** Whether the unscoped permission `id`, or the scoped `id:scope`, is granted. */
  has(permission: string): boolean;
  /** The granted scopes of the scoped permission `id`, in manifest order. */
  scopes(id: string): readonly string[];
}

/** The grants made of exactly `permissions`; an unregistered one grants nothing. */
export function createGrants(permissions: readonly string[]): PluginGrants {
  const held = new Set<string>();
  const scopes = new Map<string, string[]>();
  for (const permission of permissions) {
    const parsed = parsePermission(permission);
    if (!parsed.ok || held.has(permission)) continue;
    held.add(permission);
    const { definition, scope } = parsed.permission;
    if (scope === undefined) continue;
    const list = scopes.get(definition.id) ?? [];
    list.push(scope);
    scopes.set(definition.id, list);
  }
  return Object.freeze({
    permissions: Object.freeze([...held]),
    has: (permission: string) => held.has(permission),
    scopes: (id: string) => Object.freeze([...(scopes.get(id) ?? [])]),
  });
}

/** What {@link effectiveGrants} intersects. */
export interface GrantInputs {
  /** The permissions the manifest declares. */
  readonly declared: readonly string[];
  /** The permissions the installation was granted. */
  readonly recorded: readonly string[];
  /** The source's ceiling; `undefined` when it states none. */
  readonly ceiling: CompiledCeiling | undefined;
}

/** The effective grants: declared by the manifest, recorded, and under the ceiling. */
export function effectiveGrants(inputs: GrantInputs): PluginGrants {
  const { ceiling } = inputs;
  const recorded = new Set(inputs.recorded);
  return createGrants(
    inputs.declared.filter(
      (permission) =>
        recorded.has(permission) && (ceiling === undefined || ceilingCovers(ceiling, permission)),
    ),
  );
}
