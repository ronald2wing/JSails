/**
 * Build contributions: what an installed package adds to an app's build.
 *
 * A package names an own module in the `jsails.build` field of its
 * `package.json`; that module's default export is a {@link BuildContribution}.
 * The build reads manifests of direct dependencies, so it needs neither the
 * app's config nor its plugins' code, and runs the contributions in package
 * order, each over the previous one's output, before bare names are imported.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadBuildToolkit } from 'jsails/build';

import { BuildErrors } from './build-errors.js';

/**
 * The app module a contribution is handed.
 *
 * @public
 */
export interface ContributedModule {
  /** The project-relative posix source id. */
  readonly path: string;
  /** The environment the module is built for. */
  readonly environment: 'server' | 'client';
}

/**
 * A contribution's rewrite of one module. Without a `map` the module's
 * positions are taken to be unchanged.
 *
 * @public
 */
export interface ContributedCode {
  readonly code: string;
  /** A version 3 source map, as an object or its JSON text. */
  readonly map?: object | string;
}

/**
 * What a package adds to the build of the apps that install it.
 *
 * @public
 */
export interface BuildContribution {
  /**
   * Rewrite one module of the app, on both environments; `undefined` leaves it
   * as it is. A pure function of its arguments: the two environments may call
   * it in any order.
   */
  transform?(
    code: string,
    module: ContributedModule,
  ): ContributedCode | undefined | Promise<ContributedCode | undefined>;
}

/**
 * Type-check a contribution in place.
 *
 * @public
 */
export function defineBuildContribution(contribution: BuildContribution): BuildContribution {
  return Object.freeze({ ...contribution });
}

/** A contribution and the package it is of. */
export interface LoadedContribution {
  readonly package: string;
  readonly contribution: BuildContribution;
}

/** The module the project at `rootDir` resolves `specifier` to. */
async function importContribution(rootDir: string, specifier: string): Promise<unknown> {
  const file = createRequire(join(rootDir, 'package.json')).resolve(specifier);
  return ((await import(pathToFileURL(file).href)) as { readonly default?: unknown }).default;
}

function isContribution(value: unknown): value is BuildContribution {
  if (typeof value !== 'object' || value === null) return false;
  const { transform } = value as { readonly transform?: unknown };
  return transform === undefined || typeof transform === 'function';
}

/**
 * Import the contributions of the project's direct dependencies.
 *
 * @throws `build.invalid_contribution` when a declared module does not load or
 *   exports none.
 * @internal
 */
export async function loadContributions(rootDir: string): Promise<readonly LoadedContribution[]> {
  const { readDependencyBuilds } = await loadBuildToolkit();
  const loaded: LoadedContribution[] = [];
  for (const declared of readDependencyBuilds(rootDir)) {
    let contribution: unknown;
    try {
      contribution = await importContribution(rootDir, declared.module);
    } catch (error) {
      throw new BuildErrors.Error('invalid_contribution', {}, { cause: error });
    }
    if (!isContribution(contribution)) throw new BuildErrors.Error('invalid_contribution');
    loaded.push(Object.freeze({ package: declared.package, contribution }));
  }
  return Object.freeze(loaded);
}
