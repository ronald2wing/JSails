/**
 * The convention hooks of an application, loaded from its build manifest:
 *
 * - `app/error.ts` default-exports a {@link RequestErrorHook}, which receives
 *   every unexpected request failure (for an error tracker);
 * - `pages/_error.tsx` default-exports an {@link ErrorPageComponent}, which
 *   renders the HTML document of a failed page navigation no not-found page
 *   answers.
 *
 * Both are loaded when the HTTP pipeline is assembled, before anything
 * listens, so a hook that does not load or export a function fails the boot
 * instead of the first failing request.
 */

import { Fragment, h } from 'preact';

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { renderToString } from '../jsx/render-to-string.js';
import { manifestModule, type AppManifest } from '../kernel/project-loader.js';
import type { ErrorPageComponent, ErrorPageRenderer } from '../server/error-pages.js';
import type { RequestErrorHook } from '../server/request-errors.js';

const APP_HOOK_ERRORS = {
  load_failed: {
    kind: 'internal',
    message: 'the {hook} hook module failed to import',
    context: { hook: ['app/error', 'pages/_error'] },
    suggestion: 'the cause names what failed while it evaluated',
  },
  invalid_export: {
    kind: 'invalid',
    message: 'the {hook} hook module must default-export a function',
    context: { hook: ['app/error', 'pages/_error'] },
  },
} as const;

/** The convention hooks' codes, `app_hook.*`. */
export const AppHookErrors: ErrorRegistry<'app_hook', typeof APP_HOOK_ERRORS> = defineErrors(
  'app_hook',
  APP_HOOK_ERRORS,
);

type Hook = (typeof APP_HOOK_ERRORS.load_failed.context.hook)[number];

async function loadHook<F>(
  manifest: AppManifest,
  hook: Hook,
  file: string | undefined,
): Promise<F | undefined> {
  if (file === undefined) return undefined;
  let module: { readonly default?: unknown } | null;
  try {
    module = (await manifestModule(manifest, file).load()) as typeof module;
  } catch (error) {
    throw new AppHookErrors.Error('load_failed', { hook }, { cause: error });
  }
  if (typeof module?.default !== 'function') {
    throw new AppHookErrors.Error('invalid_export', { hook });
  }
  return module.default as F;
}

/** The renderer over an error page component: its markup as a document. */
function errorPageRenderer(component: ErrorPageComponent): ErrorPageRenderer {
  return async (error, context) =>
    `<!DOCTYPE html>${renderToString(h(Fragment, null, await component({ error }, context)))}`;
}

/** The `createApp` options the manifest's error hooks provide. */
export async function loadAppHooks(manifest: AppManifest): Promise<{
  readonly onError?: RequestErrorHook;
  readonly errorPage?: ErrorPageRenderer;
}> {
  const [onError, errorPage] = await Promise.all([
    loadHook<RequestErrorHook>(manifest, 'app/error', manifest.hooks.error),
    loadHook<ErrorPageComponent>(manifest, 'pages/_error', manifest.hooks.errorPage),
  ]);
  return {
    ...(onError === undefined ? {} : { onError }),
    ...(errorPage === undefined ? {} : { errorPage: errorPageRenderer(errorPage) }),
  };
}
