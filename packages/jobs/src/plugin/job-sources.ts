/**
 * Where an app's jobs and schedules come from, and the scope each job's code
 * runs in:
 *
 * - the app's own: the `*.job.ts` modules of the build manifest, the
 *   `definitions` option and the `schedules` option, in the app scope;
 * - each plugin's `jobs` and `schedules` contributions, in the scope that
 *   plugin's code runs in. Their names are `<plugin>.` and a name of their
 *   own: checked, not rewritten, because a name is the job's identity on the
 *   wire.
 *
 * A plugin from a plugin source is confined further: its jobs dispatch only
 * the jobs it declared, its keys live under its own prefix in the
 * framework's reserved key space (where no dispatch of the site or of
 * another plugin can name a key), and its schedules run only its own jobs.
 */

import {
  isModuleRef,
  resolveModuleRef,
  type AppManifest,
  type PluginContributionReader,
  type ProjectLoader,
} from 'jsails/kernel';

import {
  createJobCatalog,
  isJobDefinition,
  type JobCatalog,
  type JobDefinition,
  type Jobs,
  type JobScope,
  type JobScopes,
} from '../definition/index.js';
import { isJobNameOf } from '../envelope/job-options.js';
import { JobsErrors } from '../errors/jobs-errors.js';
import { pluginKeyPrefix } from '../flows/flow-limits.js';
import type { QueueSet } from '../queues/queue-set.js';
import {
  isScheduleDefinition,
  scheduleSpecOf,
  type ScheduleDefinition,
} from '../schedules/index.js';
import { confinedJobs } from './confined-jobs.js';
import type { JobsModule, JobsPluginOptions } from './options.js';

/** What the sources are read from. */
export interface JobSourcesInput {
  readonly project: ProjectLoader;
  readonly contributions: PluginContributionReader;
  readonly options: Pick<JobsPluginOptions, 'definitions' | 'schedules'>;
  readonly queues: QueueSet;
}

/** The jobs of an app, loaded. */
export interface LoadedJobs {
  readonly catalog: JobCatalog;
  readonly schedules: readonly ScheduleDefinition[];
  /** The scope of each job's code; `jobs` is the dispatcher a confined view is made of. */
  scopes(jobs: Jobs): JobScopes;
}

/** Who declared a job, as far as running it goes. */
interface Owner {
  readonly plugin: string | undefined;
  readonly gated: boolean;
  run<T>(work: () => T): T;
}

/**
 * Whether the app can have any job at all: a job module, a `definitions`
 * option, or a plugin that contributes to either slot. Loads none of them.
 */
export async function declaresJobs(input: JobSourcesInput): Promise<boolean> {
  const { project, contributions, options } = input;
  if (options.definitions !== undefined || options.schedules !== undefined) return true;
  if (contributions.of('jobs').length > 0 || contributions.of('schedules').length > 0) return true;
  return (await project.manifest()).jobs.length > 0;
}

/** The `default` export of an imported module. */
function defaultExport(module: unknown): unknown {
  return typeof module === 'object' && module !== null
    ? (module as { readonly default?: unknown }).default
    : undefined;
}

/** The list an option stands for. */
async function optionList<T>(
  option: JobsModule<T> | undefined,
  name: 'definitions' | 'schedules',
  manifest: AppManifest,
): Promise<readonly T[]> {
  if (option === undefined) return [];
  const list: unknown = isModuleRef(option)
    ? defaultExport(await resolveModuleRef(manifest, option).load())
    : await (option as () => unknown)();
  if (!Array.isArray(list)) throw new JobsErrors.Error('invalid_option', { option: name });
  return list as readonly T[];
}

/** Import every job and schedule of the app, check them together, and keep who declared what. */
export async function loadJobs(input: JobSourcesInput): Promise<LoadedJobs> {
  const { project, contributions, options, queues } = input;
  const manifest = await project.manifest();
  const app: Owner = {
    plugin: undefined,
    gated: false,
    run: (work) => contributions.run(work),
  };
  const owners = new Map<string, Owner>();
  const definitions: JobDefinition[] = [];
  const add = (definition: JobDefinition, owner: Owner): void => {
    definitions.push(definition);
    if (!owners.has(definition.name)) owners.set(definition.name, owner);
  };

  for (const { file } of manifest.jobs) {
    const definition = defaultExport(await app.run(() => manifest.modules[file]?.()));
    if (!isJobDefinition(definition)) throw new JobsErrors.Error('invalid_job_module', { file });
    add(definition, app);
  }
  for (const definition of await app.run(() =>
    optionList(options.definitions, 'definitions', manifest),
  )) {
    if (!isJobDefinition(definition)) {
      throw new JobsErrors.Error('invalid_definition', { rule: 'not_built' });
    }
    add(definition, app);
  }
  for (const source of contributions.of('jobs')) {
    const opened = await source.open();
    const owner: Owner = { plugin: source.plugin, gated: source.gated, run: opened.run };
    for (const definition of opened.values) {
      if (!isJobDefinition(definition)) {
        throw new JobsErrors.Error('invalid_definition', { rule: 'not_built' });
      }
      if (!isJobNameOf(source.plugin, definition.name)) {
        throw new JobsErrors.Error('contribution_name', { plugin: source.plugin, slot: 'jobs' });
      }
      add(definition, owner);
    }
  }
  const catalog = createJobCatalog({ queues, definitions });

  const schedules: ScheduleDefinition[] = [];
  const addSchedule = (value: unknown, source: string | undefined, gated: boolean): void => {
    if (!isScheduleDefinition(value)) {
      throw new JobsErrors.Error('invalid_schedule', { rule: 'shape' });
    }
    if (source !== undefined && !isJobNameOf(source, value.id)) {
      throw new JobsErrors.Error('contribution_name', { plugin: source, slot: 'schedules' });
    }
    const { call } = scheduleSpecOf(value);
    if (
      catalog.get(call.definition.name) !== call.definition ||
      (gated && owners.get(call.definition.name)?.plugin !== source)
    ) {
      throw new JobsErrors.Error('schedule_job', { schedule: value.id });
    }
    schedules.push(value);
  };
  for (const entry of await app.run(() => optionList(options.schedules, 'schedules', manifest))) {
    addSchedule(entry, undefined, false);
  }
  for (const source of contributions.of('schedules')) {
    const opened = await source.open();
    for (const entry of opened.values) addSchedule(entry, source.plugin, source.gated);
  }

  return Object.freeze({
    catalog,
    schedules: Object.freeze(schedules),
    scopes(jobs: Jobs): JobScopes {
      const scopes = new Map<Owner, JobScope>();
      return (job) => {
        const owner = owners.get(job);
        if (owner === undefined) return undefined;
        let scope = scopes.get(owner);
        if (scope === undefined) {
          scope = Object.freeze({
            run: <T>(work: () => T): T => owner.run(work),
            ...(owner.gated && owner.plugin !== undefined
              ? {
                  keyPrefix: pluginKeyPrefix(owner.plugin),
                  jobs: confinedJobs(jobs, {
                    owns: (name) => owners.get(name) === owner,
                    flowPrefix: `${owner.plugin}.`,
                  }),
                }
              : {}),
          });
          scopes.set(owner, scope);
        }
        return scope;
      };
    },
  });
}
