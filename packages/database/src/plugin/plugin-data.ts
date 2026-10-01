/**
 * The data access of plugins: what the `database()` plugin answers behind a
 * plugin's `context.data` (`pluginDataToken` of `jsails/kernel`), and the
 * binding of the models a plugin source's plugins bring.
 *
 * A plugin gets a model-set handle (`dataHandle`): its own models, plus the
 * models its grants name, resolved here by model name among the models of the
 * data source that are not its own. A name no model has, or two have, grants
 * nothing: the handle is refused rather than guessed.
 *
 * The models of a gated plugin are bound beside the application's when the
 * data source opens. One plugin must not take the data source down with it,
 * so a plugin is left unbound, and opening its data reports why, when its
 * schema module fails to load, when a model names a table outside its
 * manifest's prefix or one already taken, when a model declares what a
 * plugin's cannot, or when the data source refuses them for any other reason.
 * What a plugin's model cannot declare is what answers to the whole
 * application: an attachment is a row of the application's attachment table
 * and a blob on its disk, and an encrypted column is sealed with the
 * application's keyring, whose state decides whether the application starts.
 */

import type {
  PluginData,
  PluginDataScope,
  PluginDataService,
  PluginModelSource,
  SubstrateHandle,
} from 'jsails/kernel';

import { modelDefinition } from '../model/define-model.js';
import type { ModelTarget } from '../model/model-spec.js';
import { dataHandle, type DataHandle } from '../record/data-handle.js';
import {
  JsailsDataSource,
  modelName,
  type JsailsDataSourceOptions,
} from '../record/data-source.js';
import { DataSourceErrors } from '../record/record-errors.js';

/**
 * Data access restricted to a plugin's own models and its grants.
 *
 * @public
 */
export interface PluginDataHandle extends DataHandle {
  /** The granted model named `name`, for `read` and, with a write grant, `query`. */
  model(name: string): ModelTarget;
}

/** A name an error may repeat; a caller's other text is not echoed. */
const MODEL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The handles {@link createPluginDataService} made. */
const handles = new WeakSet<object>();

/**
 * Open a plugin's data as its setup received it (`context.data`).
 *
 * @throws `plugin.data_unavailable`, `plugin.not_permitted`,
 *   `data_source.unresolved_grant`, `data_source.table_not_owned`, and what
 *   {@link dataHandle} throws; `data_source.duplicate_package` when another
 *   copy of this package answered.
 * @public
 */
export async function pluginData(data: PluginData): Promise<PluginDataHandle> {
  const handle = await data.open();
  if (!handles.has(handle)) throw new DataSourceErrors.Error('duplicate_package');
  return handle as PluginDataHandle;
}

/** The model's table, in the one spelling names that differ only in case share. */
function tableOf(model: ModelTarget): string {
  const definition = modelDefinition(model);
  if (definition === undefined) throw new DataSourceErrors.Error('not_a_model');
  return definition.spec.table.toLowerCase();
}

/** What a plugin's model may not declare; see the module header. */
function unsupportedFeature(model: ModelTarget): 'attachments' | 'encrypted_columns' | undefined {
  const spec = modelDefinition(model)?.spec;
  if (spec === undefined) return undefined;
  if (Object.keys(spec.attachments).length > 0) return 'attachments';
  if (spec.columns.some((column) => column.encrypted !== undefined)) return 'encrypted_columns';
  return undefined;
}

/** Throw when a model of a plugin claims a table, or declares a feature, it may not. */
function checkModels(
  own: readonly ModelTarget[],
  tablePrefix: string,
  taken: ReadonlySet<string>,
): void {
  const named = new Set<string>();
  for (const model of own) {
    const table = tableOf(model);
    if (!table.startsWith(tablePrefix) || taken.has(table) || named.has(table)) {
      throw new DataSourceErrors.Error('table_not_owned', { model: modelName(model) });
    }
    named.add(table);
    const feature = unsupportedFeature(model);
    if (feature !== undefined) {
      throw new DataSourceErrors.Error('unsupported_plugin_model', {
        model: modelName(model),
        feature,
      });
    }
  }
}

/** The models `source` contributes, or why they did not load. */
async function loadModels(
  source: PluginModelSource,
): Promise<{ readonly models: readonly ModelTarget[] } | { readonly error: unknown }> {
  try {
    return { models: [...(await source.load())] };
  } catch (error) {
    return { error };
  }
}

/** Why each plugin's models were left unbound, by the data source that left them. */
const refusals = new WeakMap<JsailsDataSource, ReadonlyMap<string, unknown>>();

/**
 * A data source on `options` with the models of `sources` bound beside its
 * own, each plugin's as long as the data source takes them.
 *
 * Whether it does is asked of the constructor itself: a trial data source with
 * the application's models and the plugins' so far, closed at once, so no
 * refusal the constructor can make of one plugin's models (a model another
 * data source holds, an option they need) reaches the others. Nothing is
 * awaited between the first trial and the result, so what was tried is what
 * is bound.
 */
export async function openWithPlugins(
  options: JsailsDataSourceOptions,
  sources: readonly PluginModelSource[],
): Promise<JsailsDataSource> {
  if (sources.length === 0) return new JsailsDataSource(options);
  const loaded = await Promise.all(
    sources.map(async (source) => ({ source, outcome: await loadModels(source) })),
  );
  const models = [...options.models];
  const tables = new Set(models.map(tableOf));
  const refused = new Map<string, unknown>();
  const trials: Promise<void>[] = [];
  for (const { source, outcome } of loaded) {
    try {
      if ('error' in outcome) throw outcome.error;
      checkModels(outcome.models, source.tablePrefix, tables);
      trials.push(
        new JsailsDataSource({ ...options, models: [...models, ...outcome.models] }).close(),
      );
      models.push(...outcome.models);
      for (const model of outcome.models) tables.add(tableOf(model));
    } catch (error) {
      refused.set(source.plugin, error);
    }
  }
  const dataSource = new JsailsDataSource({ ...options, models });
  refusals.set(dataSource, refused);
  await Promise.all(trials);
  return dataSource;
}

/** The one model of `dataSource` named `name` that is not in `owned`. */
function grantedModel(
  dataSource: JsailsDataSource,
  owned: ReadonlySet<ModelTarget>,
  name: string,
): ModelTarget {
  const [model, ...others] = dataSource.models.filter(
    (each) => !owned.has(each) && modelName(each) === name,
  );
  if (model === undefined || others.length > 0) {
    throw new DataSourceErrors.Error('unresolved_grant', {
      model: name,
      problem: model === undefined ? 'missing' : 'ambiguous',
    });
  }
  return model;
}

/** What the `database()` plugin provides under `pluginDataToken`. */
export function createPluginDataService(
  source: SubstrateHandle<JsailsDataSource>,
): PluginDataService {
  return Object.freeze({
    async open(scope: PluginDataScope): Promise<object> {
      const dataSource = await source.get();
      const refused = refusals.get(dataSource);
      if (refused?.has(scope.plugin) === true && scope.owned.length > 0) {
        throw refused.get(scope.plugin);
      }
      const owned = new Set<ModelTarget>(scope.owned);
      const granted = new Map<string, ModelTarget>();
      const resolve = (name: string): ModelTarget => {
        const model = granted.get(name) ?? grantedModel(dataSource, owned, name);
        granted.set(name, model);
        return model;
      };
      const write = scope.write.map(resolve);
      const read = scope.read.map(resolve);
      const handle: PluginDataHandle = Object.freeze({
        ...dataHandle(dataSource, { models: [...owned, ...write], read }),
        model(name: string): ModelTarget {
          const model = granted.get(name);
          if (model === undefined) {
            throw new DataSourceErrors.Error('unresolved_grant', {
              model: MODEL_NAME.test(name) ? name : '_',
              problem: 'not_granted',
            });
          }
          return model;
        },
      });
      handles.add(handle);
      return handle;
    },
  });
}
