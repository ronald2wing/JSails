/**
 * Job discovery: load compiled `*.job.js` modules from a directory tree, the
 * loading half the old job runtime (`jsails.runtime.js`) still uses until the
 * jobs cutover. The jobs plugin reads the application manifest instead
 * (`manifest-adapter.ts`); both turn modules into a registry through
 * {@link collectJobDefinitions}, so they apply one set of rules.
 *
 * The jobs directory is a convention, not a registry. Each `*.job.js` or
 * `*.job.mjs` file, at any depth, default-exports one job class or object
 * definition; other files (helpers, `index.job.js`, names starting with `.` or
 * `_`) are not jobs. The queue name is the definition's explicit name,
 * otherwise the camel-cased path (`billing/send-invoice.job.js` →
 * `billing.sendInvoice`).
 *
 * No import graph is walked: importing a job module lets Node resolve its own
 * imports normally. Only entry files are selected.
 */

import { join } from 'node:path';

import { camelCase } from '../compiler/conventions.js';
import { walkSortedFiles } from '../compiler/sorted-file-walk.js';
import {
  createJobRegistry,
  jobDefinitionName,
  type JobDefinition,
  type JobRegistry,
} from './registry.js';
import { JsailsError } from '../errors/jsails-error.js';
import { importFile } from '../support/project-paths.server.js';

/** Stable failure code carried by {@link JobDiscoveryError}. */
export type JobDiscoveryErrorCode =
  'load_failed' | 'invalid_export' | 'invalid_name' | 'duplicate_name';

/** Raised when a discovered job module is malformed. Value-free. */
export class JobDiscoveryError extends JsailsError {
  constructor(
    readonly code: JobDiscoveryErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
  }
}

function isJobModuleFile(name: string): boolean {
  if (name.startsWith('.') || name.startsWith('_')) return false;
  if (name === 'index.job.js' || name === 'index.job.mjs') return false;
  return name.endsWith('.job.js') || name.endsWith('.job.mjs');
}

/** `billing/send-invoice.job.js` → `billing.sendInvoice`. */
function jobNameFromRelative(relative: string): string {
  const withoutSuffix = relative.replace(/\.job\.m?js$/i, '');
  return withoutSuffix
    .split('/')
    .map((segment) => camelCase(segment))
    .join('.');
}

/**
 * Load every `*.job.js` module under `dir`, recursively; files without the
 * suffix are ignored. A missing directory is an empty registry (a worker with
 * no jobs is valid; schedules reject unknown names).
 */
export async function loadJobRegistryFromDirectory(dir: string): Promise<JobRegistry> {
  const files = walkSortedFiles(dir, { include: isJobModuleFile });
  return collectJobDefinitions(
    files.map((relative) => {
      const absolute = join(dir, relative);
      return {
        label: relative,
        name: jobNameFromRelative(relative),
        load: async () => {
          try {
            return await importFile(absolute);
          } catch (error) {
            // The exception stays on `cause`, where a report prints only its
            // value-free facts (a syntax error wrapped in the error naming its place).
            const { explainModuleImportFailure } =
              await import('../support/syntax-location.server.js');
            throw await explainModuleImportFailure(absolute, error);
          }
        },
      };
    }),
  );
}

/** One job module: how messages name it, its path-derived name, and its loader. */
export interface JobModuleSource {
  /** The module's path, as messages name it. */
  readonly label: string;
  /** The queue name when the definition declares none. */
  readonly name: string;
  readonly load: () => Promise<unknown>;
}

/**
 * Load each job module in order and build the registry: every module
 * default-exports one job class or definition, named by its explicit name or
 * else its path-derived one; a second job under a taken name is refused.
 */
export async function collectJobDefinitions(
  sources: readonly JobModuleSource[],
): Promise<JobRegistry> {
  const definitions: Record<string, JobDefinition> = Object.create(null) as Record<
    string,
    JobDefinition
  >;

  for (const { label: relative, name: pathName, load } of sources) {
    let module: unknown;
    try {
      module = await load();
    } catch (error) {
      throw new JobDiscoveryError('load_failed', `failed to load job module "${relative}"`, {
        cause: error,
      });
    }
    const definition = (module as { default?: unknown } | null)?.default;
    if (!isJobDefinition(definition)) {
      throw new JobDiscoveryError(
        'invalid_export',
        `job module "${relative}" must default-export a job class or definition`,
      );
    }
    const explicit = jobDefinitionName(definition);
    const name = explicit ?? pathName;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new JobDiscoveryError('invalid_name', `job module "${relative}" has an invalid name`);
    }
    if (definitions[name] !== undefined) {
      throw new JobDiscoveryError('duplicate_name', `duplicate job name "${name}"`);
    }
    if (typeof definition === 'function' && definition.jobName === undefined) {
      Object.defineProperty(definition, 'jobName', {
        value: name,
        enumerable: false,
        configurable: true,
      });
    }
    definitions[name] = definition;
  }

  return createJobRegistry(definitions);
}

function isJobDefinition(value: unknown): value is JobDefinition {
  if (typeof value === 'function') {
    const candidate = value as unknown as {
      readonly schema?: unknown;
      readonly prototype?: { readonly handle?: unknown };
    };
    return candidate.schema !== undefined && typeof candidate.prototype?.handle === 'function';
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { schema?: unknown }).schema !== undefined &&
    typeof (value as { handler?: unknown }).handler === 'function'
  );
}
