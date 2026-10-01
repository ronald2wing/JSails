/**
 * Plugin source fixtures: a source that supplies given plugins and counts its
 * calls, and the parsed manifests those plugins carry.
 */

import type { PluginInstance } from '../../src/plugins/contract/instance.js';
import type { PluginManifestV1 } from '../../src/plugins/manifest/index.js';
import type {
  PluginSource,
  PluginSourceInput,
  PluginSourceIssue,
  ResolvedPlugin,
} from '../../src/plugins/plugin-source.js';
import { parsedManifest } from './manifest-fixture.js';

/** A parsed manifest of plugin `id` declaring `permissions`. */
export function sourceManifest(
  id: string,
  permissions: readonly string[] = [],
  fields: Partial<PluginManifestV1> = {},
): PluginManifestV1 {
  return parsedManifest({
    id,
    version: '1.0.0',
    jsailsCompat: '^1.0.0',
    entry: './index.mjs',
    permissions,
    ...fields,
  });
}

/** A resolved plugin, granted everything its manifest declares unless `overrides` say otherwise. */
export function resolvedPlugin(
  manifest: PluginManifestV1,
  instance: PluginInstance | (() => PluginInstance | Promise<PluginInstance>),
  overrides: Partial<ResolvedPlugin> = {},
): ResolvedPlugin {
  return {
    manifest,
    origin: 'lock',
    grants: manifest.permissions,
    load: async () => (typeof instance === 'function' ? instance() : instance),
    ...overrides,
  };
}

/** A source answering with `plugins`, and the inputs it was called with. */
export function fixtureSource(
  plugins: readonly ResolvedPlugin[] | ((input: PluginSourceInput) => readonly ResolvedPlugin[]),
  options: {
    readonly name?: string;
    readonly ceiling?: readonly string[];
    readonly issues?: readonly PluginSourceIssue[];
  } = {},
): PluginSource & { readonly calls: PluginSourceInput[] } {
  const calls: PluginSourceInput[] = [];
  return {
    name: options.name ?? 'fixtures',
    ...(options.ceiling === undefined ? {} : { ceiling: options.ceiling }),
    calls,
    async resolve(input) {
      calls.push(input);
      return {
        plugins: typeof plugins === 'function' ? plugins(input) : plugins,
        ...(options.issues === undefined ? {} : { issues: options.issues }),
      };
    },
  };
}
