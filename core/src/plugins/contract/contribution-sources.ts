/**
 * The contributions of an application's plugins, as the plugin that consumes
 * a slot reads them (`context.contributions`): the jobs plugin reads every
 * plugin's `jobs` and `schedules`.
 *
 * `of(slot)` lists the plugins that fill the slot and imports none of them.
 * `open()` imports one plugin's module and says how to run its code: in the
 * application scope for a plugin the app config declares, in the plugin's own
 * gated scope (its granted services, no request frame) for one a plugin
 * source supplied, whose module is imported in no application scope. A gated
 * plugin whose grants do not cover a slot it fills never runs
 * (`capability/declarations.ts`), so every plugin listed may fill it. Two
 * keyed instances of one plugin share one module, so the plugin is listed
 * once.
 *
 * Every plugin's setup receives a reader and few use it, so what opening a
 * contribution takes is imported when one is opened.
 */

import { gateOf, type PluginGate } from '../capability/plugin-gate.js';
import type { ServiceRegistrar, ServiceRegistry } from '../../extensions/services.js';
import {
  runtimeDefinitionOf,
  type PluginContributions,
  type PluginContributionSlot,
  type PluginInstance,
} from './instance.js';

/**
 * What one plugin contributes to a slot, imported.
 *
 * @public
 */
export interface OpenedContribution<S extends PluginContributionSlot> {
  readonly values: PluginContributions[S];
  /** Run `work`, code of the plugin, in the scope the plugin's code runs in. */
  run<T>(work: () => T): T;
}

/**
 * A plugin that fills a slot.
 *
 * @public
 */
export interface ContributionSource<S extends PluginContributionSlot> {
  /** The name the plugin's contributions are namespaced by: its id. */
  readonly plugin: string;
  /** Whether a plugin source supplied it, so it holds no more than its grants. */
  readonly gated: boolean;
  /** Import the contribution; `plugin.invalid_contribution` when it is malformed. */
  open(): Promise<OpenedContribution<S>>;
}

/**
 * The contributions of the application's plugins.
 *
 * @public
 */
export interface PluginContributionReader {
  /** The plugins that fill `slot`, in graph order; imports none of them. */
  of<S extends PluginContributionSlot>(slot: S): readonly ContributionSource<S>[];
  /** Run `work`, code of the application, in the application scope. */
  run<T>(work: () => T): T;
}

/** What the reader needs of the host that runs the plugins. */
export interface ContributionHost {
  readonly instances: readonly PluginInstance[];
  readonly registry: ServiceRegistrar;
  readonly run: <T>(call: () => T) => T;
}

/** The service view of a gated plugin, the one its setup and routes have. */
export type GatedView = (
  gate: PluginGate,
  registry: ServiceRegistrar,
) => Promise<{ readonly registry: ServiceRegistry }>;

async function openGated<S extends PluginContributionSlot>(
  instance: PluginInstance,
  gate: PluginGate,
  slot: S,
  host: ContributionHost,
  view: GatedView,
): Promise<OpenedContribution<S>> {
  const [{ loadPluginContribution }, { runInGatedScope }, services] = await Promise.all([
    import('./contributions.js'),
    import('../capability/gated-scope.js'),
    view(gate, host.registry),
  ]);
  const values = await runInGatedScope(undefined, () => loadPluginContribution(instance, slot));
  return Object.freeze({
    values: values as PluginContributions[S],
    run: <T>(work: () => T): T => runInGatedScope(services.registry, work),
  });
}

async function openDeclared<S extends PluginContributionSlot>(
  instance: PluginInstance,
  slot: S,
  host: ContributionHost,
): Promise<OpenedContribution<S>> {
  const { loadPluginContribution } = await import('./contributions.js');
  const values = await host.run(() => loadPluginContribution(instance, slot));
  return Object.freeze({
    values: values as PluginContributions[S],
    run: <T>(work: () => T): T => host.run(work),
  });
}

/** The contribution reader of `host`. */
export function createContributionReader(
  host: ContributionHost,
  view: GatedView,
): PluginContributionReader {
  return Object.freeze({
    of<S extends PluginContributionSlot>(slot: S): readonly ContributionSource<S>[] {
      const seen = new Set<string>();
      const sources: ContributionSource<S>[] = [];
      for (const instance of host.instances) {
        const definition = runtimeDefinitionOf(instance);
        if (!definition.contributes.includes(slot)) continue;
        const gate = gateOf(instance);
        const plugin = gate?.id ?? definition.name;
        if (seen.has(plugin)) continue;
        seen.add(plugin);
        sources.push(
          Object.freeze({
            plugin,
            gated: gate !== undefined,
            open: () =>
              gate === undefined
                ? openDeclared(instance, slot, host)
                : openGated(instance, gate, slot, host, view),
          }),
        );
      }
      return Object.freeze(sources);
    },
    run: <T>(work: () => T): T => host.run(work),
  });
}
