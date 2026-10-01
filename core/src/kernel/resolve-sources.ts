/**
 * The plugin sources' part of stage 3: calling each source of the config and
 * deciding what of its answer joins the graph.
 *
 * The caller (`resolve-plugins.ts`) reads the activation mode and skips all
 * of this in safe mode and in a static export. Here each source is called
 * with the substrate of the code-declared plugins open for the length of the
 * call, and every plugin it supplies is decided in two steps:
 *
 * 1. From its manifest, before its module loads: a valid id that no framework
 *    owner, no code-declared plugin and no earlier plugin of a source has.
 *    Then the module loads and its declarations are held to the effective
 *    grants (`capability/declarations.ts`).
 * 2. Against the graph, as the extension runner will judge it: each of its
 *    required services has a provider, no service has two, and it closes no
 *    cycle. A substrate resource and a legacy extension's contract count as
 *    provided. Leaving one plugin out can strand another, so this repeats
 *    until it changes nothing.
 *
 * What a plugin declared is copied once into a frozen instance the kernel
 * owns, and the gate is bound to that copy, so the definition a plugin was
 * judged by is the one that runs. A plugin that fails is left out and
 * reported when it is managed (an installed plugin must not take the site
 * down with it) and fails the boot when it comes from the lock file or is
 * `required` (the deploy said it runs).
 */

import { isIdentifier } from '../errors/context-schema.js';
import type { LazyResource } from '../extensions/lazy-resource.js';
import {
  createServiceRegistry,
  isServiceToken,
  type ServiceToken,
} from '../extensions/services.js';
import type { ExtensionEntry } from '../extensions/extension.js';
import { isRecord } from '../json/shape.js';
import { declarationNeeds } from '../plugins/capability/declarations.js';
import { effectiveGrants, type PluginGrants } from '../plugins/capability/grants.js';
import { bindGate } from '../plugins/capability/plugin-gate.js';
import { EMPTY_SETTINGS, isPluginSettings } from '../plugins/capability/plugin-settings.js';
import { declareSubstrate, openSubstrate, readPluginEnv } from '../plugins/contract/host.js';
import {
  createPluginInstance,
  isLazyModule,
  isPluginInstance,
  PLUGIN_CONTRIBUTION_SLOTS,
  runtimeDefinitionOf,
  type PluginInstance,
  type PluginRuntimeDefinition,
} from '../plugins/contract/instance.js';
import { PLUGIN_ID_PATTERN, type PluginManifestV1 } from '../plugins/manifest/index.js';
import { compileCeiling, type CompiledCeiling } from '../plugins/permissions/index.js';
import type {
  PluginRefusal,
  PluginSource,
  PluginSourceInput,
  PluginSourceIssue,
  ResolvedPlugin,
} from '../plugins/plugin-source.js';
import { KernelStageErrors } from './errors.js';
import type { ProjectLoader } from './project-loader.js';

/** A plugin of a source that joined the graph. */
export interface SourcePlugin {
  readonly instance: PluginInstance;
  readonly origin: 'lock' | 'managed';
}

/** What the sources add to the graph. */
export interface SourceResolution {
  readonly plugins: readonly SourcePlugin[];
  readonly issues: readonly PluginSourceIssue[];
}

/** What {@link resolveSources} is given; the substrate is its own to open. */
export interface ResolveSourcesOptions extends Omit<PluginSourceInput, 'substrate' | 'declared'> {
  readonly sources: readonly PluginSource[];
  /** The graph's code-declared entries, already validated. */
  readonly entries: readonly ExtensionEntry[];
  /** The source of the application's build manifest, for the declared substrate. */
  readonly project: ProjectLoader;
}

/** A plugin judged by its manifest and declarations, not yet by the graph. */
interface Candidate {
  readonly source: string;
  readonly plugin: ResolvedPlugin;
  readonly id: string;
  readonly instance: PluginInstance;
}

/** Why a plugin is refused. */
interface Refusal {
  readonly problem: PluginRefusal;
  readonly permission?: string;
  readonly cause?: unknown;
}

/** The owner names the framework registers routes under, which no plugin may take. */
const RESERVED_IDS: ReadonlySet<string> = new Set(['app', 'framework']);

/** The id prefix of first-party plugins, whose definitions carry the rest as their name. */
const FIRST_PARTY_PREFIX = 'jsails-';

/** The longest manifest id: a route owner and an error context must hold it. */
const MAX_ID_LENGTH = 100;

/** Call every source and decide what of its answers joins the graph. */
export async function resolveSources(options: ResolveSourcesOptions): Promise<SourceResolution> {
  const { sources, entries, project: _project, ...input } = options;
  const declared = Object.freeze(entries.map((entry) => entry.name));
  const ceilings = new Map(sources.map((source) => [source, checkCeiling(source)] as const));
  const issues: PluginSourceIssue[] = [];
  const candidates: Candidate[] = [];
  const taken = new Set<string>();

  const substrate = openDeclaredSubstrate(entries, options);
  const pass = async (): Promise<void> => {
    for (const source of sources) {
      const answer = await callSource(source, {
        ...input,
        declared,
        substrate: substrate.services,
      });
      issues.push(...answer.issues);
      for (const plugin of answer.plugins) {
        if (plugin.origin === 'managed' && options.mode !== 'managed') {
          throw new KernelStageErrors.Error('managed_plugin_refused', {
            source: source.name,
            plugin: idSlot(plugin.manifest.id),
          });
        }
        const outcome = await judge(plugin, {
          ceiling: ceilings.get(source),
          declared,
          taken,
          environment: options.environment,
        });
        if ('problem' in outcome) refuse(source.name, plugin, outcome, issues);
        else candidates.push({ source: source.name, plugin, ...outcome });
      }
    }
  };
  let failure: { readonly error: unknown } | undefined;
  try {
    await pass();
  } catch (error) {
    failure = { error };
  }
  const closeErrors = await substrate.close();
  if (failure !== undefined) {
    if (closeErrors.length === 0) throw failure.error;
    throw new AggregateError([failure.error, ...closeErrors], 'resolving plugin sources failed', {
      cause: failure.error,
    });
  }
  if (closeErrors.length === 1) throw closeErrors[0];
  if (closeErrors.length > 1) {
    throw new AggregateError(closeErrors, 'closing the substrate of the plugin sources failed');
  }

  const kept = placeInGraph(candidates, declaredServices(entries, substrate.owners), issues);
  return Object.freeze({
    plugins: Object.freeze(
      kept.map(({ instance, plugin }) => Object.freeze({ instance, origin: plugin.origin })),
    ),
    issues: Object.freeze(issues.map((issue) => Object.freeze({ ...issue }))),
  });
}

/** A manifest id as an error's context value. */
function idSlot(id: unknown): string {
  return isIdentifier(id) ? id : '_';
}

function checkCeiling(source: PluginSource): CompiledCeiling | undefined {
  if (source.ceiling === undefined) return undefined;
  const ceiling = compileCeiling(source.ceiling);
  if (ceiling === undefined) throw invalidSource(source, 'invalid_ceiling');
  return ceiling;
}

function invalidSource(
  source: PluginSource,
  problem: 'invalid_ceiling' | 'invalid_result' | 'invalid_plugin' | 'invalid_issue',
): Error {
  return new KernelStageErrors.Error('invalid_plugin_source', { source: source.name, problem });
}

/**
 * The substrate of the code-declared instances as a source reads it: declared
 * from their environment as stage 4 declares it, each resource opened on first
 * use, all of them closed with the pass. Stage 4 opens its own.
 */
function openDeclaredSubstrate(
  entries: readonly ExtensionEntry[],
  options: ResolveSourcesOptions,
): {
  readonly services: PluginSourceInput['substrate'];
  /** The instance that declares each substrate token. */
  readonly owners: ReadonlyMap<ServiceToken<unknown>, PluginInstance>;
  close(): Promise<readonly unknown[]>;
} {
  const controller = createServiceRegistry();
  const opened: LazyResource<unknown>[] = [];
  const owners = new Map<ServiceToken<unknown>, PluginInstance>();
  for (const instance of entries.filter(isPluginInstance)) {
    const env = readPluginEnv(instance, options.environment);
    const resources = declareSubstrate(instance, env, {
      rootDir: options.rootDir,
      project: options.project,
      pluginModels: [],
    });
    for (const { token } of resources) owners.set(token, instance);
    opened.push(...openSubstrate(controller.registrar, resources));
  }
  controller.seal();
  return {
    services: Object.freeze({ ...controller.services }),
    owners,
    async close() {
      const errors: unknown[] = [];
      for (const resource of opened.reverse()) {
        try {
          await resource.close();
        } catch (error) {
          errors.push(error);
        }
      }
      controller.clear();
      return errors;
    },
  };
}

/** Call `source` and check the shape of its answer. */
async function callSource(
  source: PluginSource,
  input: PluginSourceInput,
): Promise<{
  readonly plugins: readonly ResolvedPlugin[];
  readonly issues: readonly PluginSourceIssue[];
}> {
  let answer: unknown;
  try {
    answer = await source.resolve(Object.freeze(input));
  } catch (error) {
    throw new KernelStageErrors.Error(
      'plugin_source_failed',
      { source: source.name },
      { cause: error },
    );
  }
  if (!isRecord(answer) || !Array.isArray(answer['plugins'])) {
    throw invalidSource(source, 'invalid_result');
  }
  const issues: unknown = answer['issues'] ?? [];
  if (!Array.isArray(issues) || !issues.every(isIssue)) {
    throw invalidSource(source, 'invalid_issue');
  }
  const plugins: readonly unknown[] = answer['plugins'];
  if (!plugins.every(isResolvedPlugin)) throw invalidSource(source, 'invalid_plugin');
  // Copied once: what is judged below is what runs.
  return { plugins: plugins.map((plugin) => ({ ...plugin, load: () => plugin.load() })), issues };
}

function isIssue(value: unknown): value is PluginSourceIssue {
  return (
    isRecord(value) &&
    isIdentifier(value['plugin']) &&
    isIdentifier(value['code']) &&
    (value['permission'] === undefined || isIdentifier(value['permission']))
  );
}

function isResolvedPlugin(value: unknown): value is ResolvedPlugin {
  return (
    isRecord(value) &&
    isRecord(value['manifest']) &&
    (value['origin'] === 'lock' || value['origin'] === 'managed') &&
    Array.isArray(value['grants']) &&
    value['grants'].every((grant) => typeof grant === 'string') &&
    (value['settings'] === undefined || isPluginSettings(value['settings'])) &&
    (value['required'] === undefined || typeof value['required'] === 'boolean') &&
    typeof value['load'] === 'function'
  );
}

/** Whether a problem with `plugin` fails the boot: the deploy said it runs. */
function isFatal(plugin: ResolvedPlugin): boolean {
  return plugin.origin === 'lock' || plugin.required === true;
}

/** Report `refusal`, or fail the boot with it when the deploy said the plugin runs. */
function refuse(
  source: string,
  plugin: ResolvedPlugin,
  refusal: Refusal,
  issues: PluginSourceIssue[],
): void {
  const { problem, permission, cause } = refusal;
  const id = idSlot(plugin.manifest.id);
  if (isFatal(plugin)) {
    throw new KernelStageErrors.Error(
      'plugin_refused',
      { plugin: id, source, problem },
      { payload: { permission }, ...(cause === undefined ? {} : { cause }) },
    );
  }
  issues.push({ plugin: id, code: problem, ...(permission === undefined ? {} : { permission }) });
}

/** The facts {@link judge} judges one plugin against. */
interface JudgeInput {
  readonly ceiling: CompiledCeiling | undefined;
  readonly declared: readonly string[];
  /** The ids earlier plugins took; {@link judge} adds the one it accepts. */
  readonly taken: Set<string>;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** Judge `plugin` by its manifest, then load it and judge its declarations. */
async function judge(
  plugin: ResolvedPlugin,
  input: JudgeInput,
): Promise<Refusal | { readonly id: string; readonly instance: PluginInstance }> {
  const { manifest } = plugin;
  if (!isPlainManifest(manifest)) return { problem: 'invalid_manifest' };
  const { id } = manifest;
  if (RESERVED_IDS.has(id)) return { problem: 'reserved_id' };
  if (input.taken.has(id)) return { problem: 'duplicate_plugin' };
  if (declaresPlugin(input.declared, id)) return { problem: 'shadowed_by_code' };
  if (nestsNamespace(id, input)) return { problem: 'nested_namespace' };
  const grants = effectiveGrants({
    declared: manifest.permissions,
    recorded: plugin.grants,
    ceiling: input.ceiling,
  });

  let loaded: unknown;
  try {
    loaded = await plugin.load();
  } catch (cause) {
    return { problem: 'load_failed', cause };
  }
  let instance: PluginInstance | undefined;
  try {
    instance = copyInstance(loaded, id);
  } catch (cause) {
    // A member of the loaded value threw when it was read.
    return { problem: 'invalid_instance', cause };
  }
  if (instance === undefined) return { problem: 'invalid_instance' };
  const definition = runtimeDefinitionOf(instance);
  if (declaresPlugin(input.declared, definition.name)) return { problem: 'shadowed_by_code' };

  const refusal = checkDeclarations(id, instance, grants, manifest);
  if (refusal !== undefined) return refusal;
  try {
    readPluginEnv(instance, input.environment);
  } catch (cause) {
    return { problem: 'invalid_env', cause };
  }
  bindGate(
    instance,
    Object.freeze({
      id,
      origin: plugin.origin,
      grants,
      settings: plugin.settings ?? EMPTY_SETTINGS,
      tablePrefix: manifest.schema?.tablePrefix,
    }),
  );
  input.taken.add(id);
  return { id, instance };
}

/** The manifest fields the kernel acts on; everything else is the source's to verify. */
function isPlainManifest(manifest: PluginManifestV1): boolean {
  const { id, permissions, schema } = manifest as Partial<PluginManifestV1>;
  return (
    typeof id === 'string' &&
    id.length <= MAX_ID_LENGTH &&
    PLUGIN_ID_PATTERN.test(id) &&
    Array.isArray(permissions) &&
    permissions.every((permission) => typeof permission === 'string') &&
    (schema === undefined || (isRecord(schema) && ownsPrefix(id, schema['tablePrefix'])))
  );
}

/**
 * Whether `prefix` lies in the table namespace of `id`: its own name, so a
 * manifest cannot claim the tables of the app or of another plugin by stating
 * their prefix. The framework's own plugins share the `jsails_` namespace.
 */
function ownsPrefix(id: string, prefix: unknown): boolean {
  const namespace = id.startsWith(FIRST_PARTY_PREFIX)
    ? FIRST_PARTY_PREFIX.replace('-', '_')
    : `${id.replace(/[^a-z0-9]+/g, '_')}_`;
  return typeof prefix === 'string' && prefix.startsWith(namespace);
}

/**
 * Whether the namespace of `id` and that of a plugin already in the graph (a
 * code-declared plugin's name, without the key of a keyed instance, or an
 * earlier source plugin's id) nest: one is the other followed by a dot, as
 * `acme` and `acme.forms`. A plugin owns the names under `<id>.` (its
 * services, rate-limit rules, jobs, schedules and flows), so nested
 * namespaces would let either take or reach the other's.
 */
function nestsNamespace(id: string, input: Pick<JudgeInput, 'declared' | 'taken'>): boolean {
  const nests = (other: string): boolean =>
    other.startsWith(`${id}.`) || id.startsWith(`${other}.`);
  return (
    [...input.taken].some(nests) ||
    input.declared.some((entry) => nests(entry.split(':', 1)[0] ?? entry))
  );
}

/** Whether the config declares the plugin `name` (an id, or the name its definition carries). */
function declaresPlugin(declared: readonly string[], name: string): boolean {
  const names = [name];
  if (name.startsWith(FIRST_PARTY_PREFIX)) names.push(name.slice(FIRST_PARTY_PREFIX.length));
  return declared.some((entry) =>
    names.some((each) => entry === each || entry.startsWith(`${each}:`)),
  );
}

/**
 * The instance the graph runs for what a source loaded: the definition read
 * once into an object the kernel owns, named by the manifest id. `undefined`
 * when the loaded value is not a plugin instance.
 */
function copyInstance(loaded: unknown, id: string): PluginInstance | undefined {
  if (!isPluginInstance(loaded)) return undefined;
  const own = { ...runtimeDefinitionOf(loaded) };
  const { key, options } = loaded;
  const requires = copyTokens(loaded.requires);
  const optional = copyTokens(loaded.optional);
  const provides = copyTokens(loaded.provides);
  const contributions: unknown = own.contributions;
  const { env } = own;
  if (
    !isIdentifier(own.name) ||
    (key !== undefined && !isIdentifier(key)) ||
    requires === undefined ||
    optional === undefined ||
    provides === undefined ||
    !isRecord(contributions) ||
    (env !== undefined && !isRecord(env)) ||
    (typeof own.setup !== 'function' && !isLazyModule(own.setup))
  ) {
    return undefined;
  }
  const slots = PLUGIN_CONTRIBUTION_SLOTS.filter((slot) => contributions[slot] !== undefined);
  const modules = Object.fromEntries(slots.map((slot) => [slot, contributions[slot]]));
  if (!Object.values(modules).every(isLazyModule)) return undefined;
  const definition: PluginRuntimeDefinition = Object.freeze({
    ...own,
    env: env === undefined ? undefined : Object.freeze({ ...env }),
    declaresSubstrate: own.substrate !== undefined,
    contributes: Object.freeze(slots),
    contributions: Object.freeze(modules),
  });
  return createPluginInstance(definition, key, options, { requires, optional, provides }, id);
}

function copyTokens(value: unknown): readonly ServiceToken<unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tokens: readonly unknown[] = [...(value as readonly unknown[])];
  return tokens.every(isServiceToken) ? tokens : undefined;
}

/** Hold what `instance` declares to `grants`. */
function checkDeclarations(
  id: string,
  instance: PluginInstance,
  grants: PluginGrants,
  manifest: PluginManifestV1,
): Refusal | undefined {
  const definition = runtimeDefinitionOf(instance);
  const needs = declarationNeeds(id, {
    env: definition.env,
    declaresSubstrate: definition.declaresSubstrate,
    contributes: definition.contributes,
    requires: instance.requires,
    provides: instance.provides,
  });
  if (needs.refused.length > 0) return { problem: 'refused_declaration' };
  const permission = needs.permissions.find((each) => !grants.has(each));
  if (permission !== undefined) return { problem: 'not_granted', permission };
  if (definition.contributes.includes('schema') && manifest.schema === undefined) {
    return { problem: 'undeclared_schema' };
  }
  return undefined;
}

/** The services the code-declared entries say they provide. */
interface DeclaredServices {
  /** The instance that provides each; none for a legacy extension's contract. */
  readonly providers: ReadonlyMap<ServiceToken<unknown>, PluginInstance | undefined>;
  /**
   * Whether more may appear: a legacy extension registers its other services
   * in its setup, and the runner has their consumers wait for it.
   */
  readonly open: boolean;
}

function declaredServices(
  entries: readonly ExtensionEntry[],
  substrate: ReadonlyMap<ServiceToken<unknown>, PluginInstance>,
): DeclaredServices {
  const providers = new Map<ServiceToken<unknown>, PluginInstance | undefined>(substrate);
  let open = false;
  for (const entry of entries) {
    if (isPluginInstance(entry)) {
      for (const token of entry.provides) providers.set(token, entry);
    } else if (entry.disabled !== true) {
      open = true;
      for (const { contract } of entry.provides ?? []) providers.set(contract.token, undefined);
    }
  }
  return { providers, open };
}

/** Leave out every candidate the graph has no place for, until none is left without one. */
function placeInGraph(
  candidates: readonly Candidate[],
  declared: DeclaredServices,
  issues: PluginSourceIssue[],
): readonly Candidate[] {
  let kept = candidates;
  for (;;) {
    const misplaced = findMisplaced(kept, declared);
    if (misplaced === undefined) return kept;
    const { candidate, problem } = misplaced;
    refuse(candidate.source, candidate.plugin, { problem }, issues);
    kept = kept.filter((each) => each !== candidate);
  }
}

function findMisplaced(
  kept: readonly Candidate[],
  declared: DeclaredServices,
): { readonly candidate: Candidate; readonly problem: PluginRefusal } | undefined {
  const providers = new Map(declared.providers);
  for (const candidate of kept) {
    for (const token of candidate.instance.provides) {
      if (providers.has(token)) return { candidate, problem: 'duplicate_provider' };
      providers.set(token, candidate.instance);
    }
  }
  for (const candidate of kept) {
    // A legacy extension may still register the service. A plugin the deploy
    // said runs waits for it, and fails the boot without it either way; for a
    // managed one nothing says the service will be there, and the site must
    // boot.
    if (declared.open && isFatal(candidate.plugin)) continue;
    if (candidate.instance.requires.some((token) => !providers.has(token))) {
      return { candidate, problem: 'unsatisfied_service' };
    }
  }
  // The code-declared graph has no cycle, so every cycle runs through a plugin
  // of a source, and that plugin reaches itself.
  for (const candidate of kept) {
    if (reachesItself(candidate.instance, providers)) {
      return { candidate, problem: 'dependency_cycle' };
    }
  }
  return undefined;
}

/** Whether `start` depends on itself through the services it and its providers declare. */
function reachesItself(
  start: PluginInstance,
  providers: ReadonlyMap<ServiceToken<unknown>, PluginInstance | undefined>,
): boolean {
  const seen = new Set<PluginInstance>();
  const queue = [start];
  for (let instance = queue.pop(); instance !== undefined; instance = queue.pop()) {
    for (const token of [...instance.requires, ...instance.optional]) {
      const provider = providers.get(token);
      if (provider === undefined || provider === instance) continue;
      if (provider === start) return true;
      if (seen.has(provider)) continue;
      seen.add(provider);
      queue.push(provider);
    }
  }
  return false;
}
