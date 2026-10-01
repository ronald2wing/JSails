/**
 * What a plugin's declarations ask for, read without running its setup.
 *
 * Environment variables, required services, offered services, and
 * contributions are all stated on an instance before its setup runs, so the
 * gate decides them there: a plugin whose declarations need a permission it
 * does not hold is refused before any of its setup is imported. `refused`
 * names the declarations no permission allows: a substrate resource (the
 * kernel opens those before any gate), a release step (it runs with the
 * deploy's authority), and a required service whose token names no permission.
 * An optional service it cannot reach is not asked for: it reads as absent.
 *
 * The manifest agreement gate reads first-party plugins through the same
 * function, so a manifest that would not survive the kernel's gate fails in
 * the repository.
 */

import type { ServiceToken } from '../../extensions/services.js';
import type { PluginContributionSlot, PluginEnvSchema } from '../contract/instance.js';
import { providePermissions, tokenPermission } from './service-access.js';

/** The declarations {@link declarationNeeds} reads. */
export interface DeclarationSource {
  readonly env: PluginEnvSchema | undefined;
  readonly declaresSubstrate: boolean;
  readonly contributes: readonly PluginContributionSlot[];
  readonly requires: readonly ServiceToken<unknown>[];
  readonly provides: readonly ServiceToken<unknown>[];
}

/** A declaration no permission allows a gated plugin. */
export type RefusedDeclaration = 'substrate' | 'release' | 'service';

/** What a plugin's declarations need. */
export interface DeclarationNeeds {
  /** The permissions they take, without repeats. */
  readonly permissions: readonly string[];
  /** The declarations no permission allows, without repeats. */
  readonly refused: readonly RefusedDeclaration[];
}

/** The permission each contribution slot takes; `release` takes none a plugin can hold. */
const SLOT_PERMISSIONS: Readonly<Record<PluginContributionSlot, string | undefined>> =
  Object.freeze({
    schema: 'data.own',
    jobs: 'jobs.define',
    schedules: 'jobs.schedule',
    release: undefined,
  });

/** What the declarations of plugin `id` need. */
export function declarationNeeds(id: string, source: DeclarationSource): DeclarationNeeds {
  const permissions = new Set<string>();
  const refused = new Set<RefusedDeclaration>();
  for (const name of Object.keys(source.env ?? {})) permissions.add(`env.read:${name}`);
  if (source.declaresSubstrate) refused.add('substrate');
  for (const slot of source.contributes) {
    const permission = SLOT_PERMISSIONS[slot];
    if (permission === undefined) refused.add('release');
    else permissions.add(permission);
  }
  for (const token of source.requires) {
    const permission = tokenPermission(token);
    if (permission === undefined) refused.add('service');
    else permissions.add(permission);
  }
  for (const token of source.provides) {
    for (const permission of providePermissions(id, token)) permissions.add(permission);
  }
  return Object.freeze({
    permissions: Object.freeze([...permissions]),
    refused: Object.freeze([...refused]),
  });
}
