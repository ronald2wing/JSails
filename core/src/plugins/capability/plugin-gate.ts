/**
 * The gate of a plugin instance a plugin source supplied.
 *
 * Authority is bound to the instance object, not to a name or a flag on it:
 * the kernel builds a fresh instance for the graph and binds its gate in a
 * table only this module holds, so neither the plugin nor its source can
 * claim, widen or shed one. An instance without a gate is code the app config
 * declares. The host and the extension runner read the gate; the gated
 * context (`gated-context.ts`) is built from it.
 */

import type { PluginInstance } from '../contract/instance.js';
import type { PluginGrants } from './grants.js';
import type { PluginSettings } from './plugin-settings.js';

/**
 * Where a gated plugin came from: `lock` (the verified lock file, reviewed
 * with the code) or `managed` (installed at run time, in managed mode only).
 *
 * @public
 */
export type GatedPluginOrigin = 'lock' | 'managed';

/** What the kernel decided about one gated plugin, for one boot. */
export interface PluginGate {
  /** The manifest id: the owner of everything the plugin registers. */
  readonly id: string;
  readonly origin: GatedPluginOrigin;
  readonly grants: PluginGrants;
  readonly settings: PluginSettings;
  /** The table prefix the manifest declares, when it owns tables. */
  readonly tablePrefix: string | undefined;
}

const gates = new WeakMap<PluginInstance, PluginGate>();

/** Bind `gate` to `instance`; only the kernel's plugin resolution calls it, once per instance. */
export function bindGate(instance: PluginInstance, gate: PluginGate): void {
  gates.set(instance, gate);
}

/** The gate of `instance`; `undefined` for code the app config declares. */
export function gateOf(instance: PluginInstance): PluginGate | undefined {
  return gates.get(instance);
}

/** The path a gated plugin's routes are mounted under: no other plugin's is at or under it. */
export function gatedMountPath(id: string): string {
  return `/plugins/${id}`;
}
