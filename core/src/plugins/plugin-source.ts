/**
 * The plugin source contract: how code the app config does not name as a
 * plugin joins an application.
 *
 * A source (the marketplace) is stated in the config (`plugins.sources`), so
 * which sources exist is code. The kernel calls each one while it resolves
 * the plugin graph, after the plugins the config declares and before any
 * setup, and holds whatever it answers: every plugin it supplies runs gated
 * by its effective grants, under the id of its manifest, and never in place
 * of one the config declares. What a source cannot say is as deliberate as
 * what it can. It names no owner (the manifest's id is the owner), it cannot
 * call a plugin code (an origin is `lock` or `managed`), and it does not
 * decide the mode: a locked app refuses a `managed` plugin whatever its
 * source thinks. In safe mode, in a static export and in the schema commands
 * no source is called at all.
 */

import type { ActivationMode } from '../app/config/schema.js';
import { isIdentifier } from '../errors/context-schema.js';
import type { ServiceRegistry } from '../extensions/services.js';
import type { SchemaAuthority } from '../kernel/activation/schema-authority.js';
import type { GatedPluginOrigin } from './capability/plugin-gate.js';
import type { PluginSettings } from './capability/plugin-settings.js';
import type { PluginInstance } from './contract/instance.js';
import type { PluginRole } from './contract/lifecycle.js';
import type { PluginManifestV1 } from './manifest/index.js';

/**
 * What the kernel hands a source.
 *
 * @public
 */
export interface PluginSourceInput {
  /** The activation mode the loader sealed. */
  readonly mode: ActivationMode;
  /** The environment of the process. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The roles the process runs. */
  readonly roles: readonly PluginRole[];
  /** The absolute application root. */
  readonly rootDir: string;
  /** The absolute storage directory. */
  readonly storageDir: string;
  /** The names of the plugins the config declares. */
  readonly declared: readonly string[];
  /**
   * The substrate handles of the plugins the config declares (`databaseToken`),
   * opened on first use and closed when the graph is resolved: a source keeps
   * nothing it read through one.
   */
  readonly substrate: ServiceRegistry;
  /** The schema authority; `undefined` in a locked app. */
  readonly schemaAuthority: SchemaAuthority | undefined;
}

/**
 * One plugin a source supplies.
 *
 * @public
 */
export interface ResolvedPlugin {
  /** The verified manifest. Its id owns everything the plugin registers. */
  readonly manifest: PluginManifestV1;
  /** `lock` from the verified lock file, `managed` activated at run time. */
  readonly origin: GatedPluginOrigin;
  /** The permissions recorded for the installation, each exactly as the manifest declares it. */
  readonly grants: readonly string[];
  /** The plugin's settings, already validated; absent means none. */
  readonly settings?: PluginSettings;
  /** Whether a problem with this plugin fails the boot instead of leaving the plugin out. */
  readonly required?: boolean;
  /** Import the plugin: the instance its factory returns. */
  load(): Promise<PluginInstance>;
}

/**
 * Something a source, or the kernel on its behalf, left out of the graph.
 *
 * @public
 */
export interface PluginSourceIssue {
  /** The plugin left out, by id. */
  readonly plugin: string;
  /** A stable code: the kernel's own (`PluginRefusal`), or the source's. */
  readonly code: string;
  /** The permission that is missing, when that is the reason. */
  readonly permission?: string;
}

/**
 * Why the kernel left a source's plugin out of the graph:
 *
 * - `invalid_manifest`: the manifest has no valid id or permissions, or its
 *   table prefix is not in the id's namespace;
 * - `reserved_id`: the id is one the framework uses as an owner;
 * - `duplicate_plugin`: another source, or the same one, supplied the id;
 * - `shadowed_by_code`: the config declares the plugin;
 * - `nested_namespace`: its id and the id or name of a plugin already in the
 *   graph are one the other followed by a dot (`acme`, `acme.forms`), so the
 *   names each owns under its own would be the other's too;
 * - `load_failed`, `invalid_instance`: the module did not load a plugin;
 * - `not_granted`: its declarations need a permission it does not hold;
 * - `refused_declaration`: it declares what no permission allows;
 * - `undeclared_schema`: it owns models its manifest declares no tables for;
 * - `invalid_env`: its environment variables are missing or malformed;
 * - `duplicate_provider`, `unsatisfied_service`, `dependency_cycle`: the graph
 *   has no place for it.
 *
 * @public
 */
export type PluginRefusal =
  | 'invalid_manifest'
  | 'reserved_id'
  | 'duplicate_plugin'
  | 'shadowed_by_code'
  | 'nested_namespace'
  | 'load_failed'
  | 'invalid_instance'
  | 'not_granted'
  | 'refused_declaration'
  | 'undeclared_schema'
  | 'invalid_env'
  | 'duplicate_provider'
  | 'unsatisfied_service'
  | 'dependency_cycle';

/**
 * What a source answers.
 *
 * @public
 */
export interface PluginSourceResult {
  readonly plugins: readonly ResolvedPlugin[];
  /** What the source itself left out. */
  readonly issues?: readonly PluginSourceIssue[];
}

/**
 * A plugin source.
 *
 * @public
 */
export interface PluginSource {
  /** An identifier, unique among the app's sources. */
  readonly name: string;
  /**
   * The most any plugin of this source may hold: registered permissions, or
   * `id:*` for every scope of a scoped one. Absent, the grants alone decide.
   */
  readonly ceiling?: readonly string[];
  /** Resolve the source's plugins. A rejection fails the boot. */
  resolve(input: PluginSourceInput): Promise<PluginSourceResult>;
}

/** Whether `value` has the shape of a {@link PluginSource}. */
export function isPluginSource(value: unknown): value is PluginSource {
  if (value === null || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  return isIdentifier(source['name']) && typeof source['resolve'] === 'function';
}

/**
 * Warn of each plugin the graph of this process left out, by what it is and
 * the code: what a process that runs a graph does once, whichever way it runs.
 */
export function warnSkipped(issues: readonly PluginSourceIssue[]): void {
  for (const issue of issues) {
    const permission = issue.permission === undefined ? '' : ` (${issue.permission})`;
    process.emitWarning(`plugin ${issue.plugin} was left out: ${issue.code}${permission}`, {
      code: 'JSAILS_PLUGIN_SKIPPED',
    });
  }
}
